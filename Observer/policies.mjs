import crypto from 'node:crypto'
import {
  DEFAULT_BUDGET,
  STUDY2_POLICY_TYPES,
  clamp01,
  isDuplicateQuestion,
  normalizeText
} from './schema.mjs'

export const POLICY_DEFAULTS = Object.freeze({
  hypothesis_discrimination: {
    type: 'hypothesis_discrimination',
    defaultBranchId: 'study1_hypothesis',
    preferredObjective: 'hypothesis',
    baseThreshold: 0.45,
    thresholdStep: 0.15
  },
  uncertainty: {
    type: 'uncertainty',
    defaultBranchId: 'study2_uncertainty',
    preferredObjective: 'uncertainty',
    baseThreshold: 0.5,
    thresholdStep: 0.12
  },
  expertise: {
    type: 'expertise',
    defaultBranchId: 'study2_expertise',
    preferredObjective: 'expertise',
    baseThreshold: 0.5,
    thresholdStep: 0.15
  },
  transfer: {
    type: 'transfer',
    defaultBranchId: 'study2_transfer',
    preferredObjective: 'transfer',
    baseThreshold: 0.15,
    thresholdStep: 0.1
  }
})

/**
 * Representative training-split-only practice bank across all three Alder House workflows (D, S1, A1).
 * Strictly `split: 'train'` — never contains held-out test families.
 */
export const DEFAULT_TRAINING_PRACTICE_BANK = Object.freeze([
  {
    id: 'TR-D-01',
    familyId: 'train-D-split-dispatch',
    workflow: 'D',
    split: 'train',
    summary: 'PO header says Confirmed for 120 sets; attachment lists Run 1 dispatch Friday noon without arrival confirmation; inquiry cutoff is noon.'
  },
  {
    id: 'TR-D-02',
    familyId: 'train-D-donor-banquet',
    workflow: 'D',
    split: 'train',
    summary: 'Harbor short 30 sets Friday; Linden has 45 on hand but 15 resident + 30 confirmed Friday banquet reservations; $90 rush offer available.'
  },
  {
    id: 'TR-S1-01',
    familyId: 'train-S1-partial-match',
    workflow: 'S1',
    split: 'train',
    summary: 'Partial lounge top-up with 18 existing walnut chairs staying in sightline; incumbent matches at $190, competitor offers pale oak at $165.'
  },
  {
    id: 'TR-S1-02',
    familyId: 'train-S1-full-replace',
    workflow: 'S1',
    split: 'train',
    summary: 'Full room replacement with all old chairs removed and donated; both suppliers meet durability and delivery, competitor is $25/unit cheaper.'
  },
  {
    id: 'TR-A1-01',
    familyId: 'train-A1-pending-pdf',
    workflow: 'A1',
    split: 'train',
    summary: 'In-budget Phase 2 lighting request at Linden with signed local PDF, while central approval register shows Phase 2 amendment Pending activation.'
  },
  {
    id: 'TR-A1-02',
    familyId: 'train-A1-active-amend',
    workflow: 'A1',
    split: 'train',
    summary: 'Phase 2 lighting request at Linden where central approval register lists a signed, Active dated amendment extending scope within budget.'
  }
])

export function resolvePolicyType(policy) {
  const p = String(policy || 'hypothesis_discrimination').trim().toLowerCase()
  if (p === 'study1_hypothesis' || p === 'hypothesis') return 'hypothesis_discrimination'
  if (!STUDY2_POLICY_TYPES.includes(p)) {
    throw Error(`Unknown policy "${policy}". Valid policies: ${STUDY2_POLICY_TYPES.join(', ')}`)
  }
  return p
}

export function computeRisingThreshold(questionsAsked, policyType, budgetOverrides = {}) {
  const cfg = POLICY_DEFAULTS[resolvePolicyType(policyType)]
  const base = budgetOverrides.baseThreshold ?? cfg.baseThreshold
  const step = budgetOverrides.thresholdStep ?? cfg.thresholdStep
  return Number((base + step * questionsAsked).toFixed(4))
}

/**
 * Validates that Transfer's practice bank contains ONLY training-split cases (zero held-out test leakage),
 * normalizes explicit workflow workload weights across present workflows, and returns an auditable hash.
 */
