import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditTextForLeaks } from '../Observer/schema.mjs'

export const TRAINING_SCHEMA_VERSION = '1.0'
export const DEFAULT_BASE_MODEL = 'Qwen/Qwen3.5-4B'
export const DEFAULT_MAX_CONTEXT_TOKENS = 8192
export const DEFAULT_TRAINING_SEEDS = [42, 137]

export const DEFAULT_LORA_HYPERPARAMS = Object.freeze({
  baseModel: DEFAULT_BASE_MODEL,
  chatTemplate: 'qwen3.5-chatml',
  rank: 16,
  alpha: 32,
  dropout: 0.05,
  learningRate: 1e-4,
  lrScheduler: 'cosine',
  warmupRatio: 0.05,
  effectiveBatchSize: 8,
  epochs: 2,
  maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
  lossNormalization: 'per_example',
  targetModules: ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj']
})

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
 * Deterministic offline BPE-like token estimator (zero external dependencies).
 * Splits text into word/number/punctuation/whitespace spans and approximates subword count (~3.6 chars/token floor).
 */
export function estimateTokens(text) {
  const str = String(text || '')
  if (!str) return 0
  const chunks = str.match(/[A-Za-z]+|[0-9]+|[^\sA-Za-z0-9]|\s+/g) || []
  let tokens = 0
  for (const chunk of chunks) {
    if (/^\s+$/.test(chunk)) continue
    tokens += Math.max(1, Math.ceil(chunk.length / 4))
  }
  return Math.max(1, tokens)
}

function summarizeDistribution(values) {
  if (!values.length) {
    return { count: 0, min: 0, median: 0, p95: 0, max: 0, mean: 0, sum: 0 }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  const pct = p => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]
  return {
    count: sorted.length,
    min: sorted[0],
    median: pct(0.5),
    p95: pct(0.95),
    max: sorted[sorted.length - 1],
    mean: Number((sum / sorted.length).toFixed(1)),
    sum
  }
}

/**
 * Renders one exported training example into Qwen3.5 ChatML chunks with explicit loss weights:
 * - loss_weight = 0 on system, user, and assistant opening header tokens
 * - loss_weight = exampleWeight (default 1) strictly on assistant target + <|im_end|>
 */
export function renderTinkerDatum(row, arm) {
  const msgs = row?.messages
  if (!Array.isArray(msgs) || msgs.length !== 3) {
    throw Error(`Arm ${arm} example ${row?.exampleId || '?'} must have exactly 3 messages (system, user, assistant)`)
  }
  const [sysMsg, usrMsg, asstMsg] = msgs
  if (sysMsg.role !== 'system' || usrMsg.role !== 'user' || asstMsg.role !== 'assistant') {
    throw Error(`Arm ${arm} example ${row.exampleId} has invalid role sequence`)
  }
  if (sysMsg.loss_weight !== 0 || usrMsg.loss_weight !== 0) {
    throw Error(`Arm ${arm} example ${row.exampleId} prompt tokens must have loss_weight === 0`)
  }
  if (asstMsg.loss_weight !== 1) {
    throw Error(`Arm ${arm} example ${row.exampleId} assistant target must have loss_weight === 1`)
  }

  const exampleWeight = Number(row.exampleWeight ?? 1)
  if (!Number.isFinite(exampleWeight) || exampleWeight <= 0) {
    throw Error(`Arm ${arm} example ${row.exampleId} has invalid exampleWeight ${row.exampleWeight}`)
  }

  const systemBlock = `<|im_start|>system\n${sysMsg.content}<|im_end|>\n`
  const userBlock = `<|im_start|>user\n${usrMsg.content}<|im_end|>\n<|im_start|>assistant\n`
  const targetBlock = `${asstMsg.content}<|im_end|>\n`

  const systemTokens = estimateTokens(systemBlock)
  const userTokens = estimateTokens(userBlock)
  const targetTokens = estimateTokens(targetBlock)
  const promptTokens = systemTokens + userTokens
  const totalTokens = promptTokens + targetTokens

  const parsedTarget = JSON.parse(asstMsg.content)
  const noteTokens = typeof parsedTarget.note === 'string' && parsedTarget.note.length > 0
    ? estimateTokens(parsedTarget.note)
    : 0

  return {
    schemaVersion: TRAINING_SCHEMA_VERSION,
    chatTemplate: DEFAULT_LORA_HYPERPARAMS.chatTemplate,
    arm,
    exampleId: row.exampleId,
    sessionId: row.sessionId,
    policyId: row.policyId,
    step: row.step,
    stepId: row.stepId,
    annotated: Boolean(row.annotated),
    questionHash: row.questionHash || null,
    exampleWeight,
    // Tinker-compatible weighted loss chunks (strictly 0 on prompt, positive strictly on assistant target).
    chunks: [
      { role: 'system', text: systemBlock, estimatedTokens: systemTokens, loss_weight: 0 },
      { role: 'user', text: userBlock, estimatedTokens: userTokens, loss_weight: 0 },
      { role: 'assistant', text: targetBlock, estimatedTokens: targetTokens, loss_weight: exampleWeight }
    ],
    // Preserve standard chat messages with loss weights for generic SFT trainers as well.
    messages: [
      { role: 'system', content: sysMsg.content, loss_weight: 0 },
      { role: 'user', content: usrMsg.content, loss_weight: 0 },
      { role: 'assistant', content: asstMsg.content, loss_weight: exampleWeight }
    ],
    target: parsedTarget,
    tokenStats: {
      promptTokens,
      targetTokens,
      noteTokens,
      totalTokens
    }
  }
}

