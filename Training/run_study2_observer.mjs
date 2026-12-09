#!/usr/bin/env node
/**
 * Study 2 Stage 2 Observer + Matched Exporter (4 Questioning Policies on 24 Frozen Demos).
 *
 * Reuses Policy 1 (`hypothesis_discrimination`) from `Study1/stage2-observer/` ($0.00) and runs
 * the 3 Study 2 policies (`uncertainty`, `expertise`, `transfer`) in parallel via OpenRouter
 * with Arm C elicitation + strict pre-action note formatting, zero-leak auditing, question-selection
 * overlap diagnostics, and matched Tinker JSONL exports (both Sparse-Note and Dense-CoT).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSessionForObserver, getObserverPrefix } from '../Alder/replay.mjs'
import { createMockBackend, createOpenRouterBackend } from '../Observer/llm.mjs'
import { classifyOpportunity, runSelectiveObserver } from '../Observer/observer.mjs'
import { POLICY_DEFAULTS } from '../Observer/policies.mjs'
import {
  DEFAULT_BUDGET,
  OBSERVER_SCHEMA_VERSION,
  POLICY_ID_STUDY1,
  STUDENT_DEPLOYMENT_INSTRUCTION,
  auditTextForLeaks,
  resolveDemonstratedAction
} from '../Observer/schema.mjs'
import {
  buildMatchedStudentInput,
  detectPostActionLeaks,
  sanitizeDecisionNote,
  validateDecisionNote
} from '../Observer/export.mjs'
import { renderTinkerDatum } from './loader.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..')

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
    ? process.argv[idx + 1]
    : fallback
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return []
  return fs
    .readFileSync(p, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

function writeJsonl(p, rows) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8')
}

function makeExampleId(sessionId, stepId, policyId) {
  return crypto.createHash('sha256').update(`${sessionId}::${stepId}::${policyId}`).digest('hex').slice(0, 16)
}

function cleanLabel(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripRecordIdsFromLabel(label) {
  return cleanLabel(label)
    .replace(/\b[A-Z]{1,3}-\d+[A-Z]?\b/g, '')
    .replace(/\(\d+\)/g, '')
    .replace(/[·•]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Deterministic 6-8 word pre-action routine cue (100% identical to `build_dense_cot_dataset.mjs`).
 * Applied identically across all 4 policies at non-interviewed steps so free-decode emits live CoT.
 */
