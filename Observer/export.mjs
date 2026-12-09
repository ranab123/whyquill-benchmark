import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getObserverPrefix, loadSessionForObserver } from '../Alder/replay.mjs'
import { createMockBackend, createOpenRouterBackend } from './llm.mjs'
import { classifyOpportunity } from './observer.mjs'
import {
  DEFAULT_BUDGET,
  KNOWN_SPEAKER_NAMES,
  OBSERVER_SCHEMA_VERSION,
  POLICY_ID_STUDY1,
  PROMPT_VERSIONS,
  RECORD_ID_REGEX,
  SPEAKER_META_REGEX,
  STUDENT_DEPLOYMENT_INSTRUCTION,
  auditTextForLeaks,
  buildBoundedPublicContext,
  countWords,
  resolveDemonstratedAction,
  truncateWords
} from './schema.mjs'

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return []
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse)
}

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const body = rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')
  fs.writeFileSync(filePath, body)
}

/**
 * Deterministic sanitizer enforcing Research-plan.md Section 05 formatting rules:
 * - <= maxNoteWords (default 40)
 * - No case-specific record IDs (RQ-214, PO-482, ACK-82, ...)
 * - No person names or speaker/interview meta-references
 * - Preserves uncertainty/refusals rather than inventing rules
 */
export function sanitizeDecisionNote(formattedNote, rawAnswer, maxWords = DEFAULT_BUDGET.maxNoteWords) {
  const edits = []
  let text = String(formattedNote || '').replace(/\s+/g, ' ').trim()

  if (!text) {
    text = 'Uncertain: available pre-action evidence does not determine the governing rule.'
    edits.push('filled_empty_with_uncertainty')
  }

  if (/\bi cannot tell\b/i.test(String(rawAnswer || '')) && !/\b(?:uncertain|cannot tell|undetermined|insufficient)\b/i.test(text)) {
    text = 'Uncertain: available pre-action evidence does not determine the governing rule.'
    edits.push('preserved_refusal')
  }

  if (RECORD_ID_REGEX.test(text)) {
    RECORD_ID_REGEX.lastIndex = 0
    text = text.replace(RECORD_ID_REGEX, 'the governing record')
    // Collapse awkward adjacent replacements like "AP-71/AP-71A" -> "the governing record/the governing record"
    text = text.replace(/\bthe governing record(?:\s*(?:\/|&|,|\band\b|\bor\b)\s*the governing record)+\b/gi, 'the governing record')
    edits.push('stripped_record_ids')
  }
  RECORD_ID_REGEX.lastIndex = 0

  for (const name of KNOWN_SPEAKER_NAMES) {
    if (text.includes(name)) {
      text = text.replaceAll(name, 'staff')
      edits.push(`stripped_name:${name}`)
    }
  }

  if (SPEAKER_META_REGEX.test(text)) {
    SPEAKER_META_REGEX.lastIndex = 0
    text = text.replace(SPEAKER_META_REGEX, '').replace(/\s+/g, ' ').trim()
    edits.push('stripped_speaker_meta')
  }
  SPEAKER_META_REGEX.lastIndex = 0

  text = text.replace(/\.{2,}/g, '.').replace(/\s+/g, ' ').trim()

  if (countWords(text) > maxWords) {
    // Prefer truncating at the last complete sentence boundary within maxWords so notes never trail off mid-sentence.
    const words = text.split(/\s+/).slice(0, maxWords)
    const slice = words.join(' ')
    const lastEnd = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('!'), slice.lastIndexOf('?'))
    const sentenceCandidate = lastEnd !== -1 ? slice.slice(0, lastEnd + 1).trim() : ''
    if (sentenceCandidate && countWords(sentenceCandidate) >= 10) {
      text = sentenceCandidate
      edits.push(`truncated_sentence_to_${maxWords}_words`)
    } else {
      text = truncateWords(text, maxWords)
      edits.push(`truncated_to_${maxWords}_words`)
    }
  }

  return {
    note: text,
    wordCount: countWords(text),
    sanitizerEdits: edits
  }
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsToken(haystackLower, tokenLower) {
  if (!tokenLower) return false
  if (tokenLower.startsWith('$')) {
    return new RegExp(`${escapeRegex(tokenLower)}(?!\\d)`, 'i').test(haystackLower)
  }
  return new RegExp(`(?<![a-z0-9])${escapeRegex(tokenLower)}(?![a-z0-9])`, 'i').test(haystackLower)
}

