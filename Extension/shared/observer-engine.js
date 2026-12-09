/**
 * Causal Selective Replay Interviewer engine for QUILL (Chrome Extension).
 *
 * Mirrors the core research protocol from Observer/observer.mjs & Observer/policies.mjs:
 * - Causal subgoal segmentation (Task Model Induction-inspired)
 * - Answer-blind selective questioning under a 0–3 budget cap with rising thresholds
 * - Investigation sub-budget (reserves capacity for commitment/submission decisions)
 * - Three supported policies:
 *     1) hypothesis_discrimination (default: 0.45 + 0.15k)
 *     2) uncertainty (0.50 + 0.12k)
 *     3) expertise / CDM (0.50 + 0.15k)
 * - Supports live LLM scoring (OpenRouter / OpenAI BYOK) AND a $0.00 offline heuristic
 *   mode so anyone can test the full Loom-style workflow immediately with no API key.
 */

import { redactSensitiveText } from './privacy.js'

export const PROVIDER_CONFIGS = Object.freeze({
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    defaultModel: 'claude-sonnet-4-5',
    keyPlaceholder: 'sk-ant-...'
  },
  gemini: {
    id: 'gemini',
    label: 'Google (Gemini)',
    defaultModel: 'gemini-2.5-flash',
    keyPlaceholder: 'AIza...'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4.1-mini',
    keyPlaceholder: 'sk-...'
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'openai/gpt-4.1-mini',
    keyPlaceholder: 'sk-or-...'
  }
})

export const POLICY_CONFIGS = Object.freeze({
  hypothesis_discrimination: {
    id: 'hypothesis_discrimination',
    label: 'Hypothesis Discrimination (asks where competing rules disagree)',
    baseThreshold: 0.45,
    stepIncrement: 0.15,
    maxQuestions: 3,
    maxInvestigationQuestions: 2,
    minCriticality: 0.5
  },
  uncertainty: {
    id: 'uncertainty',
    label: 'Uncertainty (asks when the action is hardest to predict)',
    baseThreshold: 0.50,
    stepIncrement: 0.12,
    maxQuestions: 3,
    maxInvestigationQuestions: 2,
    minCriticality: 0.45
  },
  expertise: {
    id: 'expertise',
    label: 'Expertise / CDM (asks at high-stakes expert judgment calls)',
    baseThreshold: 0.50,
    stepIncrement: 0.15,
    maxQuestions: 3,
    maxInvestigationQuestions: 2,
    minCriticality: 0.5
  }
})

export function computeThreshold(policyId, questionsAsked) {
  const cfg = POLICY_CONFIGS[policyId] || POLICY_CONFIGS.hypothesis_discrimination
  return Number((cfg.baseThreshold + cfg.stepIncrement * questionsAsked).toFixed(4))
}

/**
 * Classifies a browser action into a causal subgoal & opportunity category using strictly
 * public step attributes (mirroring Observer/task-model.mjs + classifyOpportunity).
 */