function buildDeterministicRoutineNote(row) {
  const act = row.targetAction || {}
  const screen = row.studentInput?.currentScreen || {}
  const controls = row.studentInput?.controls || []
  const ctrl = controls.find(c => c.control === act.control) || {}
  const label = cleanLabel(ctrl.label || act.label || '')
  const type = String(ctrl.type || act.type || 'button')
  const val = cleanLabel(act.value || '')
  const screenTitle = cleanLabel(screen.title || '')

  if (label === 'Finish and grade') return 'Submit the saved disposition to complete the request.'
  if (label === 'Save plan') return 'Save the completed disposition fields before finishing.'
  if (label === 'Resolve request' || label === 'View plan') {
    return 'Open the disposition form to record the decision.'
  }
  if (label === '← Back') return 'Return to the previous workspace screen.'
  if (type === 'search') return 'Enter a search query to locate relevant records.'
  if (label === 'Search' && type === 'submit') return 'Run the workspace search for matching records.'
  if (type === 'select') {
    if (label === 'Disposition') return 'Select the disposition option matching verified evidence.'
    return `Set ${stripRecordIdsFromLabel(label).toLowerCase() || 'field'} to match verified records.`
  }
  if (type === 'number') return 'Enter the verified quantity required by the disposition.'
  if (type === 'checkbox') return 'Set the disposition checkbox per verified operational constraints.'
  if (/^(Requests|Inbox|Orders|Suppliers|Inventory|Approvals|Documents|Directory)\b/.test(label)) {
    const area = label.split(/\s+/)[0].toLowerCase()
    return `Open ${area} to inspect relevant supporting records.`
  }
  if (screenTitle === 'Resolve request') return 'Update the disposition form using verified evidence.'
  const cleanTarget = stripRecordIdsFromLabel(label).toLowerCase()
  if (cleanTarget.includes('acknowledgment') || cleanTarget.includes('status') || cleanTarget.includes('delivery')) {
    return 'Open delivery record to verify timing and quantities.'
  }
  if (cleanTarget.includes('roster') || cleanTarget.includes('opening') || cleanTarget.includes('schedule')) {
    return 'Open roster record to confirm timing and demand.'
  }
  if (cleanTarget.includes('allocation') || cleanTarget.includes('ledger') || cleanTarget.includes('stock') || cleanTarget.includes('inventory')) {
    return 'Check stock and reservations before committing inventory.'
  }
  if (cleanTarget.includes('shuttle') || cleanTarget.includes('transfer') || cleanTarget.includes('freight') || cleanTarget.includes('priority')) {
    return 'Inspect transfer or freight option for feasibility and cost.'
  }
  if (cleanTarget.includes('quote') || cleanTarget.includes('bid') || cleanTarget.includes('spec') || cleanTarget.includes('finish')) {
    return 'Review supplier quote and specification details.'
  }
  if (cleanTarget.includes('approval') || cleanTarget.includes('amendment') || cleanTarget.includes('delegat') || cleanTarget.includes('authority')) {
    return 'Verify governing approval status, scope, and authority.'
  }
  if (cleanTarget.includes('policy') || cleanTarget.includes('archive') || cleanTarget.includes('precedent')) {
    return 'Check policy and precedent rules for this decision.'
  }
  return 'Open the linked record to verify operational details.'
}

// Calibrated budgets: `uncertainty` calibrated strictly on 3-trace training pilot (TRAIN-D-01, TRAIN-S1-01, TRAIN-A1-01).
const STUDY2_POLICY_CONFIGS = {
  hypothesis_discrimination: {
    policyId: POLICY_ID_STUDY1,
    budget: { baseThreshold: 0.45, thresholdStep: 0.15 }
  },
  uncertainty: {
    policyId: 'study2_uncertainty_cal',
    budget: { baseThreshold: 0.3, thresholdStep: 0.05 }
  },
  expertise: {
    policyId: POLICY_DEFAULTS.expertise.defaultBranchId,
    budget: { baseThreshold: 0.5, thresholdStep: 0.15 }
  },
  transfer: {
    policyId: POLICY_DEFAULTS.transfer.defaultBranchId,
    budget: { baseThreshold: 0.15, thresholdStep: 0.1 }
  }
}

