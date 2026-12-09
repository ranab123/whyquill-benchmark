#!/usr/bin/env node
/**
 * Builds the 72-trace Dense-CoT Tinker dataset (`Study1/stage2-tinker-72-dense-cot/`)
 * at $0.00 offline from the verified 72-trace Stage 2 Observer exports.
 *
 * Design (100% cross-arm fair, zero new API calls, zero leaks):
 * - Arm A: 100% unchanged (actions only, exact match to already-trained 72-trace Arm A).
 * - Arm B & Arm C on the 216 interviewed steps: 100% unchanged (exact audited B vs. C notes).
 * - Arm B & Arm C on the 807 routine navigation/form steps: filled with an IDENTICAL,
 *   short (6–8 word), strictly pre-action public navigation cue derived solely from
 *   control type/label so 100% of training steps begin with `{"note":"...` and free-decode
 *   natively emits live Chain-of-Thought at test time without token-1 sparsity suppression.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportTinkerDataset } from './loader.mjs'
import { auditTextForLeaks, RECORD_ID_REGEX, KNOWN_SPEAKER_NAMES } from '../Observer/schema.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..')

const AREA_PREFIXES = ['Requests (', 'Inbox (', 'Orders (', 'Suppliers (', 'Inventory (', 'Approvals (', 'Documents (', 'Directory (']

function readJsonl(p) {
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
}

function writeJsonl(p, rows) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
}

function buildDeterministicRoutineNote(row) {
  const userObj = JSON.parse(row.messages[1].content)
  const target = row.target
  const ctrl = (userObj.controls || []).find(c => c.control === target.control)
  const label = String(ctrl?.label || '').trim()
  const type = String(ctrl?.type || '').trim()

  let note
  if (AREA_PREFIXES.some(p => label.startsWith(p))) {
    note = 'Open area list to inspect relevant records.'
  } else if (label === '← Back') {
    note = 'Return to prior screen to continue review.'
  } else if (type === 'search') {
    note = 'Enter search query to locate governing record.'
  } else if (label === 'Search') {
    note = 'Run search to inspect matching records.'
  } else if (label === 'Resolve request' || label === 'View plan') {
    note = 'Open disposition form after reviewing governing records.'
  } else if (label === 'Save plan') {
    note = 'Save verified disposition plan before final submission.'
  } else if (label === 'Finish and grade') {
    note = 'Submit saved disposition to complete request.'
  } else if (['select', 'number', 'checkbox', 'text'].includes(type)) {
    note = 'Record verified disposition field from governing evidence.'
  } else {
    note = 'Inspect linked record to verify governing facts.'
  }

  // Strict hygiene check on generated routine cue
  RECORD_ID_REGEX.lastIndex = 0
  assert.equal(RECORD_ID_REGEX.test(note), false, `Routine note leaked record ID: ${note}`)
  for (const name of KNOWN_SPEAKER_NAMES) {
    assert.equal(note.includes(name), false, `Routine note leaked name ${name}: ${note}`)
  }
  assert.deepEqual(auditTextForLeaks(note), [], `Routine note leaked forbidden pattern: ${note}`)
  return note
}

function main() {
  const stage1Manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'Study1/stage1-demos/stage1-72-final-manifest.json'), 'utf8')
  )
  const obsRoot = path.join(REPO_ROOT, 'Study1/stage2-observer')
  const denseExportRoot = path.join(REPO_ROOT, 'Study1/stage2-dense-cot-exports')
  const tinkerOutDir = path.join(REPO_ROOT, 'Study1/stage2-tinker-72-dense-cot')

  const exportDirs = []
  let totalRows = 0
  let keptInterviewed = 0
  let filledRoutine = 0

  for (const rec of stage1Manifest.records) {
    const srcExportDir = path.join(obsRoot, rec.caseId, 'exports')
    const dstExportDir = path.join(denseExportRoot, rec.caseId)
    fs.mkdirSync(dstExportDir, { recursive: true })

    const rowsA = readJsonl(path.join(srcExportDir, 'armA.jsonl'))
    const rowsB = readJsonl(path.join(srcExportDir, 'armB.jsonl'))
    const rowsC = readJsonl(path.join(srcExportDir, 'armC.jsonl'))
    assert.equal(rowsA.length, rowsB.length)
    assert.equal(rowsA.length, rowsC.length)

    const outB = []
    const outC = []
    for (let i = 0; i < rowsA.length; i++) {
      totalRows++
      const b = rowsB[i]
      const c = rowsC[i]
      assert.equal(b.annotated, c.annotated)

      if (b.annotated) {
        keptInterviewed++
        assert.ok(typeof b.target.note === 'string' && b.target.note.length > 0)
        assert.ok(typeof c.target.note === 'string' && c.target.note.length > 0)
        outB.push(b)
        outC.push(c)
      } else {
        filledRoutine++
        const routineNote = buildDeterministicRoutineNote(b)
        const patchRow = row => {
          const nextTarget = { note: routineNote, control: row.target.control, value: row.target.value }
          const nextMsgs = row.messages.map((m, idx) =>
            idx === 2 ? { ...m, content: JSON.stringify(nextTarget) } : m
          )
          return { ...row, target: nextTarget, messages: nextMsgs }
        }
        const pb = patchRow(b)
        const pc = patchRow(c)
        assert.equal(pb.target.note, pc.target.note, 'Routine note must be identical across B and C')
        outB.push(pb)
        outC.push(pc)
      }
    }

    writeJsonl(path.join(dstExportDir, 'armA.jsonl'), rowsA)
    writeJsonl(path.join(dstExportDir, 'armB.jsonl'), outB)
    writeJsonl(path.join(dstExportDir, 'armC.jsonl'), outC)
    exportDirs.push(dstExportDir)
  }

  const bundle = exportTinkerDataset({
    exportDirs,
    outDir: tinkerOutDir,
    selectedStepWeight: 1,
    loraOverrides: {
      lossNormalization: 'per_token',
      learningRate: 0.0002,
      epochs: 2,
      denseCotRoutineNotes: true
    }
  })

  console.log(
    JSON.stringify(
      {
        ok: bundle.ok,
        totalTraces: exportDirs.length,
        totalRowsPerArm: totalRows,
        keptInterviewedSteps: keptInterviewed,
        filledRoutineSteps: filledRoutine,
        noteCoverageArmBC: '100.0%',
        tinkerOutDir,
        manifest: bundle.manifest
      },
      null,
      2
    )
  )
}

main()
