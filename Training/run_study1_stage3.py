#!/usr/bin/env python3
"""
Parallel Tinker LoRA trainer for Study 1 (6 matched fits: Arms A, B, C × Seeds 42, 137).

Runs up to `--concurrency` (default 3) `train_tinker.py` jobs in parallel against
the verified Tinker bundle emitted by Stage 2, resumes cleanly if a run already
completed (`train-report.json` exists with `checkpointPath`), and writes
`stage3-manifest.json` mapping every `(arm, seed)` to its Tinker checkpoint URI.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List

THIS_DIR = Path(__file__).resolve().parent
REPO_ROOT = THIS_DIR.parent
TRAIN_SCRIPT = THIS_DIR / "train_tinker.py"


def run_one_fit(
    *,
    arm: str,
    seed: int,
    dataset_path: Path,
    out_dir: Path,
    model: str,
    rank: int,
    lr: float,
    epochs: int,
    batch_size: int,
    loss_norm: str,
    max_train_tokens: int,
    run_prefix: str,
) -> Dict[str, Any]:
    report_path = out_dir / "train-report.json"
    if report_path.exists():
        existing = json.loads(report_path.read_text(encoding="utf-8"))
        if existing.get("checkpointPath"):
            print(
                f"[stage3] REUSE Arm {arm} seed {seed}: {existing['checkpointPath']}",
                flush=True,
            )
            return {
                "arm": arm,
                "seed": seed,
                "reused": True,
                "ok": True,
                "checkpointPath": existing["checkpointPath"],
                "reportPath": str(report_path),
                "trainingSummary": existing.get("trainingSummary"),
            }

    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / "train.log"
    ckpt_name = f"{run_prefix}-arm{arm}-s{seed}"
    cmd = [
        sys.executable,
        str(TRAIN_SCRIPT),
        "--dataset",
        str(dataset_path),
        "--model",
        model,
        "--seed",
        str(seed),
        "--rank",
        str(rank),
        "--lr",
        str(lr),
        "--epochs",
        str(epochs),
        "--batch-size",
        str(batch_size),
        "--loss-norm",
        loss_norm,
        "--max-train-tokens",
        str(max_train_tokens),
        "--sample-check",
        "4",
        "--checkpoint-name",
        ckpt_name,
        "--out",
        str(out_dir),
    ]
    t0 = time.time()
    print(f"[stage3] START Arm {arm} seed {seed} -> {out_dir}", flush=True)
    with log_path.open("w", encoding="utf-8") as lf:
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), stdout=lf, stderr=subprocess.STDOUT)

    dt = time.time() - t0
    if proc.returncode != 0 or not report_path.exists():
        tail = log_path.read_text(encoding="utf-8", errors="ignore")[-800:]
        print(f"[stage3] FAIL Arm {arm} seed {seed} (rc={proc.returncode}, {dt:.1f}s)", flush=True)
        return {
            "arm": arm,
            "seed": seed,
            "reused": False,
            "ok": False,
            "returncode": proc.returncode,
            "logPath": str(log_path),
            "errorTail": tail,
        }

    rep = json.loads(report_path.read_text(encoding="utf-8"))
    ts = rep.get("trainingSummary", {})
    print(
        f"[stage3] DONE Arm {arm} seed {seed} in {dt:.1f}s | "
        f"toks={ts.get('totalBilledTokens', 0):,} | "
        f"nll {ts.get('initialMeanNll')} -> {ts.get('finalMeanNll')} | "
        f"ckpt={rep.get('checkpointPath')}",
        flush=True,
    )
    return {
        "arm": arm,
        "seed": seed,
        "reused": False,
        "ok": True,
        "checkpointPath": rep.get("checkpointPath"),
        "reportPath": str(report_path),
        "trainingSummary": ts,
        "sampleCheckSummary": rep.get("sampleCheckSummary"),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Parallel Study 1 Tinker LoRA trainer")
    p.add_argument("--tinker-dir", default="Study1/stage2-tinker", help="Directory with tinker-arm{A,B,C}.jsonl")
    p.add_argument("--out", default="Study1/stage3-adapters", help="Output root for adapter reports")
    p.add_argument("--model", default="Qwen/Qwen3.5-4B")
    p.add_argument("--arms", default="A,B,C")
    p.add_argument("--seeds", default="42,137")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--lr", type=float, default=2e-4)
    p.add_argument("--epochs", type=int, default=3)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--loss-norm", default="per_token")
    p.add_argument("--max-train-tokens", type=int, default=5_000_000)
    p.add_argument("--concurrency", type=int, default=3)
    p.add_argument("--run-prefix", default="study1-24t")
    args = p.parse_args()

    tinker_dir = (REPO_ROOT / args.tinker_dir).resolve()
    out_root = (REPO_ROOT / args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    arms = [a.strip().upper() for a in args.arms.split(",") if a.strip()]
    seeds = [int(s.strip()) for s in args.seeds.split(",") if s.strip()]

    # Order by seed first so Wave 1 completes a full matched A/B/C comparison for seed 42!
    jobs: List[Dict[str, Any]] = []
    for seed in seeds:
        for arm in arms:
            ds = tinker_dir / f"tinker-arm{arm}.jsonl"
            if not ds.exists():
                raise FileNotFoundError(f"Missing dataset {ds}")
            jobs.append(
                {
                    "arm": arm,
                    "seed": seed,
                    "dataset_path": ds,
                    "out_dir": out_root / f"arm{arm}_seed{seed}",
                }
            )

    print(
        f"[stage3] Launching {len(jobs)} LoRA fits (concurrency={args.concurrency}, "
        f"model={args.model}, rank={args.rank}, lr={args.lr}, epochs={args.epochs}, norm={args.loss_norm})",
        flush=True,
    )

    results: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        fut_map = {
            ex.submit(
                run_one_fit,
                arm=j["arm"],
                seed=j["seed"],
                dataset_path=j["dataset_path"],
                out_dir=j["out_dir"],
                model=args.model,
                rank=args.rank,
                lr=args.lr,
                epochs=args.epochs,
                batch_size=args.batch_size,
                loss_norm=args.loss_norm,
                max_train_tokens=args.max_train_tokens,
                run_prefix=args.run_prefix,
            ): j
            for j in jobs
        }
        for fut in as_completed(fut_map):
            results.append(fut.result())

    results.sort(key=lambda r: (r["seed"], r["arm"]))
    total_tokens = sum(
        int((r.get("trainingSummary") or {}).get("totalBilledTokens", 0))
        for r in results
        if r.get("ok")
    )
    manifest = {
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "tinkerDir": str(tinker_dir),
        "model": args.model,
        "hyperparameters": {
            "rank": args.rank,
            "lr": args.lr,
            "epochs": args.epochs,
            "batchSize": args.batch_size,
            "lossNorm": args.loss_norm,
        },
        "totalRuns": len(results),
        "okCount": sum(1 for r in results if r.get("ok")),
        "totalBilledTokens": total_tokens,
        "runs": results,
    }
    manifest_path = out_root / "stage3-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(
        f"\n[stage3] COMPLETE: ok={manifest['okCount']}/{manifest['totalRuns']} "
        f"totalTokens={total_tokens:,} -> {manifest_path}",
        flush=True,
    )
    if manifest["okCount"] != manifest["totalRuns"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