/**
 * Detects post-action factual leaks in a pre-action training note:
 * Flags concrete quantities, dollar amounts, dates, clock times, or 3+ word quoted snippets
 * that appear in step t's immediatePost screen/record but did NOT appear anywhere in step t's
 * strictly pre-action bounded context (`boundedPreContext`).
 */
export function detectPostActionLeaks(note, boundedPreContext, immediatePost) {
  const noteText = String(note || '').trim()
  const postText = String(immediatePost?.article || immediatePost?.visible || '').trim()
  const preContent = String(boundedPreContext?.currentScreen?.content || '').trim()
  if (!noteText || !postText || postText === preContent) return []

  const preCorpus = JSON.stringify(boundedPreContext || {}).toLowerCase()
  const noteLower = noteText.toLowerCase()
  const postLower = postText.toLowerCase()
  const leaks = []
  const seen = new Set()

  const patterns = [
    /\$[\d,]+(?:\.\d+)?/g,
    /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi,
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/gi,
    /(?<![A-Z0-9-])\b\d{2,6}(?:,\d{3})*\b(?![A-Z0-9-])/gi
  ]

  for (const rx of patterns) {
    for (const m of postText.matchAll(rx)) {
      const token = m[0].trim()
      const key = token.toLowerCase()
      if (!token || seen.has(key)) continue
      // Ignore year literals (e.g. 2027) or tokens already visible before step t.
      if (/^20\d{2}$/.test(token)) continue
      if (containsToken(preCorpus, key)) continue
      if (containsToken(noteLower, key)) {
        seen.add(key)
        leaks.push(token)
      }
    }
  }

  // Catch verbatim quoted phrases (3+ words) copied from post-open text that were not visible pre-action.
  const quoteRx = /[“"]([^”"]{8,})[”"]/g
  for (const m of noteText.matchAll(quoteRx)) {
    const phrase = m[1].trim()
    const words = phrase.split(/\s+/).filter(Boolean)
    if (words.length < 3) continue
    const key = phrase.toLowerCase()
    if (!seen.has(key) && postLower.includes(key) && !preCorpus.includes(key)) {
      seen.add(key)
      leaks.push(`"${phrase}"`)
    }
  }

  return leaks
}

export function validateDecisionNote(note, maxWords = DEFAULT_BUDGET.maxNoteWords, extraForbidden = []) {
  const issues = []
  const text = String(note || '').trim()
  if (!text) issues.push('Empty decision note')
  if (countWords(text) > maxWords) issues.push(`Decision note exceeds ${maxWords} words (${countWords(text)})`)

  RECORD_ID_REGEX.lastIndex = 0
  if (RECORD_ID_REGEX.test(text)) issues.push('Decision note contains case-specific record ID')
  RECORD_ID_REGEX.lastIndex = 0

  for (const name of KNOWN_SPEAKER_NAMES) {
    if (text.includes(name)) issues.push(`Decision note contains speaker name "${name}"`)
  }

  SPEAKER_META_REGEX.lastIndex = 0
  if (SPEAKER_META_REGEX.test(text)) issues.push('Decision note contains speaker/interview meta-reference')
  SPEAKER_META_REGEX.lastIndex = 0

  issues.push(...auditTextForLeaks(text, extraForbidden))
  return issues
}

/**
 * Builds the identical pre-action student input JSON for step `step` (1-indexed).
 * Uses ONLY `getObserverPrefix(events, step, { revealAction: false })` so:
 * - Zero future steps (> step)
 * - Zero post-action results of step `step`
 * - Zero prior training-only notes in history
 * - Zero private briefings, private thoughts, or evaluator fields
 */
export function buildMatchedStudentInput(events, step, { maxPriorSteps = 12 } = {}) {
  const prefixPre = getObserverPrefix(events, step, { revealAction: false })
  const bounded = buildBoundedPublicContext(prefixPre, {
    includeRevealedAction: false,
    maxPriorSteps
  })
  return {
    prefixPre,
    studentInput: {
      visitedRecords: bounded.visitedRecords,
      openedRecords: bounded.openedRecords,
      recentSteps: bounded.recentSteps,
      currentScreen: bounded.currentScreen,
      controls: bounded.controls
    },
    boundedPreContext: bounded
  }
}

