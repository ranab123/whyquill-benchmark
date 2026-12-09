import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { getWorkflow, normalizeWorkflowId } from './workflows.mjs'
import { observeWorkspace } from './observe.mjs'
import { buildBrowserEpisodeFromCase, loadCaseBank } from '../Training/unseen-families.mjs'

const INITIAL_CWD = process.cwd()
process.chdir(fileURLToPath(new URL('.', import.meta.url)))

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
    ? process.argv[idx + 1]
    : fallback
}

const root = process.env.ALDER_DATA || 'sessions'
let activeWorkflow = normalizeWorkflowId(argValue('--workflow', process.env.ALDER_WORKFLOW || 'd'))
let activePolicyMode = argValue('--policy-mode', process.env.ALDER_POLICY_MODE || 'standard')
let activeCaseId = argValue('--case-id', process.env.ALDER_CASE_ID || null)
let caseBank = new Map()
const initialCaseFile = argValue('--case-file', process.env.ALDER_CASE_FILE || null)
if (initialCaseFile) {
  const resolvedCaseFile = path.isAbsolute(initialCaseFile) ? initialCaseFile : path.resolve(INITIAL_CWD, initialCaseFile)
  caseBank = loadCaseBank(resolvedCaseFile)
}
fs.mkdirSync(root, { recursive: true })

const db = new DatabaseSync(path.join(root, 'office.sqlite'))
db.exec(
  'CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, scenario INTEGER, plan TEXT, finished INTEGER DEFAULT 0, policy_mode TEXT DEFAULT \'standard\', workflow TEXT DEFAULT \'d\', case_id TEXT); ' +
  'CREATE TABLE IF NOT EXISTS documents(episode TEXT, id TEXT, record TEXT, PRIMARY KEY(episode, id)); ' +
  'CREATE TABLE IF NOT EXISTS changes(episode TEXT, target TEXT, field TEXT, value TEXT, PRIMARY KEY(episode, target, field))'
)
try {
  db.exec("ALTER TABLE episodes ADD COLUMN policy_mode TEXT DEFAULT 'standard'")
} catch {
  // Column already exists in existing office.sqlite databases.
}
try {
  db.exec("ALTER TABLE episodes ADD COLUMN workflow TEXT DEFAULT 'd'")
} catch {
  // Column already exists in existing office.sqlite databases.
}
try {
  db.exec('ALTER TABLE episodes ADD COLUMN case_id TEXT')
} catch {
  // Column already exists in existing office.sqlite databases.
}

function resolveEpisodeWorkflow(meta) {
  if (meta.case_id) {
    const fullCase = caseBank.get(meta.case_id)
    if (!fullCase) throw Error(`Unknown case_id "${meta.case_id}" (load --case-file first)`)
    return buildBrowserEpisodeFromCase(fullCase)
  }
  return getWorkflow(meta.workflow)
}

function create(n, options = {}) {
  const policyMode = typeof options === 'string' ? options : (options.policyMode || activePolicyMode)
  const caseId = typeof options === 'object' ? (options.caseId ?? activeCaseId) : activeCaseId
  if (caseId) {
    const fullCase = caseBank.get(caseId)
    if (!fullCase) throw Error(`Unknown caseId "${caseId}" in loaded case bank`)
    const wf = buildBrowserEpisodeFromCase(fullCase)
    const id = randomUUID()
    db.exec('BEGIN')
    try {
      db.prepare('INSERT INTO episodes(id, scenario, policy_mode, workflow, case_id) VALUES (?, ?, ?, ?, ?)').run(
        id,
        1,
        policyMode,
        wf.id,
        caseId
      )
      const insert = db.prepare('INSERT INTO documents VALUES(?, ?, ?)')
      for (const row of wf.rows) insert.run(id, row.id, JSON.stringify(row))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return id
  }
  const workflowId = normalizeWorkflowId(typeof options === 'object' ? (options.workflow || activeWorkflow) : activeWorkflow)
  const wf = getWorkflow(workflowId)
  if (!Number.isInteger(n) || n < 1 || n > 5) throw Error('Invalid scenario')
  if (!['standard', 'general'].includes(policyMode)) throw Error('Invalid policyMode')
  const id = randomUUID()
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO episodes(id, scenario, policy_mode, workflow, case_id) VALUES (?, ?, ?, ?, NULL)').run(
      id,
      n,
      policyMode,
      wf.id
    )
    const insert = db.prepare('INSERT INTO documents VALUES(?, ?, ?)')
    for (const row of wf.records(n, { policyMode })) insert.run(id, row.id, JSON.stringify(row))
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return id
}

