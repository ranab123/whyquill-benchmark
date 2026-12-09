import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  auditExportForSecrets,
  isSensitiveFieldMeta,
  redactSensitiveText,
  sanitizeDecisionNote,
  slugifyTaskTitle
} from './shared/privacy.js'
import {
  PROVIDER_CONFIGS,
  buildProviderRequest,
  classifyStepOpportunity,
  computeHypothesisPairScore,
  computeThreshold,
  createSelectorState,
  evaluateStepForInterview,
  extractProviderText,
  testProviderConnection
} from './shared/observer-engine.js'
import {
  buildExportBundle,
  buildTaskCorpusBundle,
  buildTaskPlaybookMarkdown
} from './shared/exporter.js'
import { estimateStorageStats, stripSessionScreenshots } from './shared/db.js'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))

// 1. Manifest & file completeness check
{
  const manifest = JSON.parse(fs.readFileSync(path.join(THIS_DIR, 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.equal(manifest.short_name, 'QUILL')
  assert.ok(manifest.description.length <= 132, `CWS description must be <= 132 chars, got ${manifest.description.length}`)
  assert.equal(manifest.web_accessible_resources, undefined, 'No unused web_accessible_resources (<all_urls>) for CWS compliance')
  assert.ok(manifest.content_security_policy?.extension_pages?.includes("script-src 'self'"))
  assert.equal(manifest.background.service_worker, 'background.js')
  assert.equal(manifest.action.default_popup, 'popup.html')
  for (const rel of [
    'background.js',
    'content.js',
    'popup.html',
    'popup.js',
    'review.html',
    'review.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png'
  ]) {
    assert.ok(fs.existsSync(path.join(THIS_DIR, rel)), `Missing extension file: ${rel}`)
  }
  console.log('Passed Test 1: MV3 manifest schema & all required extension assets present')
}

// 2. Privacy redaction, sensitive field detection, slugifier, and note sanitizer
{
  assert.equal(slugifyTaskTitle('Weekly Vendor Quote Review (Q2)!'), 'weekly-vendor-quote-review-q2')
  assert.equal(slugifyTaskTitle('   '), 'untitled-task')

  assert.equal(isSensitiveFieldMeta({ type: 'password' }), true)
  assert.equal(isSensitiveFieldMeta({ autocomplete: 'cc-number' }), true)
  assert.equal(isSensitiveFieldMeta({ name: 'openrouter_api_key' }), true)
  assert.equal(isSensitiveFieldMeta({ type: 'text', label: 'Vendor Name' }), false)

  const dirty = 'Key sk-or-v1-abcdefghijklmnopqrstuvwxyz123456 and SSN 123-45-6789 and Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456'
  const red = redactSensitiveText(dirty)
  assert.ok(!red.text.includes('sk-or-v1-'))
  assert.ok(!red.text.includes('123-45-6789'))
  assert.ok(red.redactions.length >= 3)
  assert.equal(auditExportForSecrets(red.text).ok, true)
  assert.equal(auditExportForSecrets(dirty).ok, false)

  const longNote =
    'The released opening roster governs Friday demand rather than the superseded draft. Always check the donor allocation ledger before booking an interproperty shuttle so active guest reservations are never displaced by a temporary transfer across sister hotel properties.'
  const cleanNote = sanitizeDecisionNote(longNote, { maxWords: 20 })
  assert.ok(cleanNote.split(/\s+/).length <= 20)
  assert.ok(cleanNote.endsWith('.'))
  console.log('Passed Test 2: Privacy field blocking, secret redaction, task slugifier & sentence-boundary note sanitizer')
}

// 3. Causal selective observer: rising thresholds, pair math, sub-budget, 0-3 cap & deduplication
{
  assert.equal(computeThreshold('hypothesis_discrimination', 0), 0.45)
  assert.equal(computeThreshold('hypothesis_discrimination', 1), 0.60)
  assert.equal(computeThreshold('hypothesis_discrimination', 2), 0.75)

  // 3 rules where rule 0 differs from 1 & 2 on both answer and counterfactual action -> 2/3 pairs = 0.6667
  const pairScore = computeHypothesisPairScore(
    ['yes', 'no', 'no'],
    [['transfer', 'rush'], ['rush', 'rush'], ['rush', 'rush']]
  )
  assert.equal(pairScore, 0.6667)

  const state = createSelectorState({ policyId: 'hypothesis_discrimination', taskTitle: 'Friday linen review' })
  const fakeSteps = [
    { step: 1, stepId: 'step-001', action: { type: 'click', controlLabel: 'Back', tag: 'button' } },
    { step: 2, stepId: 'step-002', action: { type: 'click', controlLabel: 'ACK-82 · Acknowledgment · PO-482', tag: 'button' } },
    { step: 3, stepId: 'step-003', action: { type: 'click', controlLabel: 'POL-1 · Purchasing authority policy', tag: 'button' } },
    { step: 4, stepId: 'step-004', action: { type: 'click', controlLabel: 'RS-2 · Linden allocation ledger', tag: 'button' } },
    { step: 5, stepId: 'step-005', action: { type: 'select', controlLabel: 'Disposition', controlType: 'select', tag: 'select', inputValue: 'Reserve a transfer' } },
    { step: 6, stepId: 'step-006', action: { type: 'submit', controlLabel: 'Save plan', tag: 'button' } }
  ]

  const decisions = []
  for (const ev of fakeSteps) {
    decisions.push(await evaluateStepForInterview(ev, fakeSteps.slice(0, ev.step - 1), state))
  }
  assert.equal(decisions[0].selected, false, 'Back navigation must be ineligible')
  const selected = decisions.filter(d => d.selected)
  assert.ok(selected.length >= 2 && selected.length <= 3, `Expected 2-3 selected questions, got ${selected.length}`)
  assert.ok(state.questionsAsked <= 3, 'Never exceed 3-question cap')
  assert.ok(selected.some(d => d.category === 'commit_decision' || d.category === 'disposition_parameter'), 'Sub-budget must preserve capacity for commitment steps')
  console.log('Passed Test 3: Causal selective observer thresholds, pair math, sub-budget & 0–3 cap')
}

// 4. Rich trace export bundle (events, interviews, train-sft.jsonl, Replay.html, zero secrets)
{
  const session = {
    sessionId: '2026-12-09T02-00-00-abcde',
    taskTitle: 'Friday Linen Coverage',
    taskSlug: 'friday-linen-coverage',
    policyId: 'hypothesis_discrimination',
    interviewMode: 'live',
    createdAt: '2026-12-09T02:00:00.000Z',
    stoppedAt: '2026-12-09T02:02:00.000Z',
    events: [
      {
        step: 1,
        stepId: 'step-001',
        time: '2026-12-09T02:00:10.000Z',
        action: { type: 'click', controlIndex: 3, controlLabel: 'ACK-82 · Acknowledgment', inputValue: '' },
        pre: { title: 'PO-482', urlHost: 'localhost', visible: 'Two runs; see ACK-82. Ignore sk-or-v1-12345678901234567890', controls: [] },
        post: { title: 'ACK-82', urlHost: 'localhost', visible: 'Run 1: 50 Fri, Run 2: 70 Mon.', controls: [] }
      },
      {
        step: 2,
        stepId: 'step-002',
        time: '2026-12-09T02:00:25.000Z',
        action: { type: 'select', controlIndex: 5, controlLabel: 'Disposition', inputValue: 'Reserve a transfer' },
        pre: { title: 'Resolve request', urlHost: 'localhost', visible: 'Choose an action', controls: [] },
        post: { title: 'Resolve request', urlHost: 'localhost', visible: 'Reserve a transfer selected', controls: [] }
      }
    ],
    interviews: [
      {
        step: 2,
        selected: true,
        policyId: 'hypothesis_discrimination',
        category: 'disposition_parameter',
        subgoal: 'formulate_and_commit',
        score: 0.78,
        threshold: 0.45,
        question: 'What condition made Reserve a transfer the right choice here?',
        rawAnswer: 'Donor stock had 30 uncommitted sets during the Friday shuttle window, covering the shortage at $0 incremental fee.',
        decisionNote: 'Donor stock had 30 uncommitted sets during the Friday shuttle window, covering the shortage at $0 incremental fee.',
        askedLive: true,
        snoozed: false
      }
    ]
  }

  const bundle = buildExportBundle(session)
  assert.equal(bundle.secretAudit.ok, true, `Secret audit failed: ${bundle.secretAudit.issues.join(', ')}`)
  assert.ok(!bundle.files['events.jsonl'].includes('sk-or-v1-'), 'Secret leaked into events.jsonl')
  const sftRows = bundle.files['train-sft.jsonl'].trim().split('\n').map(JSON.parse)
  assert.equal(sftRows.length, 2)
  assert.equal(sftRows[0].annotated, false)
  assert.equal(sftRows[0].exampleWeight, 1)
  assert.equal(sftRows[1].annotated, true)
  assert.equal(sftRows[1].exampleWeight, 3)
  assert.equal(sftRows[1].messages[0].loss_weight, 0)
  assert.equal(sftRows[1].messages[1].loss_weight, 0)
  assert.equal(sftRows[1].messages[2].loss_weight, 1)
  assert.ok(sftRows[1].target.note.includes('uncommitted sets'))
  assert.ok(bundle.files['Replay.html'].includes('QUILL Replay'))
  console.log('Passed Test 4: Rich trace bundle export (events, interviews, weighted SFT JSONL, Replay.html & 0 secret leaks)')
}

// 5. Multi-provider LLM request/response adapters (Claude, Gemini, OpenAI, OpenRouter) + host permissions
{
  const manifest = JSON.parse(fs.readFileSync(path.join(THIS_DIR, 'manifest.json'), 'utf8'))
  for (const host of [
    'https://api.anthropic.com/*',
    'https://generativelanguage.googleapis.com/*',
    'https://api.openai.com/*',
    'https://openrouter.ai/*'
  ]) {
    assert.ok(manifest.host_permissions.includes(host), `Missing host permission: ${host}`)
  }

  const claudeReq = buildProviderRequest({
    provider: 'anthropic',
    apiKey: 'sk-ant-test',
    sysPrompt: 'sys',
    userText: 'usr'
  })
  assert.equal(claudeReq.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(claudeReq.headers['x-api-key'], 'sk-ant-test')
  assert.equal(claudeReq.headers['anthropic-dangerous-direct-browser-access'], 'true')
  assert.equal(
    extractProviderText('anthropic', { content: [{ type: 'text', text: '{"score":0.8}' }] }),
    '{"score":0.8}'
  )

  const geminiReq = buildProviderRequest({
    provider: 'gemini',
    apiKey: 'AIza-test',
    sysPrompt: 'sys',
    userText: 'usr'
  })
  assert.ok(geminiReq.url.includes('generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'))
  assert.equal(geminiReq.headers['x-goog-api-key'], 'AIza-test')
  assert.equal(
    extractProviderText('gemini', { candidates: [{ content: { parts: [{ text: '{"score":0.7}' }] } }] }),
    '{"score":0.7}'
  )

  const openaiReq = buildProviderRequest({ provider: 'openai', apiKey: 'sk-test', sysPrompt: 'sys', userText: 'usr' })
  assert.equal(openaiReq.url, 'https://api.openai.com/v1/chat/completions')
  assert.equal(openaiReq.headers.Authorization, 'Bearer sk-test')

  const orReq = buildProviderRequest({ provider: 'openrouter', apiKey: 'sk-or-test', sysPrompt: 'sys', userText: 'usr' })
  assert.equal(orReq.url, 'https://openrouter.ai/api/v1/chat/completions')
  assert.equal(Object.keys(PROVIDER_CONFIGS).length, 4)
  console.log('Passed Test 5: Multi-provider LLM adapters (Claude, Gemini, OpenAI, OpenRouter) & host permissions')
}

// 6. API key connection tester (mocked 200 & 401) + local storage footprint & screenshot stripping
{
  const okPing = await testProviderConnection(
    { provider: 'anthropic', apiKey: 'sk-ant-valid', model: 'claude-sonnet-4-5' },
    async () => ({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }) })
  )
  assert.equal(okPing.ok, true)
  assert.equal(okPing.provider, 'anthropic')

  const badPing = await testProviderConnection(
    { provider: 'gemini', apiKey: 'AIza-bad', model: 'gemini-2.5-flash' },
    async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'API key not valid' } }) })
  )
  assert.equal(badPing.ok, false)
  assert.ok(badPing.error.includes('Invalid API key'))

  const dummyShot = 'data:image/png;base64,' + 'A'.repeat(2048)
  const sess = {
    sessionId: 's1',
    events: [{ step: 1, pre: { screenshotDataUrl: dummyShot }, post: { screenshotDataUrl: dummyShot } }]
  }
  const before = estimateStorageStats([sess])
  assert.equal(before.screenshotCount, 2)
  assert.ok(before.screenshotBytes >= 4096)
  const removed = stripSessionScreenshots(sess)
  assert.equal(removed, 2)
  assert.equal(estimateStorageStats([sess]).screenshotCount, 0)
  console.log('Passed Test 6: API key ping validation, storage footprint estimation & screenshot stripping')
}

