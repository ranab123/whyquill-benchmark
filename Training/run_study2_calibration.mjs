#!/usr/bin/env node
/**
 * 3-Trace Study 2 Calibration Pilot (`uncertainty`, `expertise`, `transfer` vs. frozen `hypothesis_discrimination`).
 *
 * Runs on 3 frozen Study 1 demonstrations (1 D: TRAIN-D-01, 1 S1: TRAIN-S1-01, 1 A1: TRAIN-A1-01)
 * with strict spend cap (`--max-usd 1.30`), logs exact asked step indices, diagnostic flags
 * (`navigationSurpriseFlag`, `ceilingSaturationFlag`, `edrScale`, `practiceBankHash`),
 * question overlap across all 4 policies, and exact OpenRouter cost per policy.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createOpenRouterBackend } from '../Observer/llm.mjs'
import { runSelectiveObserver } from '../Observer/observer.mjs'
import { POLICY_DEFAULTS } from '../Observer/policies.mjs'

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
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
}

function summarizeSelectorBranch(records) {
  const selected = records.filter(r => r.selected)
  const navSurprise = records.filter(r => r.policyEvaluation?.diagnostics?.navigationSurpriseFlag).length
  const ceilingSat = records.filter(r => r.policyEvaluation?.diagnostics?.ceilingSaturationFlag).length
  const scores = records
    .filter(r => r.eligible && typeof r.selectedScore === 'number')
    .map(r => r.selectedScore)
  const maxScore = scores.length ? Math.max(...scores) : null
  const medianScore = scores.length
    ? [...scores].sort((a, b) => a - b)[Math.floor(scores.length / 2)]
    : null
  return {
    totalSteps: records.length,
    eligibleSteps: records.filter(r => r.eligible).length,
    questionsAsked: selected.length,
    askedSteps: selected.map(r => r.step),
    askedSummary: selected.map(r => ({
      step: r.step,
      score: r.selectedScore,
      threshold: r.budget?.threshold,
      subgoal: r.taskModel?.currentSubgoal || null,
      question: r.selectedQuestion
    })),
    maxScore: maxScore !== null ? Number(maxScore.toFixed(4)) : null,
    medianScore: medianScore !== null ? Number(medianScore.toFixed(4)) : null,
    navigationSurpriseFlags: navSurprise,
    ceilingSaturationFlags: ceilingSat
  }
}

async function main() {
  const stage1ManifestPath = path.resolve(
    REPO_ROOT,
    argValue('--stage1-manifest', 'Study1/stage1-demos/stage1-72-final-manifest.json')
  )
  const study1ObsDir = path.resolve(REPO_ROOT, argValue('--study1-obs', 'Study1/stage2-observer'))
  const outDir = path.resolve(REPO_ROOT, argValue('--out', 'Study2/calibration-3trace'))
  const caseIds = argValue('--cases', 'TRAIN-D-01,TRAIN-S1-01,TRAIN-A1-01').split(',').map(s => s.trim())
  const policies = argValue('--policies', 'uncertainty,expertise,transfer').split(',').map(s => s.trim())
  const concurrency = Number(argValue('--concurrency', '6'))
  const maxUsd = Number(argValue('--max-usd', '1.30'))
  const model = argValue('--model', 'openai/gpt-5.4')

  if (!process.env.OPENROUTER_API_KEY) throw Error('OPENROUTER_API_KEY must be set')

  const stage1 = JSON.parse(fs.readFileSync(stage1ManifestPath, 'utf8'))
  const byCase = new Map(stage1.records.map(r => [r.caseId, r]))

  const jobs = []
  for (const cid of caseIds) {
    const rec = byCase.get(cid)
    if (!rec?.sessionDir) throw Error(`Missing sessionDir for ${cid}`)
    for (const policy of policies) {
      jobs.push({ caseId: cid, workflow: rec.workflow, sessionDir: rec.sessionDir, policy })
    }
  }

  fs.mkdirSync(outDir, { recursive: true })
  console.log(
    `[study2-cal] Launching ${jobs.length} policy runs (${caseIds.join(', ')} × ${policies.join(', ')}) ` +
      `concurrency=${concurrency} maxUsd=$${maxUsd.toFixed(2)}`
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
      const branchRoot = path.join(outDir, job.caseId, job.policy)
      const branchId = POLICY_DEFAULTS[job.policy]?.defaultBranchId || `study2_${job.policy}`
      const selPath = path.join(branchRoot, 'interviews', `${branchId}.jsonl`)

      if (fs.existsSync(selPath)) {
        const recs = readJsonl(selPath)
        const summary = summarizeSelectorBranch(recs)
        results[i] = { ...job, reused: true, costUSD: 0, ...summary }
        console.log(`[study2-cal w${wId}] REUSE ${job.caseId}/${job.policy}: Q=${summary.questionsAsked} steps=${JSON.stringify(summary.askedSteps)}`)
        continue
      }

      if (capHit || spentUsd >= maxUsd) {
        capHit = true
        results[i] = { ...job, skippedCap: true }
        continue
      }

      fs.mkdirSync(branchRoot, { recursive: true })
      const backend = createOpenRouterBackend({ model, live: true })
      try {
        const res = await runSelectiveObserver({
          sessionDir: job.sessionDir,
          outputDir: branchRoot,
          policy: job.policy,
          policyId: branchId,
          backend,
          runArms: ['C']
        })
        const cost = Number(res.costsUSD?.total || 0)
        spentUsd += cost
        const summary = summarizeSelectorBranch(res.selectorRecords)
        results[i] = {
          ...job,
          reused: false,
          costUSD: Number(cost.toFixed(5)),
          practiceBankHash: res.practiceBankHash || null,
          ...summary
        }
        console.log(
          `[study2-cal w${wId}] ${job.caseId}/${job.policy}: Q=${summary.questionsAsked} ` +
            `steps=${JSON.stringify(summary.askedSteps)} maxScore=${summary.maxScore} ` +
            `navFlags=${summary.navigationSurpriseFlags} ceilFlags=${summary.ceilingSaturationFlags} ` +
            `usd=$${cost.toFixed(4)} cum=$${spentUsd.toFixed(4)}`
        )
      } catch (e) {
        results[i] = { ...job, error: e.message }
        console.error(`[study2-cal w${wId}] ERROR ${job.caseId}/${job.policy}: ${e.message}`)
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, (_, idx) => worker(idx + 1)))

  // Also load Study 1 hypothesis_discrimination baseline for the same 3 traces ($0.00)
  const baselineByCase = {}
  for (const cid of caseIds) {
    const p = path.join(study1ObsDir, cid, 'branches', 'interviews', 'study1_hypothesis.jsonl')
    if (fs.existsSync(p)) {
      baselineByCase[cid] = summarizeSelectorBranch(readJsonl(p))
    }
  }

  const report = {
    createdAt: new Date().toISOString(),
    model,
    caseIds,
    policies: ['hypothesis_discrimination', ...policies],
    maxUsd,
    capHit,
    totalSpendUSD: Number(spentUsd.toFixed(5)),
    study1Baseline: baselineByCase,
    runs: results.filter(Boolean)
  }
  fs.writeFileSync(path.join(outDir, 'calibration-report.json'), JSON.stringify(report, null, 2))

  // Emit clean markdown comparison table
  const lines = [
    '# Study 2 · 3-Trace Calibration Pilot Report',
    '',
    `- **Traces:** ${caseIds.join(', ')}`,
    `- **Total OpenRouter Spend:** $${spentUsd.toFixed(4)} (cap: $${maxUsd.toFixed(2)}, capHit=${capHit})`,
    '',
    '| Trace | Policy | Qs Asked | Asked Steps | Median / Max Score | Nav Flags | Ceiling Flags | Cost USD |',
    '|---|---|---:|---|---|---:|---:|---:|'
  ]
  for (const cid of caseIds) {
    const base = baselineByCase[cid]
    if (base) {
      lines.push(
        `| ${cid} | hypothesis_discrimination (Study 1) | ${base.questionsAsked} | ${JSON.stringify(base.askedSteps)} | ${base.medianScore} / ${base.maxScore} | ${base.navigationSurpriseFlags} | ${base.ceilingSaturationFlags} | $0.0000 (reused) |`
      )
    }
    for (const r of report.runs.filter(x => x.caseId === cid)) {
      if (r.error || r.skippedCap) {
        lines.push(`| ${cid} | ${r.policy} | - | ${r.skippedCap ? 'SKIPPED (CAP)' : 'ERROR'} | - | - | - | - |`)
      } else {
        lines.push(
          `| ${cid} | ${r.policy} | ${r.questionsAsked} | ${JSON.stringify(r.askedSteps)} | ${r.medianScore} / ${r.maxScore} | ${r.navigationSurpriseFlags} | ${r.ceilingSaturationFlags} | $${(r.costUSD || 0).toFixed(4)} |`
        )
      }
    }
  }
  const mdPath = path.join(outDir, 'calibration-report.md')
  fs.writeFileSync(mdPath, lines.join('\n') + '\n')
  console.log('\n' + lines.join('\n'))
}

await main()