/**
 * Loads one or more `Observer/export.mjs` directories, renders Tinker datums for Arms A, B, and C,
 * and mechanically verifies:
 * 1. Zero forbidden / grader / private leaks across all arms
 * 2. Byte-for-byte identical prompt inputs, step order, weights, and action targets across A, B, and C
 * 3. Strict loss_weight === 0 on all prompt chunks and loss_weight > 0 strictly on assistant targets
 * 4. Identical annotated step alignment between B and C (and zero notes in A)
 * 5. Context-length budget checks against `maxContextTokens`
 */
export function loadAndVerifyExportBundle(
  exportDirs,
  { maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS, extraForbidden = [], selectedStepWeight = 1 } = {}
) {
  if (!Number.isFinite(selectedStepWeight) || selectedStepWeight <= 0) {
    throw Error(`selectedStepWeight must be a positive number, got ${selectedStepWeight}`)
  }
  const dirs = Array.isArray(exportDirs) ? exportDirs : [exportDirs]
  if (!dirs.length) throw Error('At least one exportDir is required')

  const issues = []
  const rawByArm = { A: [], B: [], C: [] }

  for (const dir of dirs) {
    for (const [arm, filename] of [['A', 'armA.jsonl'], ['B', 'armB.jsonl'], ['C', 'armC.jsonl']]) {
      const filePath = path.join(dir, filename)
      if (!fs.existsSync(filePath)) {
        issues.push(`Missing ${filename} in ${dir}`)
        continue
      }
      const rawText = fs.readFileSync(filePath, 'utf8')
      for (const leak of auditTextForLeaks(rawText, extraForbidden)) {
        issues.push(`${path.basename(dir)}/${filename}: ${leak}`)
      }
      rawByArm[arm].push(...readJsonl(filePath))
    }
  }

  if (issues.length) {
    return { ok: false, issues, datums: null, stats: null, contextOverflow: [] }
  }

  if (rawByArm.A.length !== rawByArm.B.length || rawByArm.A.length !== rawByArm.C.length) {
    issues.push(
      `Cross-arm example count mismatch: A=${rawByArm.A.length}, B=${rawByArm.B.length}, C=${rawByArm.C.length}`
    )
    return { ok: false, issues, datums: null, stats: null, contextOverflow: [] }
  }

  const datums = { A: [], B: [], C: [] }
  const contextOverflow = []

  for (let i = 0; i < rawByArm.A.length; i++) {
    const isSelectedStep = Boolean(rawByArm.B[i]?.annotated && rawByArm.C[i]?.annotated)
    const rowWithWeight = row =>
      isSelectedStep && selectedStepWeight !== 1
        ? { ...row, exampleWeight: selectedStepWeight }
        : row

    let dA, dB, dC
    try {
      dA = renderTinkerDatum(rowWithWeight(rawByArm.A[i]), 'A')
      dB = renderTinkerDatum(rowWithWeight(rawByArm.B[i]), 'B')
      dC = renderTinkerDatum(rowWithWeight(rawByArm.C[i]), 'C')
    } catch (e) {
      issues.push(`Row ${i}: ${e.message}`)
      continue
    }

    // Strict cross-arm matching checks
    if (dA.sessionId !== dB.sessionId || dA.sessionId !== dC.sessionId) {
      issues.push(`Row ${i}: sessionId mismatch across arms`)
    }
    if (dA.step !== dB.step || dA.step !== dC.step || dA.stepId !== dB.stepId || dA.stepId !== dC.stepId) {
      issues.push(`Row ${i}: step/stepId mismatch across arms`)
    }
    if (dA.exampleWeight !== dB.exampleWeight || dA.exampleWeight !== dC.exampleWeight) {
      issues.push(`Row ${i} (step ${dA.step}): exampleWeight mismatch across arms`)
    }

    // Byte-for-byte prompt parity
    if (dA.chunks[0].text !== dB.chunks[0].text || dA.chunks[0].text !== dC.chunks[0].text) {
      issues.push(`Row ${i} (step ${dA.step}): system prompt differs across arms`)
    }
    if (dA.chunks[1].text !== dB.chunks[1].text || dA.chunks[1].text !== dC.chunks[1].text) {
      issues.push(`Row ${i} (step ${dA.step}): user pre-action prompt differs across arms`)
    }

    // Exact action parity
    if (
      dA.target.control !== dB.target.control ||
      dA.target.control !== dC.target.control ||
      dA.target.value !== dB.target.value ||
      dA.target.value !== dC.target.value
    ) {
      issues.push(`Row ${i} (step ${dA.step}): action target {control, value} differs across arms`)
    }

    // Annotation parity
    if (dA.annotated || Object.hasOwn(dA.target, 'note')) {
      issues.push(`Row ${i} (step ${dA.step}): Arm A must never include note supervision`)
    }
    if (dB.annotated !== dC.annotated || dB.questionHash !== dC.questionHash) {
      issues.push(`Row ${i} (step ${dA.step}): Arm B and Arm C annotated/questionHash mismatch`)
    }

    // Loss-mask invariant check
    for (const [arm, d] of [['A', dA], ['B', dB], ['C', dC]]) {
      if (d.chunks[0].loss_weight !== 0 || d.chunks[1].loss_weight !== 0 || d.chunks[2].loss_weight <= 0) {
        issues.push(`Row ${i} Arm ${arm}: invalid loss_weight mask`)
      }
      if (d.tokenStats.totalTokens > maxContextTokens) {
        contextOverflow.push({
          arm,
          rowIndex: i,
          sessionId: d.sessionId,
          step: d.step,
          totalTokens: d.tokenStats.totalTokens,
          maxContextTokens
        })
      }
    }

    datums.A.push(dA)
    datums.B.push(dB)
    datums.C.push(dC)
  }

  const stats = {}
  for (const arm of ['A', 'B', 'C']) {
    const arr = datums[arm]
    stats[arm] = {
      examples: arr.length,
      annotatedExamples: arr.filter(d => d.annotated).length,
      promptTokens: summarizeDistribution(arr.map(d => d.tokenStats.promptTokens)),
      targetTokens: summarizeDistribution(arr.map(d => d.tokenStats.targetTokens)),
      noteTokens: summarizeDistribution(arr.filter(d => d.annotated).map(d => d.tokenStats.noteTokens)),
      totalTokens: summarizeDistribution(arr.map(d => d.tokenStats.totalTokens))
    }
  }

  return {
    ok: issues.length === 0 && contextOverflow.length === 0,
    issues,
    contextOverflow,
    maxContextTokens,
    datums,
    stats
  }
}