function episodeMeta(id) {
  const e = db.prepare('SELECT id, scenario, plan, finished, policy_mode, workflow, case_id FROM episodes WHERE id=?').get(id)
  if (!e) throw Error('Unknown episode')
  return { ...e, workflow: normalizeWorkflowId(e.workflow || 'd'), case_id: e.case_id || null }
}

function state(id) {
  const e = episodeMeta(id)
  const wf = resolveEpisodeWorkflow(e)
  const plan = JSON.parse(e.plan)
  const writes = db
    .prepare('SELECT target, field, value FROM changes WHERE episode=?')
    .all(id)
    .map(r => [r.target, r.field, JSON.parse(r.value)])
  return {
    id,
    workflow: wf.id,
    ticketId: wf.ticketId,
    ticketSubtitle: wf.ticketSubtitle,
    simulatedTime: wf.simulatedTime,
    linkedActivityIds: wf.linkedActivityIds,
    dispositionSchema: wf.dispositionSchema,
    plan,
    planSummary: wf.formatPlanSummary(plan),
    writes,
    finished: !!e.finished,
    issues: e.finished ? wf.verify(e.scenario, plan, writes) : null,
    rows: db
      .prepare('SELECT record FROM documents WHERE episode=?')
      .all(id)
      .map(r => JSON.parse(r.record))
  }
}

function save(id, p) {
  const meta = episodeMeta(id)
  const wf = resolveEpisodeWorkflow(meta)
  const plan = wf.normalizePlan(p)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare('UPDATE episodes SET plan=? WHERE id=? AND finished=0').run(JSON.stringify(plan), id).changes) {
      throw Error('Episode closed')
    }
    db.prepare('DELETE FROM changes WHERE episode=?').run(id)
    const put = db.prepare('INSERT INTO changes VALUES(?, ?, ?, ?)')
    for (const [target, field, value] of wf.changes(plan)) put.run(id, target, field, JSON.stringify(value))
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.headers.host !== new URL(url).host) throw Error('Local access only')
    const pathname = new URL(req.url, url).pathname
    if (req.method === 'GET' && ['/', '/app.js'].includes(pathname)) {
      res.setHeader('Content-Type', pathname === '/' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8')
      return res.end(fs.readFileSync(pathname === '/' ? 'index.html' : 'app.js'))
    }
    if (req.method !== 'POST' || req.headers.origin !== url || req.headers['content-type'] !== 'application/json') {
      throw Error('Invalid request')
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 10000) throw Error('Request too large')
    }
    const body = JSON.parse(raw)
    const id = pathname === '/new'
      ? create(body.n, {
          workflow: body.workflow || activeWorkflow,
          policyMode: body.policyMode || activePolicyMode,
          caseId: body.caseId ?? activeCaseId
        })
      : body.id
    if (pathname === '/save') save(id, body.plan)
    if (pathname === '/finish') db.prepare('UPDATE episodes SET finished=1 WHERE id=?').run(id)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(state(id)))
  } catch (e) {
    res.statusCode = 400
    res.end(JSON.stringify({ error: e.message }))
  }
})

await new Promise((resolve, reject) =>
  server.once('error', reject).listen(Number(process.env.PORT || 0), '127.0.0.1', resolve)
)
const url = 'http://127.0.0.1:' + server.address().port
console.log(url)

