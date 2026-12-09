# Study 2 · Critical Research & Design Review of Questioning Policies

**Scope:** Pre-run methodological audit of the four Study 2 questioning policies (`uncertainty`, `hypothesis_discrimination`, `expertise`, `transfer`) against `Research-plan.md` (Sections 04 & 06), `Procurement-research.md`, and `Company-specification.md`.

**Core research question:** Given identical immutable demonstrations and the same hard question cap (`0–3` questions/trace, max 1/step), do different policies for choosing **when** to interrupt and **what** to ask produce different downstream student decision gains after matched LoRA fine-tuning?

---

## 1. Policy-by-Policy Audit

### 1.1 Uncertainty (`uncertainty`)
- **Protocol definition:** `score = 0.5 * action_surprise + 0.5 * explanatory_uncertainty`, where `action_surprise = 1 - P(demonstrated_action)` (computed strictly before revealing the action) and `explanatory_uncertainty = 1 - confidence` (estimated after revealing the action). Prefers the `uncertainty` probe (e.g., *"Why did you pass over the lower quote?"*).
- **Design risks found:**
  1. **Unavailable or uncalibrated API logprobs:** OpenRouter endpoints (including `openai/gpt-5.4`) do not reliably return token-level logprobs over structured JSON control IDs. Relying on raw logprobs would make Uncertainty brittle across providers.
     - **Mitigation:** Estimate `P(demonstrated_action)` from structured pre-action probability predictions (`predictedActions: [{ control, value, probability }]`), defensively clamped and renormalized when probabilities sum `> 1`, matching on both `control` and normalized `value` (so choosing a different dropdown option on `#kind` counts as genuine surprise). Optionally support multi-sample self-consistency in live calibration.
  2. **Navigation-order budget waste:** Early in a browser session (e.g., opening `Documents` before `Inbox` vs. `Orders`), multiple valid search orders exist, yielding artificially high `action_surprise` (`0.70–0.90`) with low decision consequence. If Uncertainty spends its 3-question budget on early navigation order, it will miss pivotal commitment choices (`ACK-82`, `RS-2`, `AP-71A`, `#kind`).
     - **Mitigation:** Keep the shared public eligibility filter (`classifyOpportunity`) identical across all 4 policies (excluding trivial `area_browse`, `search_input`, `back`, and `terminal_submit` steps), keep the Section 06 formula pure, and log a diagnostic flag `highNavigationSurpriseLowConsequence` (`surprise >= 0.70 && criticality <= 0.25`) on every step so pilot logs immediately show whether Uncertainty wastes budget on arbitrary search ordering.

### 1.2 Hypothesis Discrimination (`hypothesis_discrimination` / Study 1 Baseline)
- **Protocol definition:** For up to 3 candidate rules and up to 3 single-factor variants, compute the fraction of unordered rule pairs that BOTH predict different actions on at least one variant AND predict different answers to the probe (`metPairs / totalPairs` in `[0, 1]`, falling back to `openProbeScore` when `< 2` plausible rules exist). Rising gate: `0.45 + 0.15k` (`0.45`, `0.60`, `0.75`), `k < 3`.
- **Design risks found:**
  1. **Exact Study 1 reuse requirement:** Study 2 must reuse Study 1's Arm C **unchanged** so comparisons share a frozen anchor.
     - **Mitigation:** `policies.mjs` delegates `hypothesis_discrimination` directly to the exact same `computeHypothesisDiscriminationScores` and `0.45 + 0.15k` gate used in Study 1. Automated tests assert byte-for-byte identical selector output.
  2. **Discrete pair-score ties:** With 3 rules (`3` unordered pairs), scores take discrete values `{0, 0.3333, 0.6667, 1.0}`, so multiple probes can tie at `1.0`.
     - **Mitigation:** Keep deterministic tie-breaking preferring `objective === 'hypothesis'` first, then original menu index, and log all pair judgments (`actionDiffers`, `differingVariants`, `answerDiffers`, `met`) for inspection.

### 1.3 Expertise / Critical Decision Method (`expertise`)
- **Protocol definition:** Rate `consequenceScore` (`0–2`) and `noviceMissLikelihood` (`0–2`) on a fixed rubric, compute `(consequence + novice_miss) / 4` in `{0, 0.25, 0.50, 0.75, 1.0}`, and prefer the open CDM probe (`objective === 'expertise'`) asking about overlooked cues, exceptions, or rejected alternatives — explicitly permitting expert answers outside the observer's proposed rules.
- **Design risks found:**
  1. **Rubric ceiling saturation (high risk):** Coarse `0–2` rubrics easily saturate at `(2, 2) -> 1.0` on nearly every substantive procurement record (`OP-17`, `ACK-82`, `ST-2`, `RS-2`, `#kind`), causing Expertise to spend all 3 questions on the first 3 eligible steps.
     - **Mitigation:**
       - Anchor both `0–2` scales explicitly in the scoring prompt:
         - `consequenceScore`: `0` = reversible lookup with no commitment impact; `1` = narrows options or verifies one parameter; `2` = directly governs a binding commitment, cost, reservation conflict, or approval boundary.
         - `noviceMissLikelihood`: `0` = explicit in ticket/header; `1` = requires cross-checking two records; `2` = deceptive surface cue (e.g., "Confirmed" header masking split/dispatch, on-hand count masking reservations, local PDF masking pending central activation, superseded draft).
       - Use a slightly steeper default rising gate (`0.50 + 0.15k` -> `0.50, 0.65, 0.80`) so spending the 3rd question requires a strict `(2, 2) = 1.0` rating, and log `saturatedStepsCount` per trace for dev calibration.
  2. **Probe collapse with Hypothesis Discrimination:** If the `expertise` probe is phrased as a yes/no counterfactual variant, it becomes redundant with `hypothesis_discrimination`.
     - **Mitigation:** Strictly separate probe selection by objective (`objective === 'expertise'`) and enforce open CDM phrasing (cues, exceptions, rejected alternatives) in the shared menu schema.

