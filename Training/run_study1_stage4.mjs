#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateCaseBankInSim } from './browser_sim.mjs'
import { evaluateStudy1 } from './evaluate.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..')

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
    ? process.argv[idx + 1]
    : fallback
}

async function main() {
  const stage3ManifestPath = path.resolve(
    REPO_ROOT,
    argValue('--stage3-manifest', 'Study1/stage3-adapters/stage3-manifest.json')
  )
  const caseFile = path.resolve(REPO_ROOT, argValue('--case-file', 'splits/dev-public.jsonl'))
  const outDir = path.resolve(REPO_ROOT, argValue('--out', 'Study1/stage4-dev-eval'))
  const armConcurrency = Number(argValue('--arm-concurrency', '3'))
  const workerConcurrency = Number(argValue('--worker-concurrency', '4'))
  const maxSteps = Number(argValue('--max-steps', '25'))
  const disablePrefill = process.argv.includes('--no-prefill')
  const seedsFilter = argValue('--seeds', null)
    ? argValue('--seeds').split(',').map(s => Number(s.trim()))
    : null

  const stage3 = JSON.parse(fs.readFileSync(stage3ManifestPath, 'utf8'))
  const runs = (stage3.runs || []).filter(
    r => r.ok && r.checkpointPath && (!seedsFilter || seedsFilter.includes(Number(r.seed)))
  )
  if (!runs.length) throw Error(`No completed runs found in ${stage3ManifestPath}`)

  fs.mkdirSync(outDir, { recursive: true })
  console.log(
    `[stage4] Evaluating ${runs.length} checkpoints on ${path.basename(caseFile)} ` +
      `(armConcurrency=${armConcurrency}, workersPerArm=${workerConcurrency}, maxSteps=${maxSteps}, prefillBC=${!disablePrefill})`
  )

  const summaries = new Array(runs.length)
  let nextIdx = 0

  async function evalWorker() {
    while (true) {
      const i = nextIdx++
      if (i >= runs.length) break
      const run = runs[i]
      const runDir = path.join(outDir, `arm${run.arm}_seed${run.seed}`)
      const summaryPath = path.join(runDir, 'sim-eval-summary.json')
      const prefillNote = !disablePrefill && ['B', 'C'].includes(run.arm)

      if (fs.existsSync(summaryPath)) {
        const existing = JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
        summaries[i] = { ...run, prefillNote, summary: existing }
        console.log(
          `[stage4] REUSE Arm ${run.arm} seed ${run.seed}: ${existing.passedCount}/${existing.totalCases} (${(existing.passRate * 100).toFixed(1)}%)`
        )
        continue
      }

      console.log(`[stage4] START Arm ${run.arm} seed ${run.seed} (prefillNote=${prefillNote})`)
      const summary = await evaluateCaseBankInSim({
        caseFile,
        modelPath: run.checkpointPath,
        baseModel: stage3.model || 'Qwen/Qwen3.5-4B',
        prefillNote,
        concurrency: workerConcurrency,
        maxSteps,
        outDir: runDir
      })
      summaries[i] = { ...run, prefillNote, summary }
      console.log(
        `[stage4] DONE Arm ${run.arm} seed ${run.seed}: ` +
          `${summary.passedCount}/${summary.totalCases} (${(summary.passRate * 100).toFixed(1)}%) | ` +
          `ev=${summary.evidenceCompleteCount}/${summary.totalCases} | ` +
          `notes=${summary.totalNotesEmitted} | ` +
          `byWf=${JSON.stringify(summary.byWorkflow)}`
      )
    }
  }

  await Promise.all(Array.from({ length: Math.min(armConcurrency, runs.length) }, () => evalWorker()))

  // Convert all episodes into Training/evaluate.mjs paired evaluation records
  const evalRecords = []
  for (const item of summaries) {
    for (const ep of item.summary.episodes) {
      evalRecords.push({
        arm: item.arm,
        seed: item.seed,
        caseId: ep.caseId,
        familyId: ep.familyId,
        workflow: ep.workflow,
        variantRole: ep.variantRole,
        availability: ep.availability,
        correct: Boolean(ep.passed),
        malformed: Boolean(!ep.finished && ep.validJsonTurns === 0),
        evidenceComplete: Boolean(ep.evidenceComplete),
        steps: ep.steps,
        notesEmitted: ep.notesEmitted
      })
    }
  }

  const evalReport = evaluateStudy1(evalRecords, { outDir })
  fs.writeFileSync(
    path.join(outDir, 'stage4-manifest.json'),
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        caseFile,
        stage3ManifestPath,
        disablePrefill,
        runs: summaries.map(s => ({
          arm: s.arm,
          seed: s.seed,
          prefillNote: s.prefillNote,
          checkpointPath: s.checkpointPath,
          passedCount: s.summary.passedCount,
          totalCases: s.summary.totalCases,
          passRate: s.summary.passRate,
          evidenceCompleteCount: s.summary.evidenceCompleteCount,
          totalNotesEmitted: s.summary.totalNotesEmitted,
          totalPromptTokens: s.summary.totalPromptTokens,
          totalGeneratedTokens: s.summary.totalGeneratedTokens,
          totalCacheHitTokens: s.summary.totalCacheHitTokens,
          byWorkflow: s.summary.byWorkflow
        }))
      },
      null,
      2
    )
  )

  console.log('\n=== PAIRED STATISTICAL SUMMARY ===')
  for (const arm of ['A', 'B', 'C']) {
    const s = evalReport.byArm?.[arm]
    if (!s) continue
    console.log(
      `Arm ${arm}: cases=${s.correctCases}/${s.cases} (${(s.caseAccuracy * 100).toFixed(1)}%) | ` +
        `famMean=${(s.familyMeanAccuracy * 100).toFixed(1)}% | ` +
        `allCorrect=${(s.allVariantsCorrectFamilyRate * 100).toFixed(1)}% | ` +
        `switch=${s.byRole?.switch ? `${s.byRole.switch.correct}/${s.byRole.switch.total}` : '-'}`
    )
  }
  for (const [k, c] of Object.entries(evalReport.pairedContrasts || {})) {
    console.log(
      `${k}: diff=${(c.meanFamilyDiff * 100).toFixed(1)} pts ` +
        `95% CI [${(c.bootstrapCI.low * 100).toFixed(1)}, ${(c.bootstrapCI.high * 100).toFixed(1)}] | ` +
        `McNemar p=${c.caseMcNemar?.pValue} (wins=${c.caseMcNemar?.winsFirst} vs ${c.caseMcNemar?.winsSecond})`
    )
  }
  console.log(`Full report: ${path.join(outDir, 'evaluation-report.md')}`)
}

await main()
