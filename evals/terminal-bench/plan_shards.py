#!/usr/bin/env python3
"""Split Terminal-Bench tasks into balanced shards for a CI matrix.

Each task is weighted by its agent timeout plus a fixed setup allowance, so a
shard's estimated duration is the sum of its tasks. Tasks are dealt longest
first onto the currently shortest shard (LPT), which keeps shard runtimes close
and avoids one shard carrying all the long tasks.

Prints one line per shard, space separated task names, in shard order.
"""

from __future__ import annotations

import sys
import tomllib
from pathlib import Path

SETUP_ALLOWANCE_SEC = 180


def task_weight(task_dir: Path) -> float:
    task = tomllib.loads((task_dir / "task.toml").read_text(encoding="utf-8"))
    timeout = float(task.get("agent", {}).get("timeout_sec", 900))
    return timeout + SETUP_ALLOWANCE_SEC


def plan(tasks_root: Path, names: list[str], shards: int) -> list[list[str]]:
    weighted = sorted(
        ((task_weight(tasks_root / name), name) for name in names),
        key=lambda pair: (-pair[0], pair[1]),
    )
    buckets: list[list[str]] = [[] for _ in range(shards)]
    loads = [0.0] * shards
    for weight, name in weighted:
        index = loads.index(min(loads))
        buckets[index].append(name)
        loads[index] += weight
    return [sorted(bucket) for bucket in buckets]


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: plan_shards.py <tasks-root> <tasks-file> <shards>", file=sys.stderr)
        return 2
    tasks_root = Path(sys.argv[1])
    names = [line.strip() for line in Path(sys.argv[2]).read_text().splitlines() if line.strip()]
    for shard in plan(tasks_root, names, int(sys.argv[3])):
        print(" ".join(shard))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