### 1.4 Transfer / Prediction-Oriented Active Learning (`transfer`)
- **Protocol definition:** Over a fixed small bank of representative **training-split** practice cases with explicit workflow weights $w(p_m)$ summing to 1:
  - Normalize candidate rule priors $\pi(r_k)$ from rule confidences.
  - Before asking, disagreement on practice case $p_m$ is $D_{\text{before}}(p_m) = 1 - \max_a \sum_{r_k : a(r_k, p_m) = a} \pi(r_k)$.
  - For probe $q$, group rules by predicted answer $y = \hat{y}(q, r_k)$ with prior $P(y \mid q) = \sum_{r_k \in R_y} \pi(r_k)$, renormalize $\pi_y(r_k) = \pi(r_k) / P(y \mid q)$, and compute post-answer disagreement $D_{\text{after}}(p_m \mid q, y)$.
  - Expected Disagreement Reduction:
    $$\text{EDR}(q) = \sum_{m} w(p_m) \left[ D_{\text{before}}(p_m) - \sum_{y} P(y \mid q)\, D_{\text{after}}(p_m \mid q, y) \right]$$
- **Design risks found:**
  1. **Critical scale mismatch if sharing raw thresholds:** With $K = 3$ candidate rules, $D_{\text{before}}(p_m) \le 1 - 1/3 = 0.6667$ (and with $K = 2$ rules, $\le 0.50$). By concavity, $\text{EDR}(q) \in [0, 1 - 1/K]$. If Transfer used Hypothesis Discrimination's raw rising gate (`0.45, 0.60, 0.75`), it would be **mathematically impossible** for Transfer to ever ask a 3rd question (`0.75 > 0.6667`)!
     - **Mitigation:** Compute and log BOTH exact raw `expectedDisagreementReduction` (`EDR`) AND `relativeDisagreementReduction` (`EDR / weightedBeforeDisagreement`), and give Transfer its own explicitly documented raw-EDR rising threshold (`0.15 + 0.10k` -> `0.15, 0.25, 0.35`, calibratable on dev traces).
  2. **Held-out test leakage through the practice bank:** Including any held-out test family or sealed variant in Transfer's practice bank would silently leak test distribution into question selection.
     - **Mitigation:** Enforce a hard runtime guard `validatePracticeBank(bank, forbiddenTestIds)` requiring every practice case to declare `split: 'train'` (rejecting `'test'`, `'sealed'`, `'eval'`, or any ID in `forbiddenTestIds`), normalizing explicit per-workflow weights (`D`, `S1`, `A1`), and hashing the bank (`practiceBankHash`) into every selector log entry.
  3. **Extra token cost for practice-case rule predictions:** Enumerating `rule x practiceCase` predictions on every eligible step adds prompt/output tokens.
     - **Mitigation:** Keep the practice bank compact (e.g., 6–9 representative training cases: 2–3 per workflow across `D`, `S1`, `A1`), batch predictions into the same single structured scoring call per opportunity, and log Transfer's incremental token/USD cost separately per Section 09.

---

## 2. Cross-Policy Fairness & Confound Audit

| Safeguard | Status across all 4 policies | Why it matters |
|---|---|---|
| Identical immutable recordings & causal prefix (`getObserverPrefix`) | Enforced | Eliminates demonstration variance and future leakage. |
| Identical public eligibility filter (`classifyOpportunity`) | Enforced | Prevents one policy from seeing different step opportunities. |
| Common 4-probe menu (`uncertainty`, `hypothesis`, `expertise`, `transfer`) | Enforced | Ensures wording differences reflect policy objective, not prompt luck. |
| Hard budget (`k < 3`, max 1/step, never force final question) | Enforced | Keeps maximum annotation budget identical. |
| Strict answer-blindness (selector never reads Arm B/C answers) | Enforced | Preserves valid Arm B vs. Arm C matching within every policy. |
| Cross-step probe deduplication | Enforced | Prevents burning budget on repeated paraphrases. |
| Mean question-count calibration (`thresholdSchedule`) | **Calibrate on dev traces** | Prevents conflating *how many* questions were asked with *which* questions were asked. |
| Equal-count wording-only diagnostic (`fixedStep` / `wordingOnly`) | Supported | Separates **timing** effect from **question wording** effect (Section 06). |

---

## 3. Open Calibration Decisions for Rana (Before Freezing Study 2)

1. **Threshold calibration target:** On the 12 development traces, calibrate each policy's `(baseThreshold, thresholdStep)` so mean questions per trace fall within a tight band (e.g., `1.8 ± 0.3` questions/trace), OR explicitly decide to interpret uncapped count differences as part of whole-policy effectiveness (per Section 06).
2. **Transfer practice-bank size & weights:** Confirm starting with 6 training-only practice cases (2 each for `D`, `S1`, `A1`) with equal workflow weights (`1/3`, `1/3`, `1/3`), and freeze the `practiceBankHash` before running Study 2.
3. **Budget priority if funding is constrained:** Per Section 06, `hypothesis_discrimination` vs. `transfer` is the primary Study 2 contrast; if budget covers only one challenger beyond Study 1 Arm C, run `transfer` first, then `expertise` and `uncertainty`.
4. **Fresh sealed test check:** If inspecting Study 1 results informs any Study 2 prompt/threshold adjustments, generate a fresh sealed test split and re-evaluate Study 1 Arm C alongside the Study 2 challengers on that fresh split.
