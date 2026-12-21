#!/usr/bin/env python3
"""Aggregate Harbor job metrics into one report.

Reads every <metrics-dir>/<job>.json record written by metrics.py and prints a
per-task table (runs, passes, mean reward, pass^k, exceptions, mean duration)
plus a per-job table. The pass^k column is 1 when every recorded run of that
task passed and 0 otherwise, so a task with a single flaky run drops out.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path


def load(metrics_dir: Path) -> list[dict]:
    records = []
    for path in sorted(metrics_dir.glob("*.json")):
        try:
            records.append(json.loads(path.read_text()))
        except json.JSONDecodeError:
            continue
    return records


def mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def task_rows(records: list[dict]) -> dict[str, dict]:
    rows: dict[str, dict] = defaultdict(lambda: {"rewards": [], "exceptions": [], "durations": []})
    for record in records:
        for trial in record.get("trials", []):
            row = rows[trial["task"] or "unknown"]
            if trial.get("reward") is not None:
                row["rewards"].append(float(trial["reward"]))
            if trial.get("exception"):
                row["exceptions"].append(trial["exception"])
            if trial.get("duration_s") is not None:
                row["durations"].append(float(trial["duration_s"]))
    return rows


def format_task_table(rows: dict[str, dict]) -> list[str]:
    lines = [
        "| Task | Runs | Passes | Mean reward | pass^k | Exceptions | Mean duration (s) |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for task, row in sorted(rows.items()):
        runs = len(row["rewards"])
        passes = sum(1 for reward in row["rewards"] if reward >= 1.0)
        exceptions = ", ".join(sorted(set(row["exceptions"]))) or "-"
        lines.append(
            f"| {task} | {runs} | {passes} | {mean(row['rewards']):.2f} | "
            f"{'1' if runs and passes == runs else '0'} | {exceptions} | {mean(row['durations']):.0f} |"
        )
    return lines


def format_job_table(records: list[dict]) -> list[str]:
    lines = [
        "| Job | Finished | Trials | Errored |",
        "| --- | --- | --- | --- |",
    ]
    for record in records:
        lines.append(
            f"| {record['job']} | {str(record.get('finished_at'))[:19]} | "
            f"{record.get('n_completed')} | {record.get('n_errored')} |"
        )
    return lines


def main() -> int:
    metrics_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent / "metrics"
    records = load(metrics_dir)
    if not records:
        print(f"no metrics under {metrics_dir}", file=sys.stderr)
        return 1
    rows = task_rows(records)
    tasks = len(rows)
    solved = sum(1 for row in rows.values() if row["rewards"] and all(r >= 1.0 for r in row["rewards"]))
    print(f"# Terminal-Bench report\n")
    print(
        f"Tasks seen: {tasks}. Solved on every run: {solved}. "
        f"Mean reward across all runs: {mean([r for row in rows.values() for r in row['rewards']]):.3f}.\n"
    )
    print("\n".join(format_task_table(rows)))
    print()
    print("\n".join(format_job_table(records)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
