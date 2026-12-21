#!/usr/bin/env python3
"""Summarize a Harbor job directory into a compact metrics record."""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime
from pathlib import Path


def parse_time(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def summarize(job_dir: Path) -> dict:
    job = json.loads((job_dir / "result.json").read_text())
    if not job.get("finished_at"):
        raise ValueError(f"{job_dir.name}: job has not finished yet")
    trials = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if p.is_dir()):
        result_path = trial_dir / "result.json"
        if not result_path.exists():
            continue
        try:
            result = json.loads(result_path.read_text())
        except json.JSONDecodeError:
            continue
        started = parse_time(result.get("started_at"))
        finished = parse_time(result.get("finished_at"))
        verifier = result.get("verifier_result") or {}
        agent = result.get("agent_result") or {}
        exception = result.get("exception_info") or {}
        trials.append(
            {
                "trial": result.get("trial_name"),
                "task": result.get("task_name"),
                "reward": (verifier.get("rewards") or {}).get("reward"),
                "exception": exception.get("exception_type") or exception.get("type"),
                "duration_s": round((finished - started).total_seconds(), 1)
                if started and finished
                else None,
                "input_tokens": agent.get("n_input_tokens"),
                "cache_tokens": agent.get("n_cache_tokens"),
                "output_tokens": agent.get("n_output_tokens"),
                "cost_usd": agent.get("cost_usd"),
            }
        )
    stats = job.get("stats") or {}
    return {
        "job": job_dir.name,
        "agent": (job_dir / "config.json").exists()
        and json.loads((job_dir / "config.json").read_text())
        .get("agents", [{}])[0]
        .get("name"),
        "finished_at": job.get("finished_at"),
        "n_completed": stats.get("n_completed_trials"),
        "n_errored": stats.get("n_errored_trials"),
        "trials": trials,
    }


def to_markdown(summary: dict) -> str:
    lines = [
        f"# {summary['job']}",
        "",
        f"- agent: `{summary['agent']}`",
        f"- finished: {summary['finished_at']}",
        f"- completed: {summary['n_completed']}  errored: {summary['n_errored']}",
        "",
        "| Task | Reward | Exception | Duration (s) | Input | Cache | Output |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for t in summary["trials"]:
        lines.append(
            "| {task} | {reward} | {exception} | {duration_s} | {input_tokens} | "
            "{cache_tokens} | {output_tokens} |".format(**{k: t[k] for k in t})
        )
    passed = sum(1 for t in summary["trials"] if t["reward"] == 1)
    total = len(summary["trials"])
    lines += ["", f"Passed {passed}/{total}."]
    return "\n".join(lines)


def job_dirs(root: Path) -> list[Path]:
    if (root / "result.json").exists():
        return [root]
    return sorted(
        child for child in root.iterdir() if child.is_dir() and (child / "result.json").exists()
    )


def rebuild_summary(out_dir: Path) -> None:
    summaries = [json.loads(p.read_text()) for p in sorted(out_dir.glob("*.json"))]
    if summaries:
        (out_dir / "summary.md").write_text(
            "\n\n".join(to_markdown(s) for s in summaries) + "\n"
        )


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: metrics.py <harbor-job-dir>...", file=sys.stderr)
        return 2
    out_dir = Path(
        os.environ.get("TB_METRICS_DIR")
        or Path(__file__).resolve().parents[2]
        / ".scratch"
        / "terminal-bench-eval"
        / "jobs"
        / "metrics"
    )
    out_dir.mkdir(exist_ok=True)
    for arg in sys.argv[1:]:
        for job_dir in job_dirs(Path(arg).resolve()):
            try:
                summary = summarize(job_dir)
            except json.JSONDecodeError:
                continue
            except ValueError as exc:
                print(f"skipping {exc}", file=sys.stderr)
                continue
            (out_dir / f"{summary['job']}.json").write_text(json.dumps(summary, indent=2))
            markdown = to_markdown(summary)
            (out_dir / f"{summary['job']}.md").write_text(markdown + "\n")
            print(markdown)
    rebuild_summary(out_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