/**
 * Generates matched LoRA SFT configs across Arms A, B, and C with two fixed training seeds,
 * ensuring identical rank, alpha, learning rate, batch size, epochs, and step schedule.
 */
export function buildLoraConfig({
  datasetDir,
  outputRoot = './adapters',
  seeds = DEFAULT_TRAINING_SEEDS,
  overrides = {}
} = {}) {
  if (!Array.isArray(seeds) || seeds.length < 2) {
    throw Error('Study 1 protocol requires at least two fixed training seeds')
  }
  const shared = {
    ...DEFAULT_LORA_HYPERPARAMS,
    ...overrides
  }
  const sharedHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ shared, seeds }))
    .digest('hex')
    .slice(0, 12)

  const runs = []
  for (const arm of ['A', 'B', 'C']) {
    for (const seed of seeds) {
      runs.push({
        runId: `study1-arm${arm}-seed${seed}`,
        arm,
        seed,
        preselectedForBrowserEval: seed === seeds[0],
        datasetPath: datasetDir ? path.join(datasetDir, `tinker-arm${arm}.jsonl`) : `tinker-arm${arm}.jsonl`,
        adapterOutputPath: path.join(outputRoot, `arm${arm}_seed${seed}`),
        hyperparameters: { ...shared }
      })
    }
  }

  return {
    schemaVersion: TRAINING_SCHEMA_VERSION,
    configHash: sharedHash,
    seeds: [...seeds],
    arms: ['A', 'B', 'C'],
    sharedHyperparameters: shared,
    runs
  }
}