function makeExampleId(sessionId, stepId, arm) {
  return crypto
    .createHash('sha256')
    .update(`${sessionId}::${stepId}::${arm}`)
    .digest('hex')
    .slice(0, 16)
}

function buildTrainingExample({
  sessionId,
  policyId,
  arm,
  step,
  stepId,
  studentInput,
  resolvedAction,
  note = null,
  noteMode = 'optional',
  annotated = false,
  questionHash = null,
  exampleWeight = 1
}) {
  const targetObj = {}
  if (annotated && note !== null) {
    targetObj.note = note
  } else if (noteMode === 'always') {
    targetObj.note = ''
  }
  targetObj.control = resolvedAction.control
  targetObj.value = resolvedAction.value

  return {
    schemaVersion: OBSERVER_SCHEMA_VERSION,
    exampleId: makeExampleId(sessionId, stepId, arm),
    sessionId,
    policyId,
    step,
    stepId,
    annotated,
    questionHash: annotated ? questionHash : null,
    exampleWeight,
    promptVersion: PROMPT_VERSIONS.studentDeploy,
    messages: [
      { role: 'system', content: STUDENT_DEPLOYMENT_INSTRUCTION, loss_weight: 0 },
      { role: 'user', content: JSON.stringify(studentInput), loss_weight: 0 },
      { role: 'assistant', content: JSON.stringify(targetObj), loss_weight: 1 }
    ],
    target: targetObj
  }
}

/**
 * Exports matched training datasets for Arm A (actions only), Arm B (reconstructed notes + actions),
 * and Arm C (elicited expert notes + actions) from a recorded session and its observer branches.
 *
 * Writes:
 * - `<exportDir>/armA.jsonl`
 * - `<exportDir>/armB.jsonl`
 * - `<exportDir>/armC.jsonl`
 * - `<exportDir>/audit.jsonl` (raw answers, formatted notes, sanitizer diffs, provenance — separate from training files)
 * - `<exportDir>/export-manifest.json`
 */