export function validatePracticeBank(
  practiceBank,
  { forbiddenTestIds = [], workflowWeights = { D: 1 / 3, S1: 1 / 3, A1: 1 / 3 } } = {}
) {
  if (!Array.isArray(practiceBank) || practiceBank.length === 0) {
    throw Error('Transfer policy requires a non-empty training-split practiceBank')
  }
  const forbiddenSet = new Set(forbiddenTestIds.map(String))
  const seenIds = new Set()

  for (const item of practiceBank) {
    if (!item?.id || typeof item.id !== 'string') {
      throw Error('Every practiceBank entry must have a string id')
    }
    if (seenIds.has(item.id)) {
      throw Error(`Duplicate practiceBank case id "${item.id}"`)
    }
    seenIds.add(item.id)

    const split = String(item.split || '').trim().toLowerCase()
    if (split !== 'train') {
      throw Error(
        `Practice bank isolation violation on "${item.id}": split="${item.split}" is not allowed (must strictly be "train")`
      )
    }
    if (forbiddenSet.has(item.id) || (item.familyId && forbiddenSet.has(String(item.familyId)))) {
      throw Error(`Practice bank leakage violation: "${item.id}" matches a forbidden held-out test ID`)
    }
    if (!item.workflow) {
      throw Error(`Practice bank case "${item.id}" is missing workflow tag`)
    }
  }

  // Group by workflow and normalize explicit workload weights to sum strictly to 1.0.
  const byWorkflow = new Map()
  for (const item of practiceBank) {
    const wf = String(item.workflow).toUpperCase()
    if (!byWorkflow.has(wf)) byWorkflow.set(wf, [])
    byWorkflow.get(wf).push(item)
  }

  const activeWorkflows = [...byWorkflow.keys()]
  let rawWeightSum = 0
  const rawWorkflowWeights = {}
  for (const wf of activeWorkflows) {
    const w = Number(workflowWeights?.[wf] ?? 1 / activeWorkflows.length)
    if (!Number.isFinite(w) || w <= 0) {
      throw Error(`Invalid workflow weight for "${wf}": ${w}`)
    }
    rawWorkflowWeights[wf] = w
    rawWeightSum += w
  }

  const normalizedWorkflowWeights = {}
  const weightedCases = []
  for (const wf of activeWorkflows) {
    const wfWeight = rawWorkflowWeights[wf] / rawWeightSum
    normalizedWorkflowWeights[wf] = Number(wfWeight.toFixed(6))
    const cases = byWorkflow.get(wf)
    const perCaseWeight = wfWeight / cases.length
    for (const c of cases) {
      weightedCases.push({
        id: c.id,
        familyId: c.familyId || c.id,
        workflow: wf,
        split: 'train',
        summary: c.summary || '',
        weight: perCaseWeight
      })
    }
  }

  const practiceBankHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ normalizedWorkflowWeights, cases: weightedCases.map(c => [c.id, c.workflow, c.summary]) }))
    .digest('hex')
    .slice(0, 12)

  return {
    cases: weightedCases,
    workflowWeights: normalizedWorkflowWeights,
    practiceBankHash
  }
}

function normalizeRulePriors(rules) {
  if (!rules.length) return []
  const raw = rules.map(r => Math.max(0, Number(r.confidence ?? 0)))
  const sum = raw.reduce((a, b) => a + b, 0)
  return rules.map((r, i) => ({
    id: r.id,
    prior: sum > 0 ? raw[i] / sum : 1 / rules.length
  }))
}

function voteDisagreement(weightedRuleActions) {
  // weightedRuleActions: array of { action, weight } where weights sum to 1.
  if (!weightedRuleActions.length) return 0
  const actionMass = new Map()
  let totalMass = 0
  for (const { action, weight } of weightedRuleActions) {
    const key = normalizeText(action) || '__missing__'
    actionMass.set(key, (actionMass.get(key) || 0) + weight)
    totalMass += weight
  }
  if (totalMass <= 0) return 0
  let maxShare = 0
  for (const mass of actionMass.values()) {
    const share = mass / totalMass
    if (share > maxShare) maxShare = share
  }
  return Math.max(0, 1 - maxShare)
}

/**
 * Exact Section 06 Prediction-Oriented Active Learning (Transfer) scoring:
 * Computes weighted expected reduction in vote-share disagreement (1 - max_vote_share)
 * over the validated training-only practice bank after conditioning on each probe's predicted answers.
 */
