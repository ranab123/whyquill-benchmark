#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createOpenRouterBackend } from '../Observer/llm.mjs'
import { runSelectiveObserver } from '../Observer/observer.mjs'
import { auditExportBundle, exportMatchedArms } from '../Observer/export.mjs'
import { POLICY_ID_STUDY1 } from '../Observer/schema.mjs'
import { exportTinkerDataset } from './loader.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..')

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
    ? process.argv[idx + 1]
    : fallback
}

async function main() {
  const stage1ManifestPath = path.resolve(
    REPO_ROOT,
    argValue('--stage1-manifest', 'Study1/stage1-demos/stage1-manifest.json')
  )
  const outDir = path.resolve(REPO_ROOT, argValue('--out', 'Study1/stage2-observer'))
  const tinkerOutDir = path.resolve(REPO_ROOT, argValue('--tinker-out', 'Study1/stage2-tinker'))
  const concurrency = Number(argValue('--concurrency', '6'))
  const maxUsd = Number(argValue('--max-usd', '7.00'))
  const model = argValue('--model', 'openai/gpt-5.4')
  const selectedStepWeight = Number(argValue('--selected-weight', '3'))
  const lr = Number(argValue('--lr', '0.0002'))
  const epochs = Number(argValue('--epochs', '3'))

  if (!process.env.OPENROUTER_API_KEY) {
    throw Error('OPENROUTER_API_KEY must be set in environment')
  }

  const stage1 = JSON.parse(fs.readFileSync(stage1ManifestPath, 'utf8'))
  const credible = (stage1.records || []).filter(r => (r.credible || r.reused) && r.sessionDir)
  if (!credible.length) throw Error(`No credible sessions found in ${stage1ManifestPath}`)

  fs.mkdirSync(outDir, { recursive: true })
  console.log(
    `[stage2] Running v3 Observer + Exporter on ${credible.length} credible traces ` +
      `(concurrency=${concurrency}, maxUsd=$${maxUsd.toFixed(2)}, model=${model})`
  )

  let spentUsd = 0
  let capHit = false
  const results = new Array(credible.length)
  let nextIdx = 0

  async function worker(workerId) {
    while (true) {
      const i = nextIdx++
      if (i >= credible.length) break
      const rec = credible[i]
      const traceRoot = path.join(outDir, rec.caseId)
      const branchDir = path.join(traceRoot, 'branches')
      const exportDir = path.join(traceRoot, 'exports')
      const exportManifestPath = path.join(exportDir, 'export-manifest.json')

      // Resume cleanly if already completed and verified offline via auditExportBundle()
      if (fs.existsSync(exportManifestPath)) {
        const existingAudit = auditExportBundle(exportDir)
        if (existingAudit.ok) {
          results[i] = {
            caseId: rec.caseId,
            workflow: rec.workflow,
            sessionDir: rec.sessionDir,
            exportDir,
            reused: true,
            auditOk: true,
            exampleCount: existingAudit.exampleCount,
            annotatedCount: existingAudit.annotatedCount,
            costUSD: 0
          }
          console.log(`[stage2 w${workerId}] REUSE ${rec.caseId} (audited OK, ex=${existingAudit.exampleCount}, Q=${existingAudit.annotatedCount})`)
          continue
        }
      }

      if (capHit || spentUsd >= maxUsd) {
        capHit = true
        results[i] = { caseId: rec.caseId, skippedCap: true, auditOk: false }
        continue
      }

      fs.mkdirSync(branchDir, { recursive: true })
      fs.mkdirSync(exportDir, { recursive: true })
      const backend = createOpenRouterBackend({ model, live: true })

      try {
        const obs = await runSelectiveObserver({
          sessionDir: rec.sessionDir,
          outputDir: branchDir,
          policy: 'hypothesis_discrimination',
          policyId: POLICY_ID_STUDY1,
          backend
        })
        const exp = await exportMatchedArms({
          sessionDir: rec.sessionDir,
          branchDir,
          exportDir,
          policyId: POLICY_ID_STUDY1,
          backend
        })
        const obsUsd = Number(obs.costsUSD?.total || 0)
        const fmtUsd = Number(exp.formatterCostUSD || 0)
        const traceUsd = obsUsd + fmtUsd
        spentUsd += traceUsd

        results[i] = {
          caseId: rec.caseId,
          workflow: rec.workflow,
          sessionDir: rec.sessionDir,
          branchDir,
          exportDir,
          reused: false,
          steps: obs.stepCount,
          questionsAsked: obs.questionsAsked,
          exampleCount: exp.audit.exampleCount,
          annotatedCount: exp.audit.annotatedCount,
          auditOk: exp.audit.ok,
          auditIssues: exp.audit.issues || [],
          costUSD: Number(traceUsd.toFixed(5)),
          obsCostUSD: Number(obsUsd.toFixed(5)),
          fmtCostUSD: Number(fmtUsd.toFixed(5))
        }
        console.log(
          `[stage2 w${workerId}] ${rec.caseId}: Q=${obs.questionsAsked} steps=${obs.stepCount} ` +
            `audit=${exp.audit.ok ? 'OK' : 'FAIL'} usd=$${traceUsd.toFixed(4)} cum=$${spentUsd.toFixed(4)}` +
            `${exp.audit.ok ? '' : ' · ' + exp.audit.issues.join('; ')}`
        )
      } catch (e) {
        results[i] = {
          caseId: rec.caseId,
          workflow: rec.workflow,
          sessionDir: rec.sessionDir,
          auditOk: false,
          error: e.message
        }
        console.error(`[stage2 w${workerId}] ERROR on ${rec.caseId}: ${e.message}`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, credible.length) }, (_, idx) => worker(idx + 1)))

  const valid = results.filter(Boolean)
  const okTraces = valid.filter(r => r.auditOk && r.exportDir)
  let tinkerManifest = null

  if (okTraces.length === credible.length && !capHit) {
    const bundle = exportTinkerDataset({
      exportDirs: okTraces.map(r => r.exportDir),
      outDir: tinkerOutDir,
      selectedStepWeight,
      loraOverrides: {
        lossNormalization: 'per_token',
        learningRate: lr,
        epochs
      }
    })
    tinkerManifest = bundle.manifest
    console.log(
      `[stage2] Tinker bundle verified: ${tinkerOutDir} ` +
        `(examples=${tinkerManifest.stats.C.examples}, annotated=${tinkerManifest.stats.C.annotatedExamples}, ` +
        `overflows=${tinkerManifest.contextOverflowCount})`
    )
  } else {
    console.warn(`[stage2] Skipping Tinker bundle export: ok=${okTraces.length}/${credible.length}, capHit=${capHit}`)
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    stage1ManifestPath,
    model,
    requestedCount: credible.length,
    auditOkCount: okTraces.length,
    capHit,
    maxUsd,
    totalNewSpendUSD: Number(spentUsd.toFixed(5)),
    totalQuestionsAsked: okTraces.reduce((a, r) => a + Number(r.questionsAsked ?? r.annotatedCount ?? 0), 0),
    tinkerOutDir: tinkerManifest ? tinkerOutDir : null,
    tinkerManifest,
    records: valid
  }

  fs.writeFileSync(path.join(outDir, 'stage2-manifest.json'), JSON.stringify(manifest, null, 2))
  console.log(
    `\n[stage2] DONE: audited=${manifest.auditOkCount}/${manifest.requestedCount} ` +
      `totalSpend=$${manifest.totalNewSpendUSD.toFixed(4)} (cap=$${maxUsd.toFixed(2)})`
  )
}

await main()