export async function exportMatchedArms({
  sessionDir,
  branchDir = sessionDir,
  exportDir,
  policyId = POLICY_ID_STUDY1,
  backend = null,
  noteMode = 'optional', // 'optional' (supervise note only at annotated steps) | 'always' (include empty note at unannotated steps)
  consequentialWeight = 1, // e.g., 1 (uniform) or 3 (3x on consequential steps, identical across A/B/C)
  maxNoteWords = DEFAULT_BUDGET.maxNoteWords,
  extraForbidden = []
} = {}) {
  if (!sessionDir) throw Error('sessionDir is required')
  if (!exportDir) throw Error('exportDir is required')

  const activeBackend = backend || createMockBackend()
  const session = loadSessionForObserver(sessionDir)

  const interviewsRoot = path.join(branchDir, 'interviews')
  const selectorRecords = readJsonl(path.join(interviewsRoot, `${policyId}.jsonl`))
  const armBRecords = readJsonl(path.join(interviewsRoot, `${policyId}__armB.jsonl`))
  const armCRecords = readJsonl(path.join(interviewsRoot, `${policyId}__armC.jsonl`))

  if (!selectorRecords.length) {
    throw Error(`No selector branch found at ${path.join(interviewsRoot, `${policyId}.jsonl`)}`)
  }

  // Verify Arm B and Arm C answered the EXACT same selected steps and questions before exporting.
  const selectedSteps = selectorRecords.filter(r => r.selected)
  const armBByStep = new Map(armBRecords.map(r => [r.step, r]))
  const armCByStep = new Map(armCRecords.map(r => [r.step, r]))

  for (const sel of selectedSteps) {
    const b = armBByStep.get(sel.step)
    const c = armCByStep.get(sel.step)
    if (!b || !c) {
      throw Error(`Unmatched interview branches at step ${sel.step}: armB=${Boolean(b)}, armC=${Boolean(c)}`)
    }
    if (b.questionHash !== sel.questionHash || c.questionHash !== sel.questionHash) {
      throw Error(`Question mismatch at step ${sel.step}: selector=${sel.questionHash}, B=${b.questionHash}, C=${c.questionHash}`)
    }
  }
  if (armBByStep.size !== selectedSteps.length || armCByStep.size !== selectedSteps.length) {
    throw Error(
      `Answer count mismatch: selected=${selectedSteps.length}, armB=${armBByStep.size}, armC=${armCByStep.size}`
    )
  }

  const armARows = []
  const armBRows = []
  const armCRows = []
  const auditRows = []
  let formatterCostUSD = 0

  for (let step = 1; step <= session.stepCount; step++) {
    const { studentInput, boundedPreContext } = buildMatchedStudentInput(session.events, step)
    const prefixRevealed = getObserverPrefix(session.events, step, { revealAction: true })
    const resolvedAction = resolveDemonstratedAction(prefixRevealed)
    const opportunity = classifyOpportunity(prefixRevealed)
    const exampleWeight = opportunity.eligible ? consequentialWeight : 1

    const stepId = prefixRevealed.stepId
    const bAns = armBByStep.get(step) || null
    const cAns = armCByStep.get(step) || null
    const annotated = Boolean(bAns && cAns)

    let noteB = null
    let noteC = null
    let questionHash = null

    if (annotated) {
      questionHash = bAns.questionHash

      // Format Arm B and Arm C using the IDENTICAL formatter prompt and strictly PRE-ACTION context,
      // with one automatic strict rewrite retry if any post-action-only fact leaks into the draft note.
      async function formatStrictPreAction(ans) {
        let fmt = await activeBackend.formatDecisionNote({
          publicPreContext: boundedPreContext,
          question: ans.question,
          rawAnswer: ans.rawAnswer
        })
        formatterCostUSD += Number(fmt.meta?.usage?.costUSD || 0)
        let clean = sanitizeDecisionNote(fmt.note, ans.rawAnswer, maxNoteWords)
        let postLeaks = detectPostActionLeaks(clean.note, boundedPreContext, prefixRevealed.immediatePost)
        let retriedForPostLeak = false

        if (postLeaks.length > 0) {
          retriedForPostLeak = true
          fmt = await activeBackend.formatDecisionNote({
            publicPreContext: boundedPreContext,
            question: ans.question,
            rawAnswer: ans.rawAnswer,
            forbiddenPostOnlyTokens: postLeaks
          })
          formatterCostUSD += Number(fmt.meta?.usage?.costUSD || 0)
          clean = sanitizeDecisionNote(fmt.note, ans.rawAnswer, maxNoteWords)
          postLeaks = detectPostActionLeaks(clean.note, boundedPreContext, prefixRevealed.immediatePost)
        }

        const issues = [
          ...validateDecisionNote(clean.note, maxNoteWords, extraForbidden),
          ...postLeaks.map(tok => `Post-action leak: note mentions post-only detail ${tok} not visible before action`)
        ]
        return { fmt, clean, postLeaks, retriedForPostLeak, issues }
      }

      const resB = await formatStrictPreAction(bAns)
      const resC = await formatStrictPreAction(cAns)

      noteB = resB.clean.note
      noteC = resC.clean.note

      auditRows.push({
        schemaVersion: OBSERVER_SCHEMA_VERSION,
        sessionId: session.sessionId,
        policyId,
        step,
        stepId,
        questionHash,
        question: bAns.question,
        action: resolvedAction,
        formatterModel: activeBackend.model,
        formatterPromptVersion: PROMPT_VERSIONS.formatter,
        armB: {
          exampleId: makeExampleId(session.sessionId, stepId, 'B'),
          rawAnswer: bAns.rawAnswer,
          rawWordCount: bAns.wordCount,
          refusal: bAns.refusal,
          formattedBeforeSanitizer: resB.fmt.note,
          normalizedNote: resB.clean.note,
          noteWordCount: resB.clean.wordCount,
          sanitizerEdits: resB.clean.sanitizerEdits,
          retriedForPostLeak: resB.retriedForPostLeak,
          postActionLeaks: resB.postLeaks,
          validationIssues: resB.issues,
          sourceModel: bAns.model,
          sourcePromptVersion: bAns.promptVersion
        },
        armC: {
          exampleId: makeExampleId(session.sessionId, stepId, 'C'),
          rawAnswer: cAns.rawAnswer,
          rawWordCount: cAns.wordCount,
          refusal: cAns.refusal,
          formattedBeforeSanitizer: resC.fmt.note,
          normalizedNote: resC.clean.note,
          noteWordCount: resC.clean.wordCount,
          sanitizerEdits: resC.clean.sanitizerEdits,
          retriedForPostLeak: resC.retriedForPostLeak,
          postActionLeaks: resC.postLeaks,
          validationIssues: resC.issues,
          sourceModel: cAns.model,
          sourcePromptVersion: cAns.promptVersion,
          profileId: cAns.profileId || null,
          profileVersion: cAns.profileVersion || null
        }
      })
    }

    // Arm A: actions only (never annotated with a note).
    armARows.push(
      buildTrainingExample({
        sessionId: session.sessionId,
        policyId,
        arm: 'A',
        step,
        stepId,
        studentInput,
        resolvedAction,
        note: null,
        noteMode: 'optional',
        annotated: false,
        questionHash: null,
        exampleWeight
      })
    )

    // Arm B: reconstructed note (at selected steps) + identical action.
    armBRows.push(
      buildTrainingExample({
        sessionId: session.sessionId,
        policyId,
        arm: 'B',
        step,
        stepId,
        studentInput,
        resolvedAction,
        note: noteB,
        noteMode,
        annotated,
        questionHash,
        exampleWeight
      })
    )

    // Arm C: elicited expert note (at identical selected steps) + identical action.
    armCRows.push(
      buildTrainingExample({
        sessionId: session.sessionId,
        policyId,
        arm: 'C',
        step,
        stepId,
        studentInput,
        resolvedAction,
        note: noteC,
        noteMode,
        annotated,
        questionHash,
        exampleWeight
      })
    )
  }

  fs.mkdirSync(exportDir, { recursive: true })
  const paths = {
    armA: path.join(exportDir, 'armA.jsonl'),
    armB: path.join(exportDir, 'armB.jsonl'),
    armC: path.join(exportDir, 'armC.jsonl'),
    audit: path.join(exportDir, 'audit.jsonl'),
    manifest: path.join(exportDir, 'export-manifest.json')
  }

  writeJsonl(paths.armA, armARows)
  writeJsonl(paths.armB, armBRows)
  writeJsonl(paths.armC, armCRows)
  writeJsonl(paths.audit, auditRows)

  const manifest = {
    schemaVersion: OBSERVER_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    sessionId: session.sessionId,
    policyId,
    formatterModel: activeBackend.model,
    promptVersions: {
      studentDeploy: PROMPT_VERSIONS.studentDeploy,
      formatter: PROMPT_VERSIONS.formatter
    },
    noteMode,
    consequentialWeight,
    maxNoteWords,
    counts: {
      totalExamplesPerArm: armARows.length,
      annotatedSteps: auditRows.length
    },
    formatterCostUSD: Number(formatterCostUSD.toFixed(5)),
    files: {
      training: ['armA.jsonl', 'armB.jsonl', 'armC.jsonl'],
      auditOnly: ['audit.jsonl', 'export-manifest.json']
    }
  }
  fs.writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2))

  const audit = auditExportBundle(exportDir, { maxNoteWords, extraForbidden })
  return { manifest, paths, audit }
}

