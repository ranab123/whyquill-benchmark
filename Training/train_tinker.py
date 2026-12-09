#!/usr/bin/env python3
"""
Tinker LoRA SFT runner and sampler for Alder House procurement agents.

Consumes JSONL files emitted by `Training/loader.mjs` (Arms A, B, or C), verifies
strict zero-weight prompt masking and next-token alignment, trains a LoRA adapter
via Tinker's `ServiceClient` / `TrainingClient`, saves sampler weights, and
optionally runs a greedy JSON-validity sampling check.

Examples:
  # Offline $0.00 tokenization & mask verification:
  Training/.venv/bin/python Training/train_tinker.py \
    --dataset Training/pilot-6trace-tinker-v2/tinker-armC.jsonl \
    --model Qwen/Qwen3.5-4B \
    --out Training/dress-rehearsal-armC-seed42 \
    --dry-run

  # Live LoRA training + 4-step sampling check:
  Training/.venv/bin/python Training/train_tinker.py \
    --dataset Training/pilot-6trace-tinker-v2/tinker-armC.jsonl \
    --model Qwen/Qwen3.5-4B \
    --seed 42 --rank 16 --lr 1e-4 --epochs 2 --batch-size 8 \
    --sample-check 4 \
    --out Training/dress-rehearsal-armC-seed42
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np


QWEN35_NO_THINK_SUFFIX = "<think>\n\n</think>\n\n"


@dataclass
class TokenizedExample:
    example_id: str
    arm: str
    session_id: str
    step: int
    annotated: bool
    example_weight: float
    prompt_ids: List[int]
    target_ids: List[int]
    expected_target_text: str
    expected_target_obj: Dict[str, Any]
    enabled_controls: List[int]

    @property
    def total_tokens(self) -> int:
        return len(self.prompt_ids) + len(self.target_ids)


def read_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as f:
        for line_no, raw in enumerate(f, start=1):
            line = raw.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid JSON at {path}:{line_no}: {exc}") from exc
    return rows


def render_prompt_and_target(
    row: Dict[str, Any],
    *,
    use_no_think_prefix: bool,
) -> Tuple[str, str]:
    """
    Build exact ChatML prompt and assistant target text from a `loader.mjs` row.

    For Qwen3.5 hybrid thinking models (`use_no_think_prefix=True`), the prompt ends
    with `<|im_start|>assistant\n<think>\n\n</think>\n\n` (matching Qwen3.5's official
    `enable_thinking=False` chat template), with loss_weight = 0 on the entire prompt.
    """
    msgs = row.get("messages")
    if not isinstance(msgs, list) or len(msgs) != 3:
        raise ValueError(f"Example {row.get('exampleId')} must have exactly 3 messages")
    sys_msg, usr_msg, asst_msg = msgs
    if (
        sys_msg.get("role") != "system"
        or usr_msg.get("role") != "user"
        or asst_msg.get("role") != "assistant"
    ):
        raise ValueError(f"Example {row.get('exampleId')} has invalid message roles")
    if sys_msg.get("loss_weight") != 0 or usr_msg.get("loss_weight") != 0:
        raise ValueError(f"Example {row.get('exampleId')} prompt loss_weight must be 0")
    if float(asst_msg.get("loss_weight", 0)) <= 0:
        raise ValueError(f"Example {row.get('exampleId')} assistant loss_weight must be > 0")

    prompt_text = (
        f"<|im_start|>system\n{sys_msg['content']}<|im_end|>\n"
        f"<|im_start|>user\n{usr_msg['content']}<|im_end|>\n"
        f"<|im_start|>assistant\n"
    )
    if use_no_think_prefix:
        prompt_text += QWEN35_NO_THINK_SUFFIX

    target_text = str(asst_msg["content"])
    return prompt_text, target_text


def extract_enabled_controls(row: Dict[str, Any]) -> List[int]:
    try:
        user_payload = json.loads(row["messages"][1]["content"])
        controls = user_payload.get("controls", [])
        return [
            int(c["control"])
            for c in controls
            if isinstance(c, dict) and not c.get("disabled", False) and "control" in c
        ]
    except Exception:
        return []


def tokenize_dataset(
    rows: Sequence[Dict[str, Any]],
    tokenizer: Any,
    *,
    use_no_think_prefix: bool,
    max_tokens: int,
) -> List[TokenizedExample]:
    eos_id = tokenizer.eos_token_id
    if eos_id is None:
        raise ValueError("Tokenizer has no eos_token_id")

    examples: List[TokenizedExample] = []
    overflows: List[str] = []

    for row in rows:
        prompt_text, target_text = render_prompt_and_target(
            row, use_no_think_prefix=use_no_think_prefix
        )
        prompt_ids = tokenizer.encode(prompt_text, add_special_tokens=False)
        target_body_ids = tokenizer.encode(target_text, add_special_tokens=False)
        target_ids = target_body_ids + [int(eos_id)]

        if not prompt_ids or not target_body_ids:
            raise ValueError(f"Empty tokenization for example {row.get('exampleId')}")

        total_len = len(prompt_ids) + len(target_ids)
        if total_len > max_tokens:
            overflows.append(f"{row.get('exampleId')}: {total_len} > {max_tokens}")

        example_weight = float(row.get("exampleWeight", 1.0))
        if not math.isfinite(example_weight) or example_weight <= 0:
            raise ValueError(
                f"Invalid exampleWeight {example_weight} on {row.get('exampleId')}"
            )

        expected_obj = json.loads(target_text)
        examples.append(
            TokenizedExample(
                example_id=str(row["exampleId"]),
                arm=str(row.get("arm", "?")),
                session_id=str(row.get("sessionId", "?")),
                step=int(row.get("step", -1)),
                annotated=bool(row.get("annotated", False)),
                example_weight=example_weight,
                prompt_ids=prompt_ids,
                target_ids=target_ids,
                expected_target_text=target_text,
                expected_target_obj=expected_obj,
                enabled_controls=extract_enabled_controls(row),
            )
        )

    if overflows:
        raise ValueError(
            f"{len(overflows)} example(s) exceed --max-tokens={max_tokens}: "
            + ", ".join(overflows[:5])
        )
    return examples


def build_shifted_arrays(
    ex: TokenizedExample,
    *,
    loss_norm: str,
    batch_denom: float,
) -> Tuple[List[int], np.ndarray, np.ndarray, np.ndarray]:
    """
    Create next-token shifted arrays for causal LM cross-entropy.

    Full sequence: tokens = prompt_ids + target_ids (length N).
      input_tokens  = tokens[:-1]   (length N - 1)
      target_tokens = tokens[1:]    (length N - 1)
      target_mask   = [0]*(len(prompt)-1) + [1]*len(target)
    """
    n_prompt = len(ex.prompt_ids)
    n_target = len(ex.target_ids)
    full_tokens = ex.prompt_ids + ex.target_ids

    input_tokens = full_tokens[:-1]
    target_tokens = np.asarray(full_tokens[1:], dtype=np.int64)

    mask = np.zeros(len(input_tokens), dtype=np.float32)
    # Index (n_prompt - 1) predicts target_ids[0] from prompt_ids[-1].
    mask[n_prompt - 1 :] = 1.0

    # Strict alignment invariant checks:
    if int(mask.sum()) != n_target:
        raise AssertionError(
            f"Mask count mismatch on {ex.example_id}: {int(mask.sum())} != {n_target}"
        )
    if int(mask[: n_prompt - 1].sum()) != 0:
        raise AssertionError(f"Non-zero prompt weight leak on {ex.example_id}")
    if int(target_tokens[n_prompt - 1]) != ex.target_ids[0]:
        raise AssertionError(f"Shift alignment bug on {ex.example_id}")
    if int(target_tokens[-1]) != ex.target_ids[-1]:
        raise AssertionError(f"EOS alignment bug on {ex.example_id}")

    if loss_norm == "per_example":
        # Each example's weights sum to example_weight / batch_size.
        per_tok_w = ex.example_weight / float(n_target * batch_denom)
    elif loss_norm == "per_token":
        # Each target token gets example_weight / total_batch_target_tokens.
        per_tok_w = ex.example_weight / float(batch_denom)
    else:
        raise ValueError(f"Unsupported loss_norm: {loss_norm}")

    weights = mask * np.float32(per_tok_w)
    return input_tokens, target_tokens, weights, mask


def cosine_lr(
    step_idx: int,
    total_steps: int,
    peak_lr: float,
    warmup_ratio: float,
    min_lr_ratio: float,
) -> float:
    if total_steps <= 1:
        return peak_lr
    warmup_steps = max(1, int(round(total_steps * warmup_ratio)))
    if step_idx < warmup_steps:
        return peak_lr * float(step_idx + 1) / float(warmup_steps)
    progress = float(step_idx - warmup_steps) / float(max(1, total_steps - warmup_steps))
    progress = min(1.0, max(0.0, progress))
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return peak_lr * (min_lr_ratio + (1.0 - min_lr_ratio) * cosine)


def summarize_dataset(examples: Sequence[TokenizedExample], epochs: int) -> Dict[str, Any]:
    prompt_lens = [len(e.prompt_ids) for e in examples]
    target_lens = [len(e.target_ids) for e in examples]
    total_lens = [e.total_tokens for e in examples]
    ann_examples = [e for e in examples if e.annotated]
    unann_examples = [e for e in examples if not e.annotated]
    return {
        "num_examples": len(examples),
        "annotated_examples": len(ann_examples),
        "unannotated_examples": len(unann_examples),
        "arms": sorted({e.arm for e in examples}),
        "sessions": sorted({e.session_id for e in examples}),
        "prompt_tokens_sum_1ep": int(sum(prompt_lens)),
        "target_tokens_sum_1ep": int(sum(target_lens)),
        "total_tokens_sum_1ep": int(sum(total_lens)),
        "total_tokens_all_epochs": int(sum(total_lens) * epochs),
        "max_example_tokens": int(max(total_lens)) if total_lens else 0,
        "min_example_tokens": int(min(total_lens)) if total_lens else 0,
        "median_example_tokens": int(np.median(total_lens)) if total_lens else 0,
        "mean_target_tokens_annotated": (
            round(float(np.mean([len(e.target_ids) for e in ann_examples])), 2)
            if ann_examples
            else 0.0
        ),
        "mean_target_tokens_unannotated": (
            round(float(np.mean([len(e.target_ids) for e in unann_examples])), 2)
            if unann_examples
            else 0.0
        ),
    }


def select_sample_check_examples(
    examples: Sequence[TokenizedExample], count: int
) -> List[TokenizedExample]:
    if count <= 0:
        return []
    ann = [e for e in examples if e.annotated]
    unann = [e for e in examples if not e.annotated]
    n_ann = min(len(ann), max(1, count // 2)) if ann else 0
    n_unann = min(len(unann), count - n_ann)
    chosen: List[TokenizedExample] = []
    if n_ann > 0:
        step = max(1, len(ann) // n_ann)
        chosen.extend(ann[::step][:n_ann])
    if n_unann > 0:
        step = max(1, len(unann) // n_unann)
        chosen.extend(unann[::step][:n_unann])
    return chosen[:count]


def run_sample_check(
    sampling_client: Any,
    tokenizer: Any,
    examples: Sequence[TokenizedExample],
    *,
    max_new_tokens: int = 160,
) -> Dict[str, Any]:
    import tinker

    eos_id = int(tokenizer.eos_token_id)
    params = tinker.SamplingParams(
        max_tokens=max_new_tokens,
        temperature=0.0,
        stop=[eos_id],
    )

    futures = []
    for ex in examples:
        prompt_input = tinker.ModelInput.from_ints(ex.prompt_ids)
        futures.append((ex, sampling_client.sample(prompt_input, 1, params)))

    results = []
    valid_json_count = 0
    exact_control_count = 0
    exact_action_count = 0
    valid_enabled_control_count = 0
    think_leak_count = 0
    note_present_on_annotated = 0
    annotated_total = 0

    for ex, fut in futures:
        resp = fut.result()
        seq = resp.sequences[0]
        raw_tokens = list(seq.tokens)
        # Strip trailing EOS if present
        if raw_tokens and raw_tokens[-1] == eos_id:
            raw_tokens = raw_tokens[:-1]
        decoded = tokenizer.decode(raw_tokens, skip_special_tokens=False).strip()
        has_think_leak = "<think>" in decoded or "</think>" in decoded
        if has_think_leak:
            think_leak_count += 1

        parsed: Optional[Dict[str, Any]] = None
        parse_error: Optional[str] = None
        try:
            obj = json.loads(decoded)
            if isinstance(obj, dict):
                parsed = obj
                valid_json_count += 1
            else:
                parse_error = f"Expected JSON object, got {type(obj).__name__}"
        except Exception as exc:
            parse_error = str(exc)

        control_match = False
        action_match = False
        enabled_valid = False
        has_note = False
        if parsed is not None:
            pred_ctrl = parsed.get("control")
            pred_val = parsed.get("value", "")
            exp_ctrl = ex.expected_target_obj.get("control")
            exp_val = ex.expected_target_obj.get("value", "")
            control_match = pred_ctrl == exp_ctrl
            action_match = control_match and str(pred_val) == str(exp_val)
            enabled_valid = isinstance(pred_ctrl, int) and pred_ctrl in ex.enabled_controls
            has_note = isinstance(parsed.get("note"), str) and len(parsed["note"].strip()) > 0
            if control_match:
                exact_control_count += 1
            if action_match:
                exact_action_count += 1
            if enabled_valid:
                valid_enabled_control_count += 1

        if ex.annotated:
            annotated_total += 1
            if has_note:
                note_present_on_annotated += 1

        results.append(
            {
                "exampleId": ex.example_id,
                "sessionId": ex.session_id,
                "step": ex.step,
                "annotated": ex.annotated,
                "expected": ex.expected_target_obj,
                "predictedRaw": decoded,
                "predicted": parsed,
                "parseError": parse_error,
                "hasThinkLeak": has_think_leak,
                "controlMatch": control_match,
                "actionMatch": action_match,
                "enabledControlValid": enabled_valid,
                "generatedTokens": len(seq.tokens),
                "promptCacheHitTokens": getattr(resp, "prompt_cache_hit_tokens", 0),
            }
        )

    return {
        "total": len(examples),
        "validJson": valid_json_count,
        "validEnabledControl": valid_enabled_control_count,
        "exactControlMatch": exact_control_count,
        "exactActionMatch": exact_action_count,
        "thinkLeakCount": think_leak_count,
        "annotatedTotal": annotated_total,
        "notePresentOnAnnotated": note_present_on_annotated,
        "samples": results,
    }


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Tinker LoRA SFT runner for Alder House")
    p.add_argument("--dataset", required=True, help="Path to tinker-arm{A,B,C}.jsonl")
    p.add_argument("--model", default="Qwen/Qwen3.5-4B", help="Tinker base model ID")
    p.add_argument("--out", required=True, help="Output directory for logs & reports")
    p.add_argument("--rank", type=int, default=16, help="LoRA rank")
    p.add_argument("--seed", type=int, default=42, help="Random seed (LoRA init + shuffle)")
    p.add_argument("--lr", type=float, default=1e-4, help="Peak learning rate")
    p.add_argument("--min-lr-ratio", type=float, default=0.1, help="Cosine floor ratio")
    p.add_argument("--warmup-ratio", type=float, default=0.05, help="Linear warmup fraction")
    p.add_argument("--epochs", type=int, default=2, help="Training epochs")
    p.add_argument("--batch-size", type=int, default=8, help="Examples per optimizer step")
    p.add_argument("--max-tokens", type=int, default=8192, help="Max total tokens per example")
    p.add_argument(
        "--max-train-tokens",
        type=int,
        default=2_000_000,
        help="Hard safety cap on total tokenized tokens across all epochs",
    )
    p.add_argument(
        "--loss-norm",
        choices=["per_example", "per_token"],
        default="per_example",
        help="Loss normalization mode",
    )
    p.add_argument("--weight-decay", type=float, default=0.01, help="AdamW weight decay")
    p.add_argument("--grad-clip", type=float, default=1.0, help="Gradient clip norm")
    p.add_argument(
        "--no-think-prefix",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Append Qwen3.5 <think>\\n\\n</think>\\n\\n to prompt (default: auto for Qwen3.5)",
    )
    p.add_argument("--checkpoint-name", default=None, help="Sampler checkpoint name")
    p.add_argument(
        "--sample-check",
        type=int,
        default=4,
        help="Number of examples to greedily sample post-training (0 to skip)",
    )
    p.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify tokenization, masks, shift alignment, and token cap offline ($0.00)",
    )
    return p.parse_args()


def main() -> None:
    args = parse_args()
    dataset_path = Path(args.dataset).resolve()
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    use_no_think = (
        args.no_think_prefix
        if args.no_think_prefix is not None
        else ("Qwen3.5" in args.model or "Qwen3-" in args.model)
    )

    rows = read_jsonl(dataset_path)
    if not rows:
        raise ValueError(f"Dataset {dataset_path} is empty")

    if args.dry_run:
        from transformers import AutoTokenizer

        tokenizer = AutoTokenizer.from_pretrained(
            args.model.split(":")[0], fast=True, local_files_only=True
        )
        examples = tokenize_dataset(
            rows,
            tokenizer,
            use_no_think_prefix=use_no_think,
            max_tokens=args.max_tokens,
        )
        stats = summarize_dataset(examples, args.epochs)
        if stats["total_tokens_all_epochs"] > args.max_train_tokens:
            raise ValueError(
                f"Total training tokens {stats['total_tokens_all_epochs']} exceeds "
                f"--max-train-tokens={args.max_train_tokens}"
            )

        # Verify shifted Datum construction on every single example
        import tinker

        total_weight_sum = 0.0
        for ex in examples:
            inp, tgt, w, mask = build_shifted_arrays(
                ex,
                loss_norm=args.loss_norm,
                batch_denom=float(args.batch_size)
                if args.loss_norm == "per_example"
                else float(len(ex.target_ids)),
            )
            datum = tinker.Datum(
                model_input=tinker.ModelInput.from_ints(inp),
                loss_fn_inputs={
                    "target_tokens": tinker.TensorData.from_numpy(tgt),
                    "weights": tinker.TensorData.from_numpy(w),
                },
            )
            assert datum.model_input.length == len(inp)
            assert datum.loss_fn_inputs["target_tokens"].shape == [len(inp)]
            assert datum.loss_fn_inputs["weights"].shape == [len(inp)]
            total_weight_sum += float(w.sum())

        steps_per_epoch = math.ceil(len(examples) / args.batch_size)
        total_steps = steps_per_epoch * args.epochs
        sample_ex = examples[0]
        ann_ex = next((e for e in examples if e.annotated), None)

        report = {
            "mode": "dry_run",
            "verified": True,
            "dataset": str(dataset_path),
            "model": args.model,
            "useNoThinkPrefix": use_no_think,
            "eosToken": tokenizer.eos_token,
            "eosTokenId": tokenizer.eos_token_id,
            "lossNorm": args.loss_norm,
            "epochs": args.epochs,
            "batchSize": args.batch_size,
            "stepsPerEpoch": steps_per_epoch,
            "totalOptimizerSteps": total_steps,
            "maxTrainTokensCap": args.max_train_tokens,
            "datasetStats": stats,
            "spotChecks": {
                "firstExamplePromptTail": tokenizer.decode(sample_ex.prompt_ids[-12:]),
                "firstExampleTargetDecoded": tokenizer.decode(sample_ex.target_ids),
                "annotatedExampleTargetDecoded": (
                    tokenizer.decode(ann_ex.target_ids) if ann_ex else None
                ),
            },
        }
        report_path = out_dir / "dry-run-report.json"
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return

    # --- LIVE TINKER TRAINING ---
    if not os.environ.get("TINKER_API_KEY"):
        raise RuntimeError("TINKER_API_KEY environment variable is not set")

    import tinker

    t0 = time.time()
    service_client = tinker.ServiceClient()
    training_client = service_client.create_lora_training_client(
        base_model=args.model,
        rank=args.rank,
        seed=args.seed,
        train_mlp=True,
        train_attn=True,
        train_unembed=True,
        user_metadata={
            "project": "alder-house-procurement",
            "dataset": dataset_path.name,
            "seed": str(args.seed),
        },
    ).result()

    tokenizer = training_client.get_tokenizer()
    examples = tokenize_dataset(
        rows,
        tokenizer,
        use_no_think_prefix=use_no_think,
        max_tokens=args.max_tokens,
    )
    stats = summarize_dataset(examples, args.epochs)
    if stats["total_tokens_all_epochs"] > args.max_train_tokens:
        raise ValueError(
            f"Safety cap exceeded: {stats['total_tokens_all_epochs']} > {args.max_train_tokens}"
        )

    rng = random.Random(args.seed)
    steps_per_epoch = math.ceil(len(examples) / args.batch_size)
    total_steps = steps_per_epoch * args.epochs

    loss_log_path = out_dir / "loss-curve.jsonl"
    loss_records: List[Dict[str, Any]] = []
    global_step = 0
    total_billed_tokens = 0

    print(
        f"[train_tinker] model={args.model} rank={args.rank} seed={args.seed} "
        f"examples={len(examples)} epochs={args.epochs} total_steps={total_steps} "
        f"est_tokens={stats['total_tokens_all_epochs']:,}",
        flush=True,
    )

    with loss_log_path.open("w", encoding="utf-8") as log_f:
        for epoch in range(1, args.epochs + 1):
            order = list(range(len(examples)))
            rng.shuffle(order)

            for batch_start in range(0, len(order), args.batch_size):
                step_t0 = time.time()
                batch_indices = order[batch_start : batch_start + args.batch_size]
                batch_examples = [examples[i] for i in batch_indices]

                if args.loss_norm == "per_example":
                    batch_denom = float(sum(e.example_weight for e in batch_examples))
                else:
                    batch_denom = float(
                        sum(len(e.target_ids) * e.example_weight for e in batch_examples)
                    )

                datums: List[Any] = []
                batch_masks: List[np.ndarray] = []
                batch_weights: List[np.ndarray] = []
                batch_tokens = 0

                for ex in batch_examples:
                    inp, tgt, w, mask = build_shifted_arrays(
                        ex, loss_norm=args.loss_norm, batch_denom=batch_denom
                    )
                    datums.append(
                        tinker.Datum(
                            model_input=tinker.ModelInput.from_ints(inp),
                            loss_fn_inputs={
                                "target_tokens": tinker.TensorData.from_numpy(tgt),
                                "weights": tinker.TensorData.from_numpy(w),
                            },
                        )
                    )
                    batch_masks.append(mask)
                    batch_weights.append(w)
                    batch_tokens += ex.total_tokens

                lr = cosine_lr(
                    global_step,
                    total_steps,
                    args.lr,
                    args.warmup_ratio,
                    args.min_lr_ratio,
                )

                # Pipeline forward_backward + optim_step on the same clock cycle
                fwdbwd_future = training_client.forward_backward(
                    datums, loss_fn="cross_entropy"
                )
                optim_future = training_client.optim_step(
                    tinker.AdamParams(
                        learning_rate=lr,
                        weight_decay=args.weight_decay,
                        grad_clip_norm=args.grad_clip,
                    )
                )

                fwdbwd_res = fwdbwd_future.result()
                optim_res = optim_future.result()

                # Compute exact weighted loss and unweighted per-token NLL splits
                weighted_loss = 0.0
                example_nlls: List[float] = []
                ann_nlls: List[float] = []
                unann_nlls: List[float] = []

                for ex, out, mask, w in zip(
                    batch_examples, fwdbwd_res.loss_fn_outputs, batch_masks, batch_weights
                ):
                    lp = out["logprobs"].to_numpy().astype(np.float64)
                    weighted_loss += float(-np.sum(lp * w.astype(np.float64)))
                    target_lp = lp[mask > 0.5]
                    ex_nll = float(-np.mean(target_lp)) if target_lp.size else 0.0
                    example_nlls.append(ex_nll)
                    if ex.annotated:
                        ann_nlls.append(ex_nll)
                    else:
                        unann_nlls.append(ex_nll)

                global_step += 1
                total_billed_tokens += batch_tokens
                step_dt = time.time() - step_t0

                rec = {
                    "step": global_step,
                    "epoch": epoch,
                    "lr": round(lr, 8),
                    "batchSize": len(batch_examples),
                    "batchTokens": batch_tokens,
                    "weightedLoss": round(weighted_loss, 6),
                    "meanExampleNll": round(float(np.mean(example_nlls)), 6),
                    "annotatedNll": round(float(np.mean(ann_nlls)), 6) if ann_nlls else None,
                    "unannotatedNll": round(float(np.mean(unann_nlls)), 6)
                    if unann_nlls
                    else None,
                    "serverMetrics": dict(fwdbwd_res.metrics or {}),
                    "optimMetrics": dict(optim_res.metrics or {}),
                    "elapsedSec": round(step_dt, 2),
                }
                loss_records.append(rec)
                log_f.write(json.dumps(rec) + "\n")
                log_f.flush()

                ann_str = f"{rec['annotatedNll']:.4f}" if rec["annotatedNll"] is not None else "-"
                unann_str = (
                    f"{rec['unannotatedNll']:.4f}" if rec["unannotatedNll"] is not None else "-"
                )
                print(
                    f"  step {global_step:02d}/{total_steps:02d} (ep {epoch}) "
                    f"lr={lr:.2e} loss={rec['weightedLoss']:.4f} "
                    f"nll={rec['meanExampleNll']:.4f} (ann={ann_str}, act={unann_str}) "
                    f"toks={batch_tokens:,} ({step_dt:.1f}s)",
                    flush=True,
                )

    arm_tag = stats["arms"][0] if len(stats["arms"]) == 1 else "mix"
    ckpt_name = (
        args.checkpoint_name
        or f"alder-arm{arm_tag}-s{args.seed}-{int(time.time())}"
    )
    save_res = training_client.save_weights_for_sampler(
        name=ckpt_name,
        user_metadata={
            "project": "alder-house-procurement",
            "arm": arm_tag,
            "seed": str(args.seed),
            "dataset": dataset_path.name,
        },
    ).result()
    checkpoint_path = save_res.path
    print(f"[train_tinker] saved sampler weights: {checkpoint_path}", flush=True)

    sample_check_report: Optional[Dict[str, Any]] = None
    if args.sample_check > 0:
        sampling_client = service_client.create_sampling_client(
            model_path=checkpoint_path
        ).result()
        check_examples = select_sample_check_examples(examples, args.sample_check)
        sample_check_report = run_sample_check(
            sampling_client, tokenizer, check_examples
        )
        (out_dir / "sample-check.json").write_text(
            json.dumps(sample_check_report, indent=2) + "\n", encoding="utf-8"
        )
        print(
            f"[train_tinker] sample-check ({sample_check_report['total']}): "
            f"validJson={sample_check_report['validJson']}/{sample_check_report['total']} "
            f"exactAction={sample_check_report['exactActionMatch']}/{sample_check_report['total']} "
            f"thinkLeaks={sample_check_report['thinkLeakCount']}",
            flush=True,
        )

    total_dt = time.time() - t0
    final_report = {
        "mode": "live_train",
        "dataset": str(dataset_path),
        "model": args.model,
        "checkpointName": ckpt_name,
        "checkpointPath": checkpoint_path,
        "useNoThinkPrefix": use_no_think,
        "hyperparameters": {
            "rank": args.rank,
            "seed": args.seed,
            "lr": args.lr,
            "minLrRatio": args.min_lr_ratio,
            "warmupRatio": args.warmup_ratio,
            "epochs": args.epochs,
            "batchSize": args.batch_size,
            "lossNorm": args.loss_norm,
            "weightDecay": args.weight_decay,
            "gradClip": args.grad_clip,
            "maxTokens": args.max_tokens,
        },
        "datasetStats": stats,
        "trainingSummary": {
            "totalSteps": global_step,
            "totalBilledTokens": total_billed_tokens,
            "initialWeightedLoss": loss_records[0]["weightedLoss"],
            "finalWeightedLoss": loss_records[-1]["weightedLoss"],
            "initialMeanNll": loss_records[0]["meanExampleNll"],
            "finalMeanNll": loss_records[-1]["meanExampleNll"],
            "epoch1MeanNll": round(
                float(
                    np.mean(
                        [r["meanExampleNll"] for r in loss_records if r["epoch"] == 1]
                    )
                ),
                6,
            ),
            "epoch2MeanNll": round(
                float(
                    np.mean(
                        [r["meanExampleNll"] for r in loss_records if r["epoch"] == 2]
                    )
                ),
                6,
            )
            if args.epochs >= 2
            else None,
            "totalWallSec": round(total_dt, 2),
        },
        "sampleCheckSummary": (
            {k: v for k, v in sample_check_report.items() if k != "samples"}
            if sample_check_report
            else None
        ),
    }
    (out_dir / "train-report.json").write_text(
        json.dumps(final_report, indent=2) + "\n", encoding="utf-8"
    )
    print(f"[train_tinker] complete in {total_dt:.1f}s -> {out_dir / 'train-report.json'}")


if __name__ == "__main__":
    main()
