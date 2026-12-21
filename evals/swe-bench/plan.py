"""Shard SWE-bench instances across jobs, balancing by repository.

Reads the Hugging Face Lite parquet directly (no datasets dependency) and
prints one shard per line as instance ids. Pass --matrix to get the JSON
matrix for the workflow instead.

Usage: plan.py <instances.parquet> <shards> [--limit N] [--tickets ID,ID] [--matrix]
"""

from __future__ import annotations

import argparse
import json
import sys


def read_instance_ids(path: str) -> list[tuple[str, str]]:
    import pyarrow.parquet as pq

    table = pq.read_table(path, columns=["instance_id", "repo"])
    return list(zip(table.column("instance_id").to_pylist(), table.column("repo").to_pylist()))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("parquet")
    parser.add_argument("shards", type=int)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--tickets", default="")
    parser.add_argument("--matrix", action="store_true")
    args = parser.parse_args()
    if args.shards < 1:
        parser.error("shards must be at least 1")

    rows = read_instance_ids(args.parquet)
    if args.tickets.strip():
        # Targeted re-run: keep exactly the requested instances, in file order.
        wanted = {t for t in (x.strip() for x in args.tickets.replace("\n", ",").split(",")) if t}
        known = {instance_id for instance_id, _ in rows}
        unknown = sorted(wanted - known)
        if unknown:
            parser.error(f"unknown instance ids: {' '.join(unknown)}")
        rows = [row for row in rows if row[0] in wanted]
    elif args.limit:
        rows = rows[: args.limit]

    # Balance by repository so similar environments land in different shards.
    by_repo: dict[str, list[str]] = {}
    for instance_id, repo in rows:
        by_repo.setdefault(repo, []).append(instance_id)
    shards: list[list[str]] = [[] for _ in range(args.shards)]
    for repo in sorted(by_repo, key=lambda r: (-len(by_repo[r]), r)):
        for instance_id in by_repo[repo]:
            target = min(range(args.shards), key=lambda i: (len(shards[i]), i))
            shards[target].append(instance_id)

    shards = [sorted(s) for s in shards if s]
    if args.matrix:
        print(json.dumps({"shard": [" ".join(s) for s in shards]}))
    else:
        for shard in shards:
            print(" ".join(shard))
    print(f"planned {len(rows)} instances in {len(shards)} shards", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