async function exportArmCOnly({ sessionDir, branchDir, exportDir, policyId, backend }) {
  const session = loadSessionForObserver(sessionDir)
  const interviewsRoot = path.join(branchDir, 'interviews')
  const selectorRecords = readJsonl(path.join(interviewsRoot, `${policyId}.jsonl`))
  const armCRecords = readJsonl(path.join(interviewsRoot, `${policyId}__armC.jsonl`))
  if (!selectorRecords.length) throw Error(`Missing selector branch ${policyId}.jsonl in ${interviewsRoot}`)

  const selectedSteps = selectorRecords.filter(r => r.selected)
  const armCByStep = new Map(armCRecords.map(r => [r.step, r]))
  if (armCByStep.size !== selectedSteps.length) {
    throw Error(`Arm C answer count mismatch: selected=${selectedSteps.length} armC=${armCByStep.size}`)
  }

  const armCRows = []
  const auditRows = []
  let formatterCostUSD = 0
  let totalValidationIssues = 0

  for (let step = 1; step <= session.stepCount; step++) {
    const { studentInput, boundedPreContext } = buildMatchedStudentInput(session.events, step)
    const prefixRevealed = getObserverPrefix(session.events, step, { revealAction: true })
    const resolvedAction = resolveDemonstratedAction(prefixRevealed)
    const stepId = prefixRevealed.stepId
    const cAns = armCByStep.get(step) || null
    const annotated = Boolean(cAns)

    let noteC = null
    if (annotated) {
      let fmt = await backend.formatDecisionNote({
        publicPreContext: boundedPreContext,
        question: cAns.question,
        rawAnswer: cAns.rawAnswer
      })
      formatterCostUSD += Number(fmt.meta?.usage?.costUSD || 0)
      let clean = sanitizeDecisionNote(fmt.note, cAns.rawAnswer, DEFAULT_BUDGET.maxNoteWords)
      let postLeaks = detectPostActionLeaks(clean.note, boundedPreContext, prefixRevealed.immediatePost)
      let retried = false
      if (postLeaks.length > 0) {
        retried = true
        fmt = await backend.formatDecisionNote({
          publicPreContext: boundedPreContext,
          question: cAns.question,
          rawAnswer: cAns.rawAnswer,
          forbiddenPostOnlyTokens: postLeaks
        })
        formatterCostUSD += Number(fmt.meta?.usage?.costUSD || 0)
        clean = sanitizeDecisionNote(fmt.note, cAns.rawAnswer, DEFAULT_BUDGET.maxNoteWords)
        postLeaks = detectPostActionLeaks(clean.note, boundedPreContext, prefixRevealed.immediatePost)
      }
      const issues = [
        ...validateDecisionNote(clean.note, DEFAULT_BUDGET.maxNoteWords),
        ...postLeaks.map(tok => `Post-action leak: ${tok}`)
      ]
      if (issues.length) totalValidationIssues += issues.length
      noteC = clean.note
      auditRows.push({
        schemaVersion: OBSERVER_SCHEMA_VERSION,
        sessionId: session.sessionId,
        policyId,
        step,
        stepId,
        questionHash: cAns.questionHash,
        question: cAns.question,
        action: resolvedAction,
        rawAnswer: cAns.rawAnswer,
        normalizedNote: noteC,
        noteWordCount: clean.wordCount,
        retriedForPostLeak: retried,
        postActionLeaks: postLeaks,
        validationIssues: issues
      })
    }

    const targetObj = noteC
      ? { note: noteC, control: resolvedAction.control, value: resolvedAction.value }
      : { control: resolvedAction.control, value: resolvedAction.value }
    const targetJson = JSON.stringify(targetObj)

    // Verify zero forbidden leaks in public input + target
    const leaks = auditTextForLeaks(JSON.stringify(studentInput) + '\n' + targetJson)
    if (leaks.length) {
      throw Error(`Leak detected at ${session.sessionId} step ${step}: ${leaks.join(', ')}`)
    }

    armCRows.push({
      schemaVersion: OBSERVER_SCHEMA_VERSION,
      exampleId: makeExampleId(session.sessionId, stepId, policyId),
      sessionId: session.sessionId,
      policyId,
      arm: 'C',
      step,
      stepId,
      annotated,
      questionHash: cAns?.questionHash || null,
      exampleWeight: 1,
      studentInput,
      targetAction: resolvedAction,
      targetNote: noteC,
      targetJson,
      messages: [
        { role: 'system', content: STUDENT_DEPLOYMENT_INSTRUCTION, loss_weight: 0 },
        { role: 'user', content: JSON.stringify(studentInput), loss_weight: 0 },
        { role: 'assistant', content: targetJson, loss_weight: 1 }
      ]
    })
  }

  fs.mkdirSync(exportDir, { recursive: true })
  writeJsonl(path.join(exportDir, 'armC.jsonl'), armCRows)
  writeJsonl(path.join(exportDir, 'audit.jsonl'), auditRows)
  const manifest = {
    schemaVersion: OBSERVER_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    sessionId: session.sessionId,
    policyId,
    exampleCount: armCRows.length,
    annotatedCount: selectedSteps.length,
    validationIssues: totalValidationIssues,
    formatterCostUSD: Number(formatterCostUSD.toFixed(6))
  }
  fs.writeFileSync(path.join(exportDir, 'export-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

function summarizeSelector(records) {
  const sel = records.filter(r => r.selected)
  const bySubgoal = {}
  let invQ = 0
  let decQ = 0
  for (const r of sel) {
    const sg = r.taskModel?.currentSubgoal || 'unknown'
    bySubgoal[sg] = (bySubgoal[sg] || 0) + 1
    if (r.category === 'investigation_search' || r.category === 'investigation_record') invQ++
    else decQ++
  }
  return {
    totalSteps: records.length,
    eligibleSteps: records.filter(r => r.eligible).length,
    questionsAsked: sel.length,
    investigationQuestions: invQ,
    decisionQuestions: decQ,
    askedSteps: sel.map(r => r.step),
    bySubgoal,
    navigationSurpriseFlags: records.filter(r => r.policyEvaluation?.diagnostics?.navigationSurpriseFlag).length,
    ceilingSaturationFlags: records.filter(r => r.policyEvaluation?.diagnostics?.ceilingSaturationFlag).length
  }
}

function buildTinkerRowFromArmC(row, denseCot, caseId, policyName) {
  const existingAssistant = row.targetJson || row.messages?.[2]?.content
  const parsedExisting = JSON.parse(existingAssistant)
  const studentInput = row.studentInput || JSON.parse(row.messages[1].content)
  const targetAction = row.targetAction || { control: parsedExisting.control, value: parsedExisting.value }
  const annotated = Boolean(row.annotated || (typeof parsedExisting.note === 'string' && parsedExisting.note.trim()))
  let targetJson = existingAssistant
  let noteSource = annotated ? 'interview' : 'none'
  let targetNote = row.targetNote || parsedExisting.note || null
  if (denseCot && !annotated) {
    const routineNote = buildDeterministicRoutineNote({ studentInput, targetAction })
    targetNote = routineNote
    noteSource = 'deterministic_routine'
    targetJson = JSON.stringify({
      note: routineNote,
      control: targetAction.control,
      value: targetAction.value
    })
  }
  const messages = [
    { role: 'system', content: STUDENT_DEPLOYMENT_INSTRUCTION, loss_weight: 0 },
    { role: 'user', content: JSON.stringify(studentInput), loss_weight: 0 },
    { role: 'assistant', content: targetJson, loss_weight: 1 }
  ]
  const datum = renderTinkerDatum(
    {
      ...row,
      annotated,
      exampleWeight: 1,
      messages
    },
    'C'
  )
  return {
    ...datum,
    caseId,
    policy: policyName,
    noteSource,
    targetNote,
    estimatedTokens: datum.tokenStats?.totalTokens || 0
  }
}

async function main() {
  const stage1ManifestPath = path.resolve(
    REPO_ROOT,
    argValue('--stage1-manifest', 'Study1/stage1-demos/stage1-manifest.json')
  )
  const study1ObsDir = path.resolve(REPO_ROOT, argValue('--study1-obs', 'Study1/stage2-observer'))
  const calDir = path.resolve(REPO_ROOT, argValue('--cal-dir', 'Study2/calibration-3trace'))
  const outDir = path.resolve(REPO_ROOT, argValue('--out', 'Study2/stage2-observer'))
  const sparseOut = path.resolve(REPO_ROOT, argValue('--tinker-sparse-out', 'Study2/stage2-tinker-sparse'))
  const denseOut = path.resolve(REPO_ROOT, argValue('--tinker-dense-out', 'Study2/stage2-tinker-dense-cot'))
  const policies = argValue('--policies', 'uncertainty,expertise,transfer')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const concurrency = Number(argValue('--concurrency', '6'))
  const maxUsd = Number(argValue('--max-usd', '25.00'))
  const model = argValue('--model', 'openai/gpt-5.4')
  const mock = process.argv.includes('--mock')
  const limit = Number(argValue('--limit', '0'))

  if (!mock && !process.env.OPENROUTER_API_KEY) {
    throw Error('OPENROUTER_API_KEY must be set unless --mock is passed')
  }

  const stage1 = JSON.parse(fs.readFileSync(stage1ManifestPath, 'utf8'))
  let traces = (stage1.records || []).filter(r => (r.credible || r.reused) && r.sessionDir)
  if (limit > 0) traces = traces.slice(0, limit)
  if (!traces.length) throw Error(`No credible traces found in ${stage1ManifestPath}`)

  const jobs = []
  for (const policy of policies) {
    if (!STUDY2_POLICY_CONFIGS[policy]) throw Error(`Unknown Study 2 policy "${policy}"`)
    for (const tr of traces) {
      jobs.push({ policy, caseId: tr.caseId, workflow: tr.workflow, sessionDir: tr.sessionDir })
    }
  }

  fs.mkdirSync(outDir, { recursive: true })
  console.log(
    `[study2-obs] Running ${jobs.length} policy-traces (${traces.length} traces × [${policies.join(', ')}]) ` +
      `mode=${mock ? 'mock' : `live:${model}`} concurrency=${concurrency} maxUsd=$${maxUsd.toFixed(2)}`
  )

  let spentUsd = 0
  let capHit = false
  const results = new Array(jobs.length)
  let nextIdx = 0

  async function worker(wId) {
    while (true) {
      const i = nextIdx++
      if (i >= jobs.length) break
      const job = jobs[i]
      const cfg = STUDY2_POLICY_CONFIGS[job.policy]
      const traceRoot = path.join(outDir, job.policy, job.caseId)
      const branchDir = path.join(traceRoot, 'branches')
      const exportDir = path.join(traceRoot, 'exports')
      const expManifestPath = path.join(exportDir, 'export-manifest.json')
      const selPath = path.join(branchDir, 'interviews', `${cfg.policyId}.jsonl`)

      if (fs.existsSync(expManifestPath) && fs.existsSync(selPath)) {
        const expM = JSON.parse(fs.readFileSync(expManifestPath, 'utf8'))
        const sum = summarizeSelector(readJsonl(selPath))
        results[i] = { ...job, reused: true, costUSD: 0, exportManifest: expM, selectorSummary: sum, ok: true }
        console.log(`[study2 w${wId}] REUSE ${job.policy}/${job.caseId}: Q=${sum.questionsAsked} steps=${JSON.stringify(sum.askedSteps)}`)
        continue
      }

      if (capHit || spentUsd >= maxUsd) {
        capHit = true
        results[i] = { ...job, skippedCap: true, ok: false }
        continue
      }

      // Reuse already-completed 3-trace calibration branches for expertise & transfer ($0.00!)
      let obsUsd = 0
      let practiceBankHash = null
      const calSelPath = path.join(calDir, job.caseId, job.policy, 'interviews', `${cfg.policyId}.jsonl`)
      const calArmCPath = path.join(calDir, job.caseId, job.policy, 'interviews', `${cfg.policyId}__armC.jsonl`)
      if (!mock && job.policy !== 'uncertainty' && fs.existsSync(calSelPath) && fs.existsSync(calArmCPath)) {
        fs.mkdirSync(path.join(branchDir, 'interviews'), { recursive: true })
        fs.copyFileSync(calSelPath, selPath)
        fs.copyFileSync(calArmCPath, path.join(branchDir, 'interviews', `${cfg.policyId}__armC.jsonl`))
        console.log(`[study2 w${wId}] REUSE-CAL ${job.policy}/${job.caseId} selector+armC branch ($0.00)`)
      }

      const backend = mock ? createMockBackend() : createOpenRouterBackend({ model, live: true })

      try {
        if (!fs.existsSync(selPath)) {
          fs.mkdirSync(branchDir, { recursive: true })
          const obs = await runSelectiveObserver({
            sessionDir: job.sessionDir,
            outputDir: branchDir,
            policy: job.policy,
            policyId: cfg.policyId,
            backend,
            budget: cfg.budget,
            runArms: ['C']
          })
          obsUsd = Number(obs.costsUSD?.total || 0)
          practiceBankHash = obs.practiceBankHash || null
        }

        const expM = await exportArmCOnly({
          sessionDir: job.sessionDir,
          branchDir,
          exportDir,
          policyId: cfg.policyId,
          backend
        })
        const totalUsd = obsUsd + Number(expM.formatterCostUSD || 0)
        spentUsd += totalUsd
        const sum = summarizeSelector(readJsonl(selPath))
        results[i] = {
          ...job,
          reused: false,
          ok: true,
          costUSD: Number(totalUsd.toFixed(5)),
          practiceBankHash,
          exportManifest: expM,
          selectorSummary: sum
        }
        console.log(
          `[study2 w${wId}] DONE ${job.policy}/${job.caseId}: Q=${sum.questionsAsked} ` +
            `(inv=${sum.investigationQuestions},dec=${sum.decisionQuestions}) steps=${JSON.stringify(sum.askedSteps)} ` +
            `usd=$${totalUsd.toFixed(4)} cum=$${spentUsd.toFixed(4)}`
        )
      } catch (e) {
        results[i] = { ...job, ok: false, error: e.message }
        console.error(`[study2 w${wId}] ERROR ${job.policy}/${job.caseId}: ${e.message}`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, (_, idx) => worker(idx + 1)))

  // Assemble all 4 policies (Policy 1 reused from Study 1 + Policies 2-4 from Study 2)
  const allPolicies = ['hypothesis_discrimination', ...policies]
  const policyStats = {}
  const askedStepSets = {}
  fs.mkdirSync(sparseOut, { recursive: true })
  fs.mkdirSync(denseOut, { recursive: true })

  for (const pol of allPolicies) {
    const sparseRows = []
    const denseRows = []
    let totalQ = 0
    let invQ = 0
    let decQ = 0
    let navFlags = 0
    let ceilFlags = 0
    let totalCost = 0
    let valIssues = 0
    const byWf = { d: { traces: 0, q: 0 }, s1: { traces: 0, q: 0 }, a1: { traces: 0, q: 0 } }
    const bySubgoal = {}
    const stepSet = new Set()

    for (const tr of traces) {
      const selFile =
        pol === 'hypothesis_discrimination'
          ? path.join(study1ObsDir, tr.caseId, 'branches', 'interviews', `${POLICY_ID_STUDY1}.jsonl`)
          : path.join(outDir, pol, tr.caseId, 'branches', 'interviews', `${STUDY2_POLICY_CONFIGS[pol].policyId}.jsonl`)
      const armCFile =
        pol === 'hypothesis_discrimination'
          ? path.join(study1ObsDir, tr.caseId, 'exports', 'armC.jsonl')
          : path.join(outDir, pol, tr.caseId, 'exports', 'armC.jsonl')
      if (!fs.existsSync(selFile) || !fs.existsSync(armCFile)) continue

      const sum = summarizeSelector(readJsonl(selFile))
      totalQ += sum.questionsAsked
      invQ += sum.investigationQuestions
      decQ += sum.decisionQuestions
      navFlags += sum.navigationSurpriseFlags
      ceilFlags += sum.ceilingSaturationFlags
      for (const s of sum.askedSteps) stepSet.add(`${tr.caseId}::${s}`)
      for (const [sg, cnt] of Object.entries(sum.bySubgoal)) bySubgoal[sg] = (bySubgoal[sg] || 0) + cnt
      if (byWf[tr.workflow]) {
        byWf[tr.workflow].traces++
        byWf[tr.workflow].q += sum.questionsAsked
      }

      const armCRows = readJsonl(armCFile)
      for (const r of armCRows) {
        sparseRows.push(buildTinkerRowFromArmC(r, false, tr.caseId, pol))
        denseRows.push(buildTinkerRowFromArmC(r, true, tr.caseId, pol))
      }
    }

    for (const r of results.filter(x => x && x.policy === pol)) {
      totalCost += Number(r.costUSD || 0)
      valIssues += Number(r.exportManifest?.validationIssues || 0)
    }

    writeJsonl(path.join(sparseOut, `tinker-policy_${pol}.jsonl`), sparseRows)
    writeJsonl(path.join(denseOut, `tinker-policy_${pol}.jsonl`), denseRows)

    askedStepSets[pol] = stepSet
    policyStats[pol] = {
      policy: pol,
      budget: STUDY2_POLICY_CONFIGS[pol].budget,
      tracesIncluded: byWf.d.traces + byWf.s1.traces + byWf.a1.traces,
      totalExamples: sparseRows.length,
      totalQuestions: totalQ,
      meanQuestionsPerTrace: Number((totalQ / Math.max(1, traces.length)).toFixed(3)),
      investigationQuestions: invQ,
      decisionQuestions: decQ,
      navigationSurpriseFlags: navFlags,
      ceilingSaturationFlags: ceilFlags,
      validationIssues: valIssues,
      costUSD: Number(totalCost.toFixed(4)),
      byWorkflow: byWf,
      bySubgoal,
      maxTokensSparse: sparseRows.length ? Math.max(...sparseRows.map(r => r.estimatedTokens)) : 0,
      maxTokensDense: denseRows.length ? Math.max(...denseRows.map(r => r.estimatedTokens)) : 0
    }
  }

  // Compute pairwise Jaccard overlap on exact (caseId, step) asked pairs
  const overlapMatrix = {}
  for (const a of allPolicies) {
    overlapMatrix[a] = {}
    for (const b of allPolicies) {
      const sa = askedStepSets[a]
      const sb = askedStepSets[b]
      let inter = 0
      for (const x of sa) if (sb.has(x)) inter++
      const union = sa.size + sb.size - inter
      overlapMatrix[a][b] = {
        intersection: inter,
        union,
        jaccard: union ? Number((inter / union).toFixed(3)) : 0
      }
    }
  }

  const summary = {
    createdAt: new Date().toISOString(),
    mode: mock ? 'mock' : `live:${model}`,
    traceCount: traces.length,
    totalJobs: jobs.length,
    okCount: results.filter(r => r?.ok).length,
    capHit,
    totalSpendUSD: Number(spentUsd.toFixed(5)),
    policyStats,
    askedStepOverlapMatrix: overlapMatrix,
    tinkerSparseDir: sparseOut,
    tinkerDenseDir: denseOut
  }
  fs.writeFileSync(path.join(outDir, 'study2-observer-summary.json'), JSON.stringify(summary, null, 2) + '\n')

  console.log('\n=== STUDY 2 OBSERVER DIAGNOSTICS ===')
  for (const pol of allPolicies) {
    const s = policyStats[pol]
    console.log(
      `  ${pol.padEnd(26)} | traces=${s.tracesIncluded}/${traces.length} | Q=${s.totalQuestions} ` +
        `(${s.meanQuestionsPerTrace}/trace, inv=${s.investigationQuestions}, dec=${s.decisionQuestions}) | ` +
        `navFlags=${s.navigationSurpriseFlags} ceilFlags=${s.ceilingSaturationFlags} | usd=$${s.costUSD}`
    )
  }
  console.log(`Total OpenRouter spend: $${spentUsd.toFixed(4)} (capHit=${capHit})`)
  console.log(`Summary written: ${path.join(outDir, 'study2-observer-summary.json')}`)

  if (summary.okCount !== summary.totalJobs) process.exit(1)
}

main().catch(err => {
  console.error('[study2-obs] FATAL:', err)
  process.exit(1)
})