export function classifyStepOpportunity(event) {
  const action = event?.action || {}
  const type = String(action.type || '').toLowerCase()
  const label = String(action.controlLabel || action.label || '').trim()
  const lower = label.toLowerCase()
  const tag = String(action.tag || '').toLowerCase()
  const inputType = String(action.controlType || '').toLowerCase()

  if (type === 'back' || /^←?\s*back$/i.test(label) || lower === 'cancel' || lower === 'close') {
    return { eligible: false, category: 'navigation_back', subgoal: 'navigate', criticality: 0.1 }
  }
  if (inputType === 'search' && type === 'input') {
    return { eligible: false, category: 'search_typing', subgoal: 'search_and_filter', criticality: 0.2 }
  }

  // High-criticality commitment / submission / disposition selection
  if (
    type === 'submit' ||
    /\b(save|submit|confirm|approve|reject|send|release|route|recommend|assign|merge|publish|order|resolve|finish|delete)\b/i.test(
      label
    )
  ) {
    return { eligible: true, category: 'commit_decision', subgoal: 'formulate_and_commit', criticality: 0.9 }
  }

  // Consequential form field selection (select dropdown, radio, checkbox, substantive value)
  if (tag === 'select' || inputType === 'select' || inputType === 'checkbox' || inputType === 'radio') {
    return { eligible: true, category: 'disposition_parameter', subgoal: 'formulate_and_commit', criticality: 0.75 }
  }

  // Search submission
  if (type === 'search' || lower === 'search') {
    return { eligible: true, category: 'search_query', subgoal: 'search_and_filter', criticality: 0.6 }
  }

  // Opening a specific record, document, message, tab, or link
  if (
    type === 'click' &&
    label.length >= 4 &&
    !/^(home|next|prev|previous|ok|got it|dismiss)$/i.test(label)
  ) {
    const isAuthority = /\b(policy|approval|amendment|delegat|contract|rule|compliance)\b/i.test(label)
    const isQuoteOrOrder = /\b(quote|order|po-|ack-|invoice|supplier|vendor|price|freight|bid)\b/i.test(label)
    const isInventoryOrSched = /\b(inventory|stock|ledger|schedule|roster|calendar|shuttle|capacity)\b/i.test(label)
    const subgoal = isAuthority
      ? 'verify_authority_and_policy'
      : isQuoteOrOrder
        ? 'verify_commercial_terms'
        : isInventoryOrSched
          ? 'verify_capacity_and_timing'
          : 'investigate_record'
    return { eligible: true, category: 'investigate_record', subgoal, criticality: 0.68 }
  }

  return { eligible: false, category: 'routine_interaction', subgoal: 'navigate', criticality: 0.25 }
}

/**
 * Simple lexical Jaccard similarity for cross-step question deduplication.
 */
export function questionSimilarity(a, b) {
  const tok = s =>
    new Set(
      String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 2)
    )
  const sa = tok(a)
  const sb = tok(b)
  if (!sa.size || !sb.size) return 0
  let inter = 0
  for (const w of sa) if (sb.has(w)) inter++
  return inter / (sa.size + sb.size - inter)
}

export function isDuplicateProbe(candidate, priorQuestions, maxSim = 0.62) {
  return (priorQuestions || []).some(q => questionSimilarity(candidate, q) >= maxSim)
}

/**
 * Computes the hypothesis-discrimination pair score:
 * fraction of unordered rule pairs (i, j) that predict both different answers to q
 * AND different actions on at least one counterfactual variant.
 */
export function computeHypothesisPairScore(predictedAnswersByRule, predictedActionsByRule) {
  const n = Array.isArray(predictedAnswersByRule) ? predictedAnswersByRule.length : 0
  if (n < 2) return 0
  let pairs = 0
  let discriminating = 0
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      pairs++
      const diffAnswer =
        String(predictedAnswersByRule[i] || '').trim().toLowerCase() !==
        String(predictedAnswersByRule[j] || '').trim().toLowerCase()
      const actsI = predictedActionsByRule?.[i] || []
      const actsJ = predictedActionsByRule?.[j] || []
      const diffAction = actsI.some((a, idx) => String(a || '').toLowerCase() !== String(actsJ[idx] || '').toLowerCase())
      if (diffAnswer && diffAction) discriminating++
    }
  }
  return pairs > 0 ? Number((discriminating / pairs).toFixed(4)) : 0
}

/**
 * Creates a mutable answer-blind selector state for one recording session.
 * Note: answers are NEVER passed into `evaluateStep` to preserve strict answer-blindness.
 */
export function createSelectorState({ policyId = 'hypothesis_discrimination', taskTitle = '' } = {}) {
  const cfg = POLICY_CONFIGS[policyId] || POLICY_CONFIGS.hypothesis_discrimination
  return {
    policyId: cfg.id,
    taskTitle,
    questionsAsked: 0,
    investigationQuestionsAsked: 0,
    askedSubgoals: new Set(),
    priorQuestions: [],
    decisions: []
  }
}

/**
 * Offline $0.00 heuristic evaluator — lets users experience the full Loom-style
 * selective questioning flow immediately without configuring an API key.
 */
