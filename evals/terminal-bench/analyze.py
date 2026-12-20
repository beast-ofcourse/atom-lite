#!/usr/bin/env python3
"""Summarize Atom-lite agent recordings from a Harbor job directory.

Reads <job>/*/agent/atom-lite.jsonl (NDJSON: message_end, usage, and, for runs
after 2026-12-20, tool_call/tool_result records) and prints per-job markdown:
turn and token totals, tool mix, duplicate calls, non-zero tool exits,
re-reads, and written paths. Older recordings without tool_call records fall
back to the tool calls carried by message_end.
"""

from __future__ import annotations

import collections
import glob
import json
import re
import sys
from pathlib import Path
from typing import Any

EXIT_CODE = re.compile(r"^exit_code:\s*(\d+)", re.MULTILINE)


def load_records(job_dir: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for name in sorted(glob.glob(str(job_dir / "*" / "agent" / "atom-lite.jsonl"))):
        for line in Path(name).read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(record, dict):
                records.append(record)
    return records


def trial_result(job_dir: Path) -> dict[str, Any]:
    for path in sorted(job_dir.glob("*/result.json")) + [job_dir / "result.json"]:
        if path.exists():
            try:
                return json.loads(path.read_text())
            except json.JSONDecodeError:
                continue
    return {}


def collect_calls(
    records: list[dict[str, Any]],
) -> tuple[list[tuple[str, dict[str, Any]]], list[dict[str, Any]]]:
    tool_calls = [record for record in records if record.get("type") == "tool_call"]
    if tool_calls:
        calls = [
            (record.get("name", "?"), record.get("args") or {})
            for record in tool_calls
        ]
        results = [record for record in records if record.get("type") == "tool_result"]
        return calls, results

    calls = []
    for record in records:
        if record.get("type") != "message_end":
            continue
        for call in record["message"].get("toolCalls") or []:
            calls.append((call.get("name", "?"), call.get("arguments") or {}))
    return calls, []


def failed_exits(results: list[dict[str, Any]]) -> int:
    failed = 0
    for result in results:
        match = EXIT_CODE.search(result.get("content") or "")
        if match and int(match.group(1)) != 0:
            failed += 1
    return failed


def summarize(job_dir: Path) -> str:
    records = load_records(job_dir)
    result = trial_result(job_dir)
    verifier = result.get("verifier_result") or {}
    reward = (verifier.get("rewards") or {}).get("reward")
    started, finished = result.get("started_at"), result.get("finished_at")

    turns = output = model_ms = 0
    max_turn = (0, 0)
    for record in records:
        if record.get("type") != "usage":
            continue
        turns += 1
        out = record.get("output") or 0
        output += out
        elapsed = record.get("elapsedMs") or 0
        model_ms += elapsed
        if out > max_turn[1]:
            max_turn = (elapsed, out)

    calls, results = collect_calls(records)
    lines = [
        f"# {job_dir.name}",
        "",
        f"- reward: {reward}",
        f"- duration: {started} -> {finished}",
        f"- turns: {turns}  output tokens: {output}  model time: {model_ms / 1000:.0f}s",
        f"- largest turn: {max_turn[1]} output tokens in {max_turn[0] / 1000:.0f}s",
        "",
    ]

    by_name = collections.Counter(name for name, _ in calls)
    if by_name:
        lines.append(
            "Tool mix: "
            + ", ".join(f"{name} {count}" for name, count in by_name.most_common())
        )
        lines.append(f"Non-zero exits: {failed_exits(results)} of {len(results)} tool results")

    keyed = collections.Counter(
        (name, json.dumps(args, sort_keys=True)) for name, args in calls
    )
    duplicates = {call: count for call, count in keyed.items() if count > 1}
    if duplicates:
        lines.append("")
        lines.append("Duplicates:")
        for (name, args), count in sorted(duplicates.items(), key=lambda item: (-item[1], item[0])):
            lines.append(f"- {count}x {name} {args[:140]}")

    rereads = collections.Counter(
        args["path"] for name, args in calls if name == "read" and args.get("path")
    )
    rereads = {path: count for path, count in rereads.items() if count > 1}
    if rereads:
        lines.append("")
        lines.append(
            "Re-reads: " + ", ".join(f"{path} x{count}" for path, count in rereads.items())
        )

    written = collections.Counter(
        args["path"] for name, args in calls if name in ("write", "edit") and args.get("path")
    )
    if written:
        lines.append("")
        lines.append(
            "Writes/edits: " + ", ".join(f"{path} x{count}" for path, count in written.items())
        )
    return "\n".join(lines)


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: analyze.py <harbor-job-dir>...", file=sys.stderr)
        return 2
    for arg in sys.argv[1:]:
        print(summarize(Path(arg).resolve()))
        print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