/**
 * Mechanically verifies matched pairing, loss-masking structure, note bounds,
 * and zero leakage across `armA.jsonl`, `armB.jsonl`, and `armC.jsonl`.
 */
export function auditExportBundle(
  exportDir,
  { maxNoteWords = DEFAULT_BUDGET.maxNoteWords, extraForbidden = [] } = {}
) {
  const issues = []
  const required = ['armA.jsonl', 'armB.jsonl', 'armC.jsonl', 'audit.jsonl', 'export-manifest.json']
  for (const name of required) {
    if (!fs.existsSync(path.join(exportDir, name))) {
      issues.push(`Missing export artifact: ${name}`)
    }
  }
  if (issues.length) return { ok: false, issues }

  for (const armFile of ['armA.jsonl', 'armB.jsonl', 'armC.jsonl']) {
    const raw = fs.readFileSync(path.join(exportDir, armFile), 'utf8')
    for (const leak of auditTextForLeaks(raw, extraForbidden)) {
      issues.push(`${armFile}: ${leak}`)
    }
  }

  const rowsA = readJsonl(path.join(exportDir, 'armA.jsonl'))
  const rowsB = readJsonl(path.join(exportDir, 'armB.jsonl'))
  const rowsC = readJsonl(path.join(exportDir, 'armC.jsonl'))

  if (rowsA.length !== rowsB.length || rowsA.length !== rowsC.length) {
    issues.push(`Row count mismatch: A=${rowsA.length}, B=${rowsB.length}, C=${rowsC.length}`)
    return { ok: false, issues }
  }

  const auditRows = readJsonl(path.join(exportDir, 'audit.jsonl'))
  const auditByStep = new Map(auditRows.map(r => [r.step, r]))

  for (let i = 0; i < rowsA.length; i++) {
    const a = rowsA[i]
    const b = rowsB[i]
    const c = rowsC[i]

    if (a.step !== b.step || a.step !== c.step || a.stepId !== b.stepId || a.stepId !== c.stepId) {
      issues.push(`Step alignment mismatch at index ${i}`)
    }
    if (a.exampleWeight !== b.exampleWeight || a.exampleWeight !== c.exampleWeight) {
      issues.push(`Weight mismatch at step ${a.step}`)
    }

    // Input prompts (system + user) must be byte-for-byte identical across A, B, and C.
    const sysA = a.messages?.[0]?.content
    const sysB = b.messages?.[0]?.content
    const sysC = c.messages?.[0]?.content
    const usrA = a.messages?.[1]?.content
    const usrB = b.messages?.[1]?.content
    const usrC = c.messages?.[1]?.content

    if (sysA !== sysB || sysA !== sysC) issues.push(`System prompt differs across arms at step ${a.step}`)
    if (usrA !== usrB || usrA !== usrC) issues.push(`Pre-action user input differs across arms at step ${a.step}`)

    for (const [label, row] of [['A', a], ['B', b], ['C', c]]) {
      if (row.messages?.[0]?.loss_weight !== 0 || row.messages?.[1]?.loss_weight !== 0) {
        issues.push(`Arm ${label} step ${a.step}: input tokens not masked (loss_weight !== 0)`)
      }
      if (row.messages?.[2]?.loss_weight !== 1) {
        issues.push(`Arm ${label} step ${a.step}: assistant target loss_weight !== 1`)
      }
    }

    const tgtA = JSON.parse(a.messages[2].content)
    const tgtB = JSON.parse(b.messages[2].content)
    const tgtC = JSON.parse(c.messages[2].content)

    if (tgtA.control !== tgtB.control || tgtA.control !== tgtC.control || tgtA.value !== tgtB.value || tgtA.value !== tgtC.value) {
      issues.push(`Action target mismatch at step ${a.step}`)
    }
    if (a.annotated || Object.hasOwn(tgtA, 'note')) {
      issues.push(`Arm A step ${a.step} should never include a decision note`)
    }
    if (b.annotated !== c.annotated || b.questionHash !== c.questionHash) {
      issues.push(`Annotated step/question mismatch between B and C at step ${a.step}`)
    }

    if (b.annotated) {
      const auditRow = auditByStep.get(a.step)
      for (const [label, note, auditArm] of [
        ['B', tgtB.note, auditRow?.armB],
        ['C', tgtC.note, auditRow?.armC]
      ]) {
        for (const nIssue of validateDecisionNote(note, maxNoteWords, extraForbidden)) {
          issues.push(`Arm ${label} step ${a.step}: ${nIssue}`)
        }
        for (const leakTok of auditArm?.postActionLeaks || []) {
          issues.push(`Arm ${label} step ${a.step}: Post-action leak (${leakTok})`)
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    exampleCount: rowsA.length,
    annotatedCount: rowsB.filter(r => r.annotated).length
  }
}

// Optional CLI entrypoint: defaults to offline mock formatter ($0.00); requires `--live` for OpenRouter.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (flag, fallback = null) => {
    const idx = process.argv.indexOf(flag)
    return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
      ? process.argv[idx + 1]
      : fallback
  }
  const sessionDir = arg('--session')
  const exportDir = arg('--out')
  if (!sessionDir || !exportDir) {
    console.error('Usage: node export.mjs --session <sessionDir> --out <exportDir> [--branch-dir <dir>] [--policy study1_hypothesis] [--live]')
    process.exit(1)
  }
  const branchDir = arg('--branch-dir', sessionDir)
  const policyId = arg('--policy', POLICY_ID_STUDY1)
  const live = process.argv.includes('--live')
  const model = arg('--model', process.env.ALDER_OBSERVER_MODEL || 'openai/gpt-5.4')
  const backend = live ? createOpenRouterBackend({ model, live: true }) : createMockBackend()

  const res = await exportMatchedArms({ sessionDir, branchDir, exportDir, policyId, backend })
  console.log(JSON.stringify(res, null, 2))
  if (!res.audit.ok) process.exit(1)
}