function evaluateStepHeuristic(event, opp, state) {
  const label = String(event?.action?.controlLabel || 'this step').slice(0, 65)
  const val = String(event?.action?.inputValue || '').slice(0, 40)
  const subgoal = opp.subgoal

  let score = opp.criticality
  if (opp.category === 'commit_decision') score = 0.88
  else if (opp.category === 'disposition_parameter') score = 0.78
  else if (subgoal === 'verify_authority_and_policy') score = 0.74
  else if (subgoal === 'verify_commercial_terms') score = 0.70
  else if (subgoal === 'verify_capacity_and_timing') score = 0.68
  else if (event.step <= 2) score = 0.42 // avoid nagging on the very first routine click unless decisive

  let question
  if (state.policyId === 'expertise') {
    if (opp.category === 'commit_decision') {
      question = `Before clicking "${label}", what subtle cue or exception would a newcomer most likely overlook here?`
    } else if (opp.category === 'disposition_parameter') {
      question = `Why did you choose "${val || label}" here, and what condition in the records would have made you pick a different option?`
    } else {
      question = `What specific detail were you looking for in "${label}" that could change your decision?`
    }
  } else if (state.policyId === 'uncertainty') {
    if (opp.category === 'commit_decision' || opp.category === 'disposition_parameter') {
      question = `What made "${val || label}" the right choice over the main alternative visible on this screen?`
    } else {
      question = `Why was "${label}" the right next record to inspect before deciding?`
    }
  } else {
    // hypothesis_discrimination (default)
    if (opp.category === 'commit_decision') {
      question = `What decisive visible cue made you ready to "${label}" now, and what missing or changed fact would have made you hold instead?`
    } else if (opp.category === 'disposition_parameter') {
      question = `What specific condition led you to select "${val || label}", and under what changed fact would you switch to another choice?`
    } else if (subgoal === 'verify_authority_and_policy') {
      question = `What exception or limit were you checking in "${label}" that could block proceeding with the default action?`
    } else {
      question = `What cue made "${label}" worth checking here, and when would it be safe to skip this record?`
    }
  }

  return {
    mode: 'offline_heuristic',
    score: Number(score.toFixed(4)),
    criticality: opp.criticality,
    question,
    rationale: `Heuristic ${state.policyId} evaluation on ${opp.category} (${subgoal}).`
  }
}

function parseJsonFromModelText(rawText) {
  const s = String(rawText || '').trim()
  if (!s) return {}
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : s
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1))
    }
    throw new Error('Model returned non-JSON response')
  }
}

/**
 * Builds the HTTP request spec for Anthropic (Claude), Google (Gemini), OpenAI, or OpenRouter.
 * Exported for deterministic offline verification.
 */