/**
 * Verifies cross-arm export bundle(s) and writes Tinker-ready JSONL files, matched LoRA config,
 * and a loader manifest with token distributions and SHA-256 dataset checksums.
 */
export function exportTinkerDataset({
  exportDirs,
  outDir,
  maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS,
  seeds = DEFAULT_TRAINING_SEEDS,
  selectedStepWeight = 1,
  loraOverrides = {},
  extraForbidden = [],
  failOnContextOverflow = true
} = {}) {
  if (!outDir) throw Error('outDir is required')
  const check = loadAndVerifyExportBundle(exportDirs, {
    maxContextTokens,
    extraForbidden,
    selectedStepWeight
  })
  if (check.issues.length > 0) {
    throw Error(`Export bundle verification failed:\n- ${check.issues.join('\n- ')}`)
  }
  if (failOnContextOverflow && check.contextOverflow.length > 0) {
    throw Error(
      `${check.contextOverflow.length} example(s) exceed maxContextTokens=${maxContextTokens}: ` +
        JSON.stringify(check.contextOverflow[0])
    )
  }

  fs.mkdirSync(outDir, { recursive: true })
  const paths = {
    armA: path.join(outDir, 'tinker-armA.jsonl'),
    armB: path.join(outDir, 'tinker-armB.jsonl'),
    armC: path.join(outDir, 'tinker-armC.jsonl'),
    loraConfig: path.join(outDir, 'lora-config.json'),
    manifest: path.join(outDir, 'loader-manifest.json')
  }

  writeJsonl(paths.armA, check.datums.A)
  writeJsonl(paths.armB, check.datums.B)
  writeJsonl(paths.armC, check.datums.C)

  const loraConfig = buildLoraConfig({
    datasetDir: outDir,
    outputRoot: path.join(outDir, 'adapters'),
    seeds,
    overrides: { maxContextTokens, selectedStepWeight, ...loraOverrides }
  })
  fs.writeFileSync(paths.loraConfig, JSON.stringify(loraConfig, null, 2))

  const sha256 = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  const manifest = {
    schemaVersion: TRAINING_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    maxContextTokens,
    verified: check.ok,
    contextOverflowCount: check.contextOverflow.length,
    configHash: loraConfig.configHash,
    checksums: {
      armA: sha256(paths.armA),
      armB: sha256(paths.armB),
      armC: sha256(paths.armC)
    },
    stats: check.stats
  }
  fs.writeFileSync(paths.manifest, JSON.stringify(manifest, null, 2))

  return { ok: check.ok, paths, manifest, loraConfig, check }
}

// CLI entrypoint (100% offline, $0.00)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (flag, fallback = null) => {
    const idx = process.argv.indexOf(flag)
    return idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
      ? process.argv[idx + 1]
      : fallback
  }
  const exportsArg = arg('--exports')
  const outDir = arg('--out')
  const maxContextTokens = Number(arg('--max-tokens', String(DEFAULT_MAX_CONTEXT_TOKENS)))
  const selectedStepWeight = Number(arg('--selected-weight', '1'))
  const lossNorm = arg('--loss-norm')
  const lr = arg('--lr')
  const epochs = arg('--epochs')
  if (!exportsArg || !outDir) {
    console.error(
      'Usage: node loader.mjs --exports <dir1[,dir2,...]> --out <outDir> [--max-tokens 8192] [--selected-weight 3] [--loss-norm per_token] [--lr 0.0002] [--epochs 3]'
    )
    process.exit(1)
  }
  const loraOverrides = {}
  if (lossNorm) loraOverrides.lossNormalization = lossNorm
  if (lr !== null) loraOverrides.learningRate = Number(lr)
  if (epochs !== null) loraOverrides.epochs = Number(epochs)
  const exportDirs = exportsArg.split(',').map(s => s.trim()).filter(Boolean)
  const result = exportTinkerDataset({
    exportDirs,
    outDir,
    maxContextTokens,
    selectedStepWeight,
    loraOverrides
  })
  console.log(JSON.stringify(result.manifest, null, 2))
}