if (process.argv.includes('--serve')) {
  console.log('Preview mode. Use the launcher for full recording.')
} else {
  const { createRequire } = await import('node:module')
  const { chromium } = createRequire(import.meta.url)('playwright')
  const headless =
    process.argv.includes('--test') ||
    process.argv.includes('--smoke') ||
    process.argv.includes('--headless') ||
    process.argv.includes('--validate') ||
    process.argv.includes('--eval-student')
  const browser = await chromium.launch({ channel: 'chrome', headless })
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })

  let dir = null
  let sessionId = null
  let startedAt = null
  let step = 0
  let before = null
  let lastSnapshot = null
  let pendingAgentAction = null
  let lastCommittedStep = null
  let actorInfo = { actor: 'human' }

  // Capture strictly <main> (public workplace only), excluding researcher <header> and grader output.
  async function snapshot(label) {
    const image = label + '.png'
    const mainLocator = page.locator('main')
    const obs = await observeWorkspace(page, { useCommitted: true })
    let aria = ''
    for (let attempt = 0; attempt < 5; attempt++) {
      const epochBefore = await page.evaluate(() => window.__alderBeginCleanSnapshot?.() ?? 0)
      let epochAfter = epochBefore
      try {
        aria = await mainLocator.ariaSnapshot()
        await mainLocator.screenshot({ path: path.join(dir, image) })
      } finally {
        epochAfter = await page.evaluate(() => window.__alderEndCleanSnapshot?.() ?? 0)
      }
      if (epochAfter === epochBefore) break
    }
    return {
      image,
      aria,
      visible: obs.visible,
      article: obs.article,
      screenTitle: obs.screenTitle,
      breadcrumb: obs.breadcrumb,
      recordId: obs.recordId,
      controls: obs.controls,
      scrollY: obs.scrollY
    }
  }

  function extractVisitedFromEvents(events) {
    let lastSaveIdx = -1
    events.forEach((ev, idx) => {
      if (ev.action?.type === 'save') lastSaveIdx = idx
    })
    const cutoff = lastSaveIdx === -1 ? events.length : lastSaveIdx
    const beforeSave = []
    const all = []
    const pushUnique = (arr, id) => {
      if (id && !arr.includes(id)) arr.push(id)
    }
    events.forEach((ev, idx) => {
      for (const snap of [ev.pre, ev.post]) {
        pushUnique(all, snap?.recordId)
      }
      if (idx < cutoff) {
        for (const snap of [ev.pre, ev.post]) {
          pushUnique(beforeSave, snap?.recordId)
        }
      } else if (idx === cutoff) {
        pushUnique(beforeSave, ev.pre?.recordId)
      }
    })
    return { visitedBeforeSave: beforeSave, visitedAll: all }
  }

  await page.exposeFunction('capture', async (phase, payload, id) => {
    if (phase === 'start') {
      sessionId = id + '-' + Date.now()
      dir = path.join(root, sessionId)
      fs.mkdirSync(dir, { recursive: true })
      startedAt = new Date().toISOString()
      step = 0
      before = null
      fs.writeFileSync(path.join(dir, 'initial.json'), JSON.stringify(state(id), null, 2))
      lastSnapshot = await snapshot('0-initial')
      return
    }
    if (!dir) return

    if (phase === 'resume') {
      lastSnapshot = await snapshot(`resume-${step}`)
      return
    }

    if (phase === 'before') {
      const nextStep = ++step
      const stepId = 'step-' + String(nextStep).padStart(3, '0')
      const currentScrollY = await page.evaluate(() => window.scrollY)
      // Reuse last committed post-action frame when scroll position hasn't changed:
      // guarantees true pre-mutation state for native <select>/<input>/<checkbox> edits and halves screenshot latency.
      const pre =
        lastSnapshot && lastSnapshot.scrollY === currentScrollY
          ? lastSnapshot
          : await snapshot(`${nextStep}-before`)
      before = {
        step: nextStep,
        stepId,
        time: new Date().toISOString(),
        action: payload,
        pre,
        agentMeta: pendingAgentAction
      }
      pendingAgentAction = null
      return
    }

    if (phase === 'after') {
      if (!before) return
      const post = await snapshot(`${before.step}-after`)
      lastSnapshot = post
      const current = state(id)
      const event = {
        step: before.step,
        stepId: before.stepId,
        time: before.time,
        actor: actorInfo.actor || 'human',
        ...(before.agentMeta
          ? {
              agentTurn: before.agentMeta.turn,
              actionDetail: {
                control: before.agentMeta.control,
                controlType: before.agentMeta.controlType,
                controlLabel: before.agentMeta.controlLabel,
                inputValue: before.agentMeta.inputValue
              }
            }
          : {}),
        action: before.action,
        pre: before.pre,
        post,
        plan: current.plan,
        writes: current.writes
      }
      fs.appendFileSync(path.join(dir, 'events.jsonl'), JSON.stringify(event) + '\n')
      lastCommittedStep = { step: event.step, stepId: event.stepId }
      before = null
      return
    }

    if (phase === 'stop') {
      const finalState = state(id)
      const meta = episodeMeta(id)
      const wf = resolveEpisodeWorkflow(meta)
      const stoppedAt = new Date().toISOString()
      fs.writeFileSync(path.join(dir, 'final.json'), JSON.stringify(finalState, null, 2))

      const logPath = path.join(dir, 'events.jsonl')
      const events = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : []

      const { visitedBeforeSave, visitedAll } = extractVisitedFromEvents(events)
      const evidenceAudit = wf.auditEvidence(meta.scenario, visitedBeforeSave, visitedAll)
      const issues = wf.verify(meta.scenario, finalState.plan, finalState.writes)

      // Evaluator-only record (kept completely separate from public events.jsonl and Replay.html).
      const evaluatorRecord = {
        sessionId,
        episodeId: id,
        workflow: wf.id,
        scenario: meta.scenario,
        ...(meta.case_id ? { caseId: meta.case_id } : {}),
        policyMode: meta.policy_mode || 'standard',
        finished: finalState.finished,
        passed: finalState.finished && issues.length === 0,
        issues,
        plan: finalState.plan,
        writes: finalState.writes,
        evidenceAudit,
        ...(wf.caseMetadata ? { caseMetadata: wf.caseMetadata(meta.scenario) } : {})
      }
      fs.writeFileSync(path.join(dir, 'evaluator.json'), JSON.stringify(evaluatorRecord, null, 2))

      const manifest = {
        schemaVersion: '2.0',
        sessionId,
        episodeId: id,
        workflow: wf.id,
        ticketId: wf.ticketId,
        createdAt: startedAt,
        stoppedAt,
        simulatedTime: wf.simulatedTime,
        actor: actorInfo.actor || 'human',
        profileId: actorInfo.profileId || null,
        profileVersion: actorInfo.profileVersion || null,
        stepCount: events.length,
        isolation: {
          publicObserverFiles: ['manifest.json', 'events.jsonl', 'Replay.html', '*.png'],
          expertPrivateFiles: ['private-briefing.json', 'expert-private.jsonl'],
          evaluatorOnlyFiles: ['evaluator.json', 'initial.json', 'final.json', 'result.json']
        }
      }
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))

      const serialized = JSON.stringify(events).replaceAll('<', '\\u003c')
      const replayHtml = fs.readFileSync('replay.html', 'utf8').replace('/*EVENTS*/', () => serialized)
      fs.writeFileSync(path.join(dir, 'Replay.html'), replayHtml)
      console.log('Saved ' + dir)

      dir = null
      sessionId = null
      before = null
      lastSnapshot = null
      actorInfo = { actor: 'human' }
    }
  })

  const recorderBridge = () => dir
  recorderBridge.getDir = () => dir
  recorderBridge.setActor = info => {
    actorInfo = info || { actor: 'human' }
  }
  recorderBridge.setPendingAction = meta => {
    pendingAgentAction = meta
    lastCommittedStep = null
  }
  recorderBridge.consumeCommittedStep = () => {
    const s = lastCommittedStep
    lastCommittedStep = null
    return s
  }
  recorderBridge.setPolicyMode = mode => {
    if (['standard', 'general'].includes(mode)) activePolicyMode = mode
  }
  recorderBridge.setWorkflow = wf => {
    activeWorkflow = normalizeWorkflowId(wf)
  }
  recorderBridge.setCaseId = cid => {
    activeCaseId = cid || null
  }
  recorderBridge.loadCaseBank = filePath => {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(INITIAL_CWD, filePath)
    caseBank = loadCaseBank(resolved)
    return caseBank
  }
  recorderBridge.getCaseBank = () => caseBank

  await page.goto(url)
  if (process.argv.includes('--validate')) {
    try {
      const { runExpertValidation } = await import('./validate-expert.mjs')
      await runExpertValidation(page, recorderBridge)
    } finally {
      await browser.close()
      server.close()
      db.close()
    }
  } else if (process.argv.includes('--eval-student')) {
    try {
      const { runStudentBrowserEval } = await import('../Training/eval_browser.mjs')
      await runStudentBrowserEval(page, recorderBridge)
    } finally {
      await browser.close()
      server.close()
      db.close()
    }
  } else if (process.argv.includes('--agent')) {
    try {
      const { runBuyer } = await import('./buyer.mjs')
      await runBuyer(page, recorderBridge)
    } finally {
      await browser.close()
      server.close()
      db.close()
    }
  } else if (process.argv.includes('--test')) {
    try {
      await (await import('./test.mjs')).test(page, recorderBridge)
    } finally {
      await browser.close()
      server.close()
      db.close()
    }
  } else {
    browser.on('disconnected', () => process.exit())
  }
}
