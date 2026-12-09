# Alder House · Training, Direct-Note Diagnostic & Paired Evaluation

Standalone scaffolding for Study 1 LoRA SFT preparation, pre-training direct-note diagnostics, and paired family-level statistical evaluation (`Research-plan.md` Sections 05, 07, 08, and 09).

## Modules

- **`loader.mjs`**:
  - Loads matched `armA.jsonl`, `armB.jsonl`, and `armC.jsonl` exports from `../Observer/export.mjs`.
  - Renders Qwen3.5 ChatML chunks (`renderTinkerDatum`) enforcing `loss_weight: 0` on all prompt/system/user tokens and `loss_weight: exampleWeight` strictly on assistant target tokens (`action` for Arm A; `note + action` for Arms B & C).
  - Mechanically verifies byte-for-byte cross-arm prompt parity, identical target actions, zero private/grader leaks, and token-length distributions against `maxContextTokens` (default `8192`).
  - Exports Tinker-ready datasets (`exportTinkerDataset`) and matched 6-fit LoRA configs (`buildLoraConfig`: 3 arms × 2 seeds, identical rank/alpha/LR/batch/epochs/per-example loss normalization).
- **`direct-note-diagnostic.mjs`**:
  - Runs the required pre-training direct-note check evaluating the same student across **No Note (`A`)**, **Reconstructed Note (`B`)**, **Expert Note (`C`)**, and optional **Archive-Assisted Note (`B_archive`)** across `d1_d2`, `s1`, and `a1`.
  - Grades structured actions **independently of note quality** via deterministic workflow graders (`../Alder/world.mjs`, `../Workflows/s1-supplier.mjs`, `../Workflows/a1-approval.mjs`), logging input tokens and latency per arm.
  - Strictly offline mock by default (`$0.00`); live OpenRouter student calls require `--live`, `OPENROUTER_API_KEY`, and `--max-usd`.
- **`evaluate.mjs`**:
  - Computes paired Study 1 contrasts (**C vs. B**, **C vs. A**, **B vs. A**) at the **independent decision-family level** (`familyId` / `clusterId`), reporting discordant pair counts, exact two-sided McNemar binomial p-values, deterministic stratified within-workflow paired bootstrap 95% CIs, per-seed results (Seed 1 & Seed 2), equal-weighted 3-workflow (`D`, `S1`, `A1`) macro-averages, per-availability breakdowns, and switch vs. stay / all-variants-correct family rates.
  - Writes `evaluation-report.json` and `evaluation-report.md`.
- **`test.mjs` / `verify.sh`**: `$0.00` offline end-to-end verification suite with zero network calls.

## Commands

```sh
# 1. Full $0.00 offline verification suite (zero network calls)
sh verify.sh

# 2. Convert Observer exports into verified Tinker datasets + matched LoRA config ($0.00)
node loader.mjs --exports ../Observer/exports/session-1 --out ./datasets/pilot

# 3. Run pre-training direct-note diagnostic (offline mock by default; add --live --max-usd 1.00 for OpenRouter)
node direct-note-diagnostic.mjs --out ./diagnostic-out

# 4. Generate paired family-level evaluation report ($0.00)
node evaluate.mjs --predictions ./predictions.jsonl --out ./eval-out
```