export function buildProviderRequest({ provider = 'anthropic', apiKey, model, sysPrompt, userText }) {
  const cfg = PROVIDER_CONFIGS[provider] || PROVIDER_CONFIGS.anthropic
  const effectiveModel = String(model || cfg.defaultModel).trim() || cfg.defaultModel

  if (cfg.id === 'anthropic') {
    return {
      provider: 'anthropic',
      model: effectiveModel,
      url: 'https://api.anthropic.com/v1/messages',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Content-Type': 'application/json'
      },
      body: {
        model: effectiveModel,
        max_tokens: 380,
        temperature: 0.2,
        system: sysPrompt,
        messages: [{ role: 'user', content: userText }]
      }
    }
  }

  if (cfg.id === 'gemini') {
    return {
      provider: 'gemini',
      model: effectiveModel,
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(effectiveModel)}:generateContent`,
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json'
      },
      body: {
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 380,
          responseMimeType: 'application/json'
        }
      }
    }
  }

  const endpoint =
    cfg.id === 'openai'
      ? 'https://api.openai.com/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions'

  return {
    provider: cfg.id,
    model: effectiveModel,
    url: endpoint,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: {
      model: effectiveModel,
      temperature: 0.2,
      max_tokens: 380,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userText }
      ]
    }
  }
}

export function extractProviderText(provider, data) {
  if (provider === 'anthropic') {
    const blocks = Array.isArray(data?.content) ? data.content : []
    return blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  }
  if (provider === 'gemini') {
    const parts = data?.candidates?.[0]?.content?.parts || []
    return parts.map(p => p?.text || '').join('\n')
  }
  return data?.choices?.[0]?.message?.content || ''
}

/**
 * Live LLM selective scorer (Claude, Gemini, OpenAI, or OpenRouter) using strictly public
 * pre-action context + revealed step action (answer-blind).
 */
async function evaluateStepWithLLM(event, recentSteps, opp, state, llmConfig) {
  const { provider = 'anthropic', apiKey, model } = llmConfig

  const { text: preExcerpt } = redactSensitiveText(String(event?.pre?.visible || '').slice(0, 1800))
  const { text: postExcerpt } = redactSensitiveText(String(event?.post?.visible || '').slice(0, 800))

  const sysPrompt = [
    'You are an answer-blind selective replay interviewer observing a knowledge worker in a browser.',
    'Decide whether asking ONE concise (<28 words) targeted question about this step will reveal a decision-changing rule, exception, or cue that cannot be inferred from the click alone.',
    'Return strict JSON only (no markdown prose) with keys:',
    '{"criticality": <0..1>, "score": <0..1>, "competingRules": [<2-3 short strings>], "question": "<one concise question>", "rationale": "<1 short sentence>"}',
    `Active questioning policy: ${state.policyId}.`,
    'Never invent facts not visible in the context. Never ask about routine UI mechanics.'
  ].join(' ')

  const userPayload = {
    taskTitle: state.taskTitle,
    policy: state.policyId,
    step: event.step,
    opportunityCategory: opp.category,
    subgoal: opp.subgoal,
    recentActions: (recentSteps || []).slice(-6).map(s => ({
      step: s.step,
      page: s.pre?.title,
      action: `${s.action?.type}: ${s.action?.controlLabel}${s.action?.inputValue ? ` = ${s.action.inputValue}` : ''}`
    })),
    currentPageTitle: event?.pre?.title || '',
    currentUrlHost: event?.pre?.urlHost || '',
    preActionTextExcerpt: preExcerpt,
    demonstratedAction: {
      type: event?.action?.type,
      controlLabel: event?.action?.controlLabel,
      inputValue: event?.action?.inputValue || ''
    },
    immediatePostExcerpt: postExcerpt
  }

  const reqSpec = buildProviderRequest({
    provider,
    apiKey,
    model,
    sysPrompt,
    userText: JSON.stringify(userPayload)
  })

  const resp = await fetch(reqSpec.url, {
    method: 'POST',
    headers: reqSpec.headers,
    body: JSON.stringify(reqSpec.body)
  })

  if (!resp.ok) {
    let detail = ''
    try {
      const errJson = await resp.json()
      detail = errJson?.error?.message || errJson?.message || ''
    } catch {
      // ignore body parse errors
    }
    throw new Error(`${reqSpec.provider} HTTP ${resp.status}${detail ? `: ${String(detail).slice(0, 120)}` : ''}`)
  }
  const data = await resp.json()
  const raw = extractProviderText(reqSpec.provider, data)
  const parsed = parseJsonFromModelText(raw)
  return {
    mode: `live:${reqSpec.provider}:${reqSpec.model}`,
    score: Math.min(1, Math.max(0, Number(parsed.score ?? 0))),
    criticality: Math.min(1, Math.max(0, Number(parsed.criticality ?? opp.criticality))),
    competingRules: Array.isArray(parsed.competingRules) ? parsed.competingRules.slice(0, 3) : [],
    question: String(parsed.question || '').trim(),
    rationale: String(parsed.rationale || '').trim()
  }
}

/**
 * Evaluates whether to ask a selective question at `event`, updating `state` cleanly
 * without ever conditioning on prior answers.
 */
export async function evaluateStepForInterview(event, recentSteps, state, llmConfig = null) {
  const cfg = POLICY_CONFIGS[state.policyId] || POLICY_CONFIGS.hypothesis_discrimination
  const opp = classifyStepOpportunity(event)
  const threshold = computeThreshold(state.policyId, state.questionsAsked)

  const skip = (reason, extra = {}) => {
    const decision = {
      step: event.step,
      stepId: event.stepId,
      policyId: state.policyId,
      eligible: opp.eligible,
      category: opp.category,
      subgoal: opp.subgoal,
      threshold,
      selected: false,
      skipReason: reason,
      ...extra
    }
    state.decisions.push(decision)
    return decision
  }

  if (!opp.eligible) return skip('not_consequential_opportunity')
  if (state.questionsAsked >= cfg.maxQuestions) return skip('budget_exhausted')

  const isInvestigation = opp.category !== 'commit_decision' && opp.category !== 'disposition_parameter'
  if (isInvestigation && state.investigationQuestionsAsked >= cfg.maxInvestigationQuestions) {
    return skip('investigation_sub_budget_reached')
  }
  if (isInvestigation && state.askedSubgoals.has(opp.subgoal)) {
    return skip('subgoal_already_queried')
  }

  let evalRes
  if (llmConfig?.apiKey) {
    try {
      evalRes = await evaluateStepWithLLM(event, recentSteps, opp, state, llmConfig)
    } catch (err) {
      evalRes = evaluateStepHeuristic(event, opp, state)
      evalRes.fallbackError = err.message
    }
  } else {
    evalRes = evaluateStepHeuristic(event, opp, state)
  }

  if (evalRes.criticality < cfg.minCriticality) {
    return skip('below_min_criticality', evalRes)
  }
  if (evalRes.score < threshold) {
    return skip('below_rising_threshold', evalRes)
  }
  if (!evalRes.question || isDuplicateProbe(evalRes.question, state.priorQuestions)) {
    return skip('duplicate_or_empty_question', evalRes)
  }

  // Ask! Update answer-blind budget counters.
  state.questionsAsked += 1
  if (isInvestigation) {
    state.investigationQuestionsAsked += 1
    state.askedSubgoals.add(opp.subgoal)
  }
  state.priorQuestions.push(evalRes.question)

  const decision = {
    step: event.step,
    stepId: event.stepId,
    source: 'selective_observer',
    policyId: state.policyId,
    eligible: true,
    category: opp.category,
    subgoal: opp.subgoal,
    threshold,
    selected: true,
    questionNumber: state.questionsAsked,
    maxQuestions: cfg.maxQuestions,
    ...evalRes
  }
  state.decisions.push(decision)
  return decision
}

/**
 * Sends a tiny, low-cost ping through the selected provider to verify the API key and model name.
 */
export async function testProviderConnection({ provider = 'anthropic', apiKey, model }, fetchFn = fetch) {
  const cleanKey = String(apiKey || '').trim()
  if (!cleanKey) return { ok: false, error: 'Enter an API key first.' }

  const reqSpec = buildProviderRequest({
    provider,
    apiKey: cleanKey,
    model,
    sysPrompt: 'Respond with valid JSON only: {"ok": true}',
    userText: 'Ping'
  })

  // Keep ping token cap tiny across all providers
  if (reqSpec.body.max_tokens) reqSpec.body.max_tokens = 24
  if (reqSpec.body.generationConfig?.maxOutputTokens) reqSpec.body.generationConfig.maxOutputTokens = 24

  const t0 = Date.now()
  try {
    const resp = await fetchFn(reqSpec.url, {
      method: 'POST',
      headers: reqSpec.headers,
      body: JSON.stringify(reqSpec.body)
    })
    const latencyMs = Date.now() - t0
    if (!resp.ok) {
      let detail = ''
      try {
        const errJson = await resp.json()
        detail = errJson?.error?.message || errJson?.message || ''
      } catch {
        // ignore parse errors
      }
      const hint =
        resp.status === 401 || resp.status === 403
          ? 'Invalid API key'
          : resp.status === 404
            ? 'Model not found'
            : resp.status === 429
              ? 'Rate limited'
              : `HTTP ${resp.status}`
      return {
        ok: false,
        provider: reqSpec.provider,
        model: reqSpec.model,
        latencyMs,
        error: `${hint}${detail ? ` — ${String(detail).slice(0, 90)}` : ''}`
      }
    }
    return { ok: true, provider: reqSpec.provider, model: reqSpec.model, latencyMs }
  } catch (err) {
    return {
      ok: false,
      provider: reqSpec.provider,
      model: reqSpec.model,
      latencyMs: Date.now() - t0,
      error: err?.message || 'Network request failed'
    }
  }
}
