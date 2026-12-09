#!/usr/bin/env python3
"""
Parallel Tinker LoRA trainer for Study 2 (4 Questioning Policies × 2 Seeds = 8 matched fits).

All 4 policies (`hypothesis_discrimination`, `uncertainty`, `expertise`, `transfer`) are
trained with 100% identical hyperparameters on identical frozen 24-trace browser demos,
differing ONLY in which steps each policy interviewed and the elicited expert rationales.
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

POLICIES_DEFAULT = [
    "hypothesis_discrimination",
    "uncertainty",
    "expertise",
    "transfer",
]

SHORT_POLICY = {
    "hypothesis_discrimination": "hyp",
    "uncertainty": "unc",
    "expertise": "exp",
    "transfer": "xfr",
}


def run_one_fit(
    *,
    policy: str,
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
            print(f"[study2-s3] REUSE {policy} seed {seed}: {existing['checkpointPath']}", flush=True)
            return {
                "policy": policy,
                "seed": seed,
                "reused": True,
                "ok": True,
                "checkpointPath": existing["checkpointPath"],
                "reportPath": str(report_path),
                "trainingSummary": existing.get("trainingSummary"),
                "sampleCheckSummary": existing.get("sampleCheckSummary"),
            }

    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / "train.log"
    ckpt_name = f"{run_prefix}-{SHORT_POLICY.get(policy, policy)}-s{seed}"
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
    print(f"[study2-s3] START {policy} seed {seed} -> {out_dir}", flush=True)
    with log_path.open("w", encoding="utf-8") as lf:
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), stdout=lf, stderr=subprocess.STDOUT)

    dt = time.time() - t0
    if proc.returncode != 0 or not report_path.exists():
        tail = log_path.read_text(encoding="utf-8", errors="ignore")[-800:]
        print(f"[study2-s3] FAIL {policy} seed {seed} (rc={proc.returncode}, {dt:.1f}s)", flush=True)
        return {
            "policy": policy,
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
        f"[study2-s3] DONE {policy} seed {seed} in {dt:.1f}s | "
        f"toks={ts.get('totalBilledTokens', 0):,} | "
        f"nll {ts.get('initialMeanNll')} -> {ts.get('finalMeanNll')} | "
        f"ckpt={rep.get('checkpointPath')}",
        flush=True,
    )
    return {
        "policy": policy,
        "seed": seed,
        "reused": False,
        "ok": True,
        "checkpointPath": rep.get("checkpointPath"),
        "reportPath": str(report_path),
        "trainingSummary": ts,
        "sampleCheckSummary": rep.get("sampleCheckSummary"),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Parallel Study 2 Tinker LoRA trainer (4 policies)")
    p.add_argument("--tinker-dir", required=True, help="Directory with tinker-policy_<name>.jsonl")
    p.add_argument("--out", default="Study2/stage3-adapters")
    p.add_argument("--model", default="Qwen/Qwen3.5-4B")
    p.add_argument("--policies", default=",".join(POLICIES_DEFAULT))
    p.add_argument("--seeds", default="42,137")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--lr", type=float, default=2e-4)
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--loss-norm", default="per_token")
    p.add_argument("--max-train-tokens", type=int, default=3_000_000)
    p.add_argument("--concurrency", type=int, default=4)
    p.add_argument("--run-prefix", default="study2-24t")
    args = p.parse_args()

    tinker_dir = (REPO_ROOT / args.tinker_dir).resolve()
    out_root = (REPO_ROOT / args.out).resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    policies = [x.strip() for x in args.policies.split(",") if x.strip()]
    seeds = [int(s.strip()) for s in args.seeds.split(",") if s.strip()]

    # Order by seed first so Wave 1 completes all 4 policies for Seed 42!
    jobs: List[Dict[str, Any]] = []
    for seed in seeds:
        for pol in policies:
            ds = tinker_dir / f"tinker-policy_{pol}.jsonl"
            if not ds.exists():
                raise FileNotFoundError(f"Missing dataset {ds}")
            jobs.append({"policy": pol, "seed": seed, "dataset_path": ds, "out_dir": out_root / f"{pol}_seed{seed}"})

    print(
        f"[study2-s3] Launching {len(jobs)} LoRA fits (concurrency={args.concurrency}, "
        f"model={args.model}, rank={args.rank}, lr={args.lr}, epochs={args.epochs}, norm={args.loss_norm})",
        flush=True,
    )

    results: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=args.concurrency) as ex:
        fut_map = {
            ex.submit(
                run_one_fit,
                policy=j["policy"],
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

    results.sort(key=lambda r: (r["seed"], policies.index(r["policy"]) if r["policy"] in policies else 99))
    total_tokens = sum(int((r.get("trainingSummary") or {}).get("totalBilledTokens", 0)) for r in results if r.get("ok"))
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
    print(f"\n[study2-s3] COMPLETE: ok={manifest['okCount']}/{manifest['totalRuns']} totalTokens={total_tokens:,} -> {manifest_path}", flush=True)
    if manifest["okCount"] != manifest["totalRuns"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