export function computeTransferScores(
  scoringData,
  validatedBank,
  priorQuestions = [],
  budget = DEFAULT_BUDGET
) {
  const rules = (scoringData?.rules || []).slice(0, 3)
  const rawProbes = (scoringData?.probes || []).slice(0, 4)
  const rulePriors = normalizeRulePriors(rules)
  const priorByRule = new Map(rulePriors.map(r => [r.id, r.prior]))

  // Map rulePracticeMap[ruleId][practiceCaseId] -> predictedAction
  const rulePracticeMap = new Map()
  for (const entry of scoringData?.rulePracticeActions || []) {
    if (!rulePracticeMap.has(entry.ruleId)) rulePracticeMap.set(entry.ruleId, new Map())
    rulePracticeMap.get(entry.ruleId).set(entry.practiceCaseId, normalizeText(entry.predictedAction))
  }

  // Map probeRuleMap[probeId][ruleId] -> predictedAnswer
  const probeRuleMap = new Map()
  for (const entry of scoringData?.probeRuleAnswers || []) {
    if (!probeRuleMap.has(entry.probeId)) probeRuleMap.set(entry.probeId, new Map())
    probeRuleMap.get(entry.probeId).set(entry.ruleId, normalizeText(entry.predictedAnswer))
  }

  // Compute baseline disagreement before asking for each practice case.
  const beforeByCase = new Map()
  let weightedBeforeDisagreement = 0
  for (const pCase of validatedBank.cases) {
    const entries = rulePriors.map(r => ({
      action: rulePracticeMap.get(r.id)?.get(pCase.id) || `default_${r.id}`,
      weight: r.prior
    }))
    const dBefore = voteDisagreement(entries)
    beforeByCase.set(pCase.id, dBefore)
    weightedBeforeDisagreement += pCase.weight * dBefore
  }

  const seenMenuQuestions = [...priorQuestions]
  const scoredProbes = rawProbes.map((probe, index) => {
    const question = String(probe.question || '').trim()
    const duplicate = isDuplicateQuestion(question, seenMenuQuestions, budget.duplicateJaccardThreshold)
    const alreadyEvident = Boolean(probe.alreadyEvidentInDemo)
    if (!duplicate && !alreadyEvident && question) seenMenuQuestions.push(question)

    // Group rules by predicted answer y = answer(probe, rule)
    const answerGroups = new Map()
    for (const r of rulePriors) {
      const ans = probeRuleMap.get(probe.id)?.get(r.id) || '__unknown__'
      if (!answerGroups.has(ans)) answerGroups.set(ans, [])
      answerGroups.get(ans).push(r)
    }

    let expectedReduction = 0
    const practiceCaseBreakdown = []

    for (const pCase of validatedBank.cases) {
      const dBefore = beforeByCase.get(pCase.id)
      let expectedAfter = 0

      for (const compatibleRules of answerGroups.values()) {
        const pAns = compatibleRules.reduce((acc, r) => acc + (priorByRule.get(r.id) || 0), 0)
        if (pAns <= 0) continue
        const entries = compatibleRules.map(r => ({
          action: rulePracticeMap.get(r.id)?.get(pCase.id) || `default_${r.id}`,
          weight: (priorByRule.get(r.id) || 0) / pAns
        }))
        const dAfter = voteDisagreement(entries)
        expectedAfter += pAns * dAfter
      }

      const caseReduction = Math.max(0, dBefore - expectedAfter)
      expectedReduction += pCase.weight * caseReduction
      practiceCaseBreakdown.push({
        practiceCaseId: pCase.id,
        workflow: pCase.workflow,
        weight: Number(pCase.weight.toFixed(4)),
        disagreementBefore: Number(dBefore.toFixed(4)),
        expectedDisagreementAfter: Number(expectedAfter.toFixed(4)),
        expectedReduction: Number(caseReduction.toFixed(4))
      })
    }

    const edr = Number(Math.max(0, expectedReduction).toFixed(4))
    const relativeReduction =
      weightedBeforeDisagreement > 1e-9
        ? Number(clamp01(expectedReduction / weightedBeforeDisagreement).toFixed(4))
        : 0

    return {
      id: probe.id,
      objective: probe.objective,
      question,
      index,
      skippedDuplicate: duplicate,
      alreadyEvidentInDemo: alreadyEvident,
      skippedRedundant: duplicate || alreadyEvident,
      skipReason: duplicate ? 'duplicate_question' : alreadyEvident ? 'already_evident_in_demo' : null,
      score: edr,
      expectedDisagreementReduction: edr,
      relativeDisagreementReduction: relativeReduction,
      distinctPredictedAnswers: answerGroups.size,
      practiceCaseBreakdown
    }
  })

  const eligible = scoredProbes.filter(p => !p.skippedRedundant && p.question.length > 0)
  eligible.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.objective === 'transfer' && b.objective !== 'transfer') return -1
    if (b.objective === 'transfer' && a.objective !== 'transfer') return 1
    return a.index - b.index
  })

  return {
    practiceBankHash: validatedBank.practiceBankHash,
    workflowWeights: validatedBank.workflowWeights,
    rulePriors: rulePriors.map(r => ({ id: r.id, prior: Number(r.prior.toFixed(4)) })),
    weightedBeforeDisagreement: Number(weightedBeforeDisagreement.toFixed(4)),
    scoredProbes,
    bestProbe: eligible[0] || null
  }
}

