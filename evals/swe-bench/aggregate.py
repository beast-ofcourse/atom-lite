"""Merge SWE-bench agent results and harness reports into one diagnosable report.

Usage: aggregate.py <swe-out-dir>

Reads:
  instances/<id>/result.json     what the agent did (exit code, patch size, time)
  instances/<id>/status.txt      how the instance ended
  grade/<id>.status              the harness exit code
  grade/<id>.report.json        the official per-instance report

Writes a Markdown report on stdout and report.json next to the inputs.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path


def wilson(passes: int, total: int, z: float = 1.96) -> tuple[float, float]:
    if total == 0:
        return 0.0, 0.0
    p = passes / total
    denom = 1 + z * z / total
    centre = (p + z * z / (2 * total)) / denom
    spread = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denom
    return max(0.0, centre - spread), min(1.0, centre + spread)


def classify(entry: dict) -> str:
    # Resolution wins over how the trial ended: a rate-limited run can still
    # leave a patch that the harness resolves.
    if entry["resolved"]:
        return "resolved"
    if entry["status"] in {"clone-failed", "checkout-failed"}:
        return "harness bug (checkout)"
    if entry["status"].startswith("agent-exit"):
        return "agent error"
    if entry["grade_rc"] not in (0, "0"):
        return "harness bug (grading)"
    if not entry["patch_bytes"]:
        return "model mistake (empty patch)"
    return "model mistake (wrong patch)"


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: aggregate.py <swe-out-dir>", file=sys.stderr)
        return 2
    root = Path(sys.argv[1])
    entries = []
    for result_file in sorted((root / "instances").glob("*/result.json")):
        entry = json.loads(result_file.read_text())
        instance_dir = result_file.parent
        status_file = instance_dir / "status.txt"
        entry["status"] = status_file.read_text().strip() if status_file.exists() else "unknown"
        grade_status = root / "grade" / f"{entry['instance_id']}.status"
        entry["grade_rc"] = grade_status.read_text().strip() if grade_status.exists() else "missing"
        entry["resolved"] = False
        report = root / "grade" / f"{entry['instance_id']}.report.json"
        if report.exists():
            data = json.loads(report.read_text())
            results = data.get("resolved_instances") or []
            entry["resolved"] = entry["instance_id"] in (
                data.get("resolved_ids") or results
            )
        entry["class"] = classify(entry)
        entries.append(entry)

    total = len(entries)
    resolved = sum(1 for e in entries if e["resolved"])
    low, high = wilson(resolved, total)
    counts: dict[str, int] = {}
    for e in entries:
        counts[e["class"]] = counts.get(e["class"], 0) + 1
    lines = [
        "# SWE-bench Lite run",
        "",
        f"- Instances run: {total}",
        f"- Resolved: {resolved} ({resolved / total:.1%})" if total else "- Resolved: 0",
        f"- 95% Wilson interval: [{low:.1%}, {high:.1%}]",
        "",
        "## Attribution",
        "",
        "| Class | Count |",
        "| --- | --- |",
        *[f"| {name} | {n} |" for name, n in sorted(counts.items())],
        "",
        "## Per instance",
        "",
        "| Instance | Class | Patch bytes | Agent s | Grade rc |",
        "| --- | --- | --- | --- | --- |",
    ]
    for e in sorted(entries, key=lambda x: x["instance_id"]):
        lines.append(
            f"| {e['instance_id']} | {e['class']} | {e['patch_bytes']} | "
            f"{e['agent_duration_s']} | {e['grade_rc']} |"
        )
    print("\n".join(lines))
    (root / "report.json").write_text(
        json.dumps(
            {
                "total": total,
                "resolved": resolved,
                "resolved_rate": resolved / total if total else 0.0,
                "wilson_95": [low, high],
                "attribution": counts,
                "instances": entries,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