// 7. Task Corpus export, Distilled Playbook, outcome filtering, stripScreenshots & redacted PNG precedence
{
  const rawPng = 'data:image/png;base64,RAWDATA'
  const redactedPng = 'data:image/png;base64,REDACTEDDATA'
  const sA = {
    sessionId: 'run-1',
    taskTitle: 'Weekly Vendor Review',
    taskSlug: 'weekly-vendor-review',
    outcome: 'success',
    policyId: 'hypothesis_discrimination',
    createdAt: '2026-12-09T01:00:00.000Z',
    events: [
      {
        step: 1,
        stepId: 'step-001',
        time: '2026-12-09T01:00:10.000Z',
        action: { type: 'click', controlIndex: 1, controlLabel: 'POL-1 · Policy', inputValue: '' },
        pre: { title: 'Inbox', urlHost: 'app.local', visible: 'Check policy first', screenshotDataUrl: rawPng, redactedScreenshotDataUrl: redactedPng },
        post: { title: 'Policy', urlHost: 'app.local', visible: 'Max $500 limit', screenshotDataUrl: rawPng }
      }
    ],
    interviews: [
      {
        step: 1,
        selected: true,
        source: 'selective_observer',
        policyId: 'hypothesis_discrimination',
        subgoal: 'verify_authority_and_policy',
        question: 'Why check policy here?',
        rawAnswer: 'Verify the spend limit before releasing any rush purchase order.',
        decisionNote: 'Verify the spend limit before releasing any rush purchase order.'
      }
    ]
  }
  const sB = {
    sessionId: 'run-2',
    taskTitle: 'Weekly Vendor Review',
    taskSlug: 'weekly-vendor-review',
    outcome: 'edge_case',
    policyId: 'hypothesis_discrimination',
    createdAt: '2026-12-09T02:00:00.000Z',
    events: [
      {
        step: 1,
        stepId: 'step-001',
        time: '2026-12-09T02:00:10.000Z',
        action: { type: 'click', controlIndex: 2, controlLabel: 'Hold & clarify', inputValue: '' },
        pre: { title: 'Quote', urlHost: 'app.local', visible: 'Missing scope doc', screenshotDataUrl: rawPng },
        post: { title: 'Held', urlHost: 'app.local', visible: 'On hold' }
      }
    ],
    interviews: [
      {
        step: 1,
        selected: true,
        source: 'user_initiated',
        policyId: 'manual_note',
        subgoal: 'formulate_and_commit',
        question: 'Why hold?',
        rawAnswer: 'Hold whenever replacement scope is unresolved in the engineering email.',
        decisionNote: 'Hold whenever replacement scope is unresolved in the engineering email.'
      }
    ]
  }

  // Burned-in redacted PNG must replace raw PNG in both screenshots & Replay.html
  const singleBundle = buildExportBundle(sA)
  assert.equal(singleBundle.screenshots[0].dataUrl, redactedPng)
  assert.ok(singleBundle.files['Replay.html'].includes(redactedPng))
  assert.ok(singleBundle.files['Replay.html'].includes('const esc='), 'Replay.html must escape dynamic fields')

  // Verify Thinking Machines (Tinker) ChatML chunks + strict OpenAI SFT export formats
  const tinkerRow = JSON.parse(singleBundle.files['tinker-sft.jsonl'].trim())
  assert.equal(tinkerRow.chunks.length, 3)
  assert.equal(tinkerRow.chunks[0].loss_weight, 0)
  assert.equal(tinkerRow.chunks[1].loss_weight, 0)
  assert.equal(tinkerRow.chunks[2].loss_weight, 3)
  assert.ok(tinkerRow.chunks[0].text.startsWith('<|im_start|>system\n'))

  const openaiRow = JSON.parse(singleBundle.files['openai-sft.jsonl'].trim())
  assert.deepEqual(Object.keys(openaiRow), ['messages'])
  assert.equal(openaiRow.messages.length, 3)
  assert.deepEqual(Object.keys(openaiRow.messages[0]), ['role', 'content'])

  // Stripped screenshot export emits 0 screenshots
  const strippedBundle = buildExportBundle(sA, { stripScreenshots: true })
  assert.equal(strippedBundle.screenshots.length, 0)
  assert.equal(strippedBundle.manifest.screenshotsStripped, true)

  // Corpus export + Playbook + outcome filter + Tinker starter script
  const fullCorpus = buildTaskCorpusBundle([sA, sB], { outcomeFilter: 'all', stripScreenshots: true })
  assert.equal(fullCorpus.secretAudit.ok, true)
  assert.equal(fullCorpus.corpusManifest.traceCount, 2)
  assert.equal(fullCorpus.corpusManifest.totalQuestionsAnswered, 2)
  assert.equal(fullCorpus.rootFiles['corpus-tinker-sft.jsonl'].trim().split('\n').length, 2)
  assert.equal(fullCorpus.rootFiles['corpus-openai-sft.jsonl'].trim().split('\n').length, 2)
  assert.ok(fullCorpus.rootFiles['train_tinker.py'].includes('tinker.ServiceClient()'))
  const playbook = buildTaskPlaybookMarkdown([sA, sB])
  assert.ok(playbook.includes('Policy & Authority Checks'))
  assert.ok(playbook.includes('Final Decision & Commitment Rules'))
  assert.ok(playbook.includes('Ready-to-Paste Agent System Prompt'))

  const successOnly = buildTaskCorpusBundle([sA, sB], { outcomeFilter: 'success' })
  assert.equal(successOnly.corpusManifest.traceCount, 1)
  assert.equal(successOnly.sessionBundles[0].sessionId, 'run-1')
  console.log('Passed Test 7: Task Corpus export, Distilled Playbook, outcome filters, stripScreenshots & burned-in redactions')
}

console.log('\nALL QUILL CHROME EXTENSION OFFLINE VERIFICATION CHECKS PASSED ($0.00)')