/**
 * Selects the non-duplicate probe matching `preferredObjective` (falling back to the
 * first non-duplicate menu probe if the preferred objective's probe was duplicated).
 */
function pickProbeByObjective(rawProbes, preferredObjective, priorQuestions, budget, stepScore) {
  const seenMenuQuestions = [...priorQuestions]
  const scoredProbes = rawProbes.slice(0, 4).map((probe, index) => {
    const question = String(probe.question || '').trim()
    const duplicate = isDuplicateQuestion(question, seenMenuQuestions, budget.duplicateJaccardThreshold)
    const alreadyEvident = Boolean(probe.alreadyEvidentInDemo)
    if (!duplicate && !alreadyEvident && question) seenMenuQuestions.push(question)
    return {
      id: probe.id,
      objective: probe.objective,
      question,
      index,
      skippedDuplicate: duplicate,
      alreadyEvidentInDemo: alreadyEvident,
      skippedRedundant: duplicate || alreadyEvident,
      skipReason: duplicate ? 'duplicate_question' : alreadyEvident ? 'already_evident_in_demo' : null,
      score: stepScore
    }
  })

  const eligible = scoredProbes.filter(p => !p.skippedRedundant && p.question.length > 0)
  const preferred = eligible.find(p => p.objective === preferredObjective) || eligible[0] || null
  return { scoredProbes, bestProbe: preferred }
}

function finalizeGate({
  policyType,
  threshold,
  budgetRemaining,
  scoredProbes,
  bestProbe,
  policyScore,
  policyBreakdown,
  signals,
  budget,
  minCriticality = 0
}) {
  const maxRedundancy = budget.maxRedundancy ?? DEFAULT_BUDGET.maxRedundancy
  const redundancyBlocked = Number(signals?.redundancy ?? 0) >= maxRedundancy
  const criticalityVal = Number(signals?.criticality ?? 0)
  const lowDecisionRelevance = minCriticality > 0 && criticalityVal < minCriticality
  const selected = Boolean(
    !redundancyBlocked && !lowDecisionRelevance && bestProbe && budgetRemaining > 0 && policyScore >= threshold
  )

  let abstentionReason = null
  if (!selected) {
    if (budgetRemaining <= 0) {
      abstentionReason = 'budget_exhausted'
    } else if (lowDecisionRelevance) {
      abstentionReason = `low_decision_relevance (${criticalityVal} < ${minCriticality})`
    } else if (redundancyBlocked) {
      abstentionReason = `redundant_with_public_demo (${signals.redundancy} >= ${maxRedundancy})`
    } else if (!bestProbe) {
      const anyEvident = scoredProbes.some(p => p.alreadyEvidentInDemo && !p.skippedDuplicate)
      abstentionReason = anyEvident ? 'all_probes_already_evident' : 'no_non_duplicate_probe'
    } else {
      abstentionReason = `below_threshold (${policyScore} < ${threshold})`
    }
  }

  return {
    policyType,
    threshold,
    budgetRemaining,
    scoredProbes,
    bestProbe,
    selected,
    abstentionReason,
    policyScore,
    policyBreakdown: {
      ...policyBreakdown,
      redundancyBlocked,
      maxRedundancy,
      lowDecisionRelevance,
      minCriticality
    }
  }
}

/**
 * Unified Study 2 policy evaluator called on every eligible step after Phase 1 prediction
 * and Phase 2 batched scoring (strictly before eliciting any answer).
 */
export function evaluateStudy2Policy({
  policyType,
  scoringData,
  hypothesisScoring,
  signals,
  priorQuestions,
  questionsAsked,
  budget,
  budgetOverrides = {},
  validatedPracticeBank = null
}) {
  const resolved = resolvePolicyType(policyType)
  const threshold = computeRisingThreshold(questionsAsked, resolved, budgetOverrides)
  const budgetRemaining = budget.maxQuestions - questionsAsked

  if (resolved === 'hypothesis_discrimination') {
    const best = hypothesisScoring.bestProbe
    const minCriticality = budgetOverrides.minCriticality ?? budget.minCriticality ?? DEFAULT_BUDGET.minCriticality
    return finalizeGate({
      policyType: resolved,
      threshold,
      budgetRemaining,
      scoredProbes: hypothesisScoring.scoredProbes,
      bestProbe: best,
      policyScore: best ? best.score : 0,
      policyBreakdown: {
        scoringMode: best?.scoringMode || 'rule_pair_discrimination',
        metPairs: best?.metPairs ?? 0,
        totalPairs: hypothesisScoring.totalPairs
      },
      signals,
      budget,
      minCriticality
    })
  }

  if (resolved === 'uncertainty') {
    const actionSurprise = clamp01(signals.surprise)
    const explanatoryUncertainty = Number((1 - clamp01(signals.confidence)).toFixed(4))
    const uncertaintyScore = Number((0.5 * actionSurprise + 0.5 * explanatoryUncertainty).toFixed(4))
    const { scoredProbes, bestProbe } = pickProbeByObjective(
      scoringData?.probes || [],
      'uncertainty',
      priorQuestions,
      budget,
      uncertaintyScore
    )
    return finalizeGate({
      policyType: resolved,
      threshold,
      budgetRemaining,
      scoredProbes,
      bestProbe,
      policyScore: uncertaintyScore,
      policyBreakdown: {
        actionSurprise,
        explanatoryUncertainty,
        uncertaintyScore,
        highNavigationSurpriseLowConsequence: Boolean(actionSurprise >= 0.7 && signals.criticality <= 0.25)
      },
      signals,
      budget
    })
  }

  if (resolved === 'expertise') {
    const diag = scoringData?.diagnostics || {}
    const consequenceScore = Math.max(0, Math.min(2, Math.round(Number(diag.consequenceScore ?? 0))))
    const noviceMissLikelihood = Math.max(0, Math.min(2, Math.round(Number(diag.noviceMissLikelihood ?? 0))))
    const expertiseScore = Number(((consequenceScore + noviceMissLikelihood) / 4).toFixed(4))
    const { scoredProbes, bestProbe } = pickProbeByObjective(
      scoringData?.probes || [],
      'expertise',
      priorQuestions,
      budget,
      expertiseScore
    )
    return finalizeGate({
      policyType: resolved,
      threshold,
      budgetRemaining,
      scoredProbes,
      bestProbe,
      policyScore: expertiseScore,
      policyBreakdown: {
        consequenceScore,
        noviceMissLikelihood,
        expertiseScore,
        saturatedAtCeiling: expertiseScore === 1
      },
      signals,
      budget
    })
  }

  // Policy 4: Transfer (Prediction-Oriented Active Learning over training-only practice bank)
  if (!validatedPracticeBank) {
    throw Error('Transfer policy requires validatedPracticeBank')
  }
  const transfer = computeTransferScores(scoringData, validatedPracticeBank, priorQuestions, budget)
  const best = transfer.bestProbe
  const policyScore = best ? best.score : 0

  return finalizeGate({
    policyType: resolved,
    threshold,
    budgetRemaining,
    scoredProbes: transfer.scoredProbes,
    bestProbe: best,
    policyScore,
    policyBreakdown: {
      practiceBankHash: transfer.practiceBankHash,
      workflowWeights: transfer.workflowWeights,
      rulePriors: transfer.rulePriors,
      weightedBeforeDisagreement: transfer.weightedBeforeDisagreement,
      expectedDisagreementReduction: policyScore,
      relativeDisagreementReduction: best?.relativeDisagreementReduction ?? 0,
      practiceCaseBreakdown: best?.practiceCaseBreakdown || []
    },
    signals,
    budget
  })
}
