#!/usr/bin/env bash
# Grade a slice of SWE-bench predictions with the official harness.
#
# Each instance is graded in its own harness call so one failing environment
# image cannot take the rest of the slice down, and its Docker images are
# pruned immediately after so a 14 GB runner can hold one at a time.
#
# Usage: grade.sh <predictions_dir> <slice_file> <slice_index> <slices>
set -uo pipefail

: "${SWE_INSTANCES:?SWE_INSTANCES must point at the Lite instances jsonl}"
: "${SWE_GRADE_OUT:?SWE_GRADE_OUT must be set}"
predictions_dir=$(realpath "$1")
slice_file=$(realpath "$2")
index=$3
slices=$4

mkdir -p "$SWE_GRADE_OUT"
mapfile -t ids < <(awk -v i="$index" -v n="$slices" 'NR % n == i % n' "$slice_file")
echo "grading ${#ids[@]} instance(s) on slice $index/$slices"
work=$(mktemp -d)
cd "$work" || exit 1
failed=0
for id in "${ids[@]}"; do
  pred="$predictions_dir/$id/prediction.jsonl"
  if [ ! -f "$pred" ]; then
    echo "missing" > "$SWE_GRADE_OUT/$id.status"
    continue
  fi
  # The harness caches by run_id and would ignore a changed patch under a
  # reused one, so every instance gets a unique run_id.
  run_id="atom-$(echo "$id" | tr '/.' '__')-$(date +%s)"
  timeout 3000 python -m swebench.harness.run_evaluation \
    --dataset_name SWE-bench/SWE-bench_Lite \
    --predictions_path "$pred" \
    --max_workers 1 \
    --report_dir "$work" \
    --run_id "$run_id" \
    > "$SWE_GRADE_OUT/$id.log" 2>&1
  rc=$?
  echo "$rc" > "$SWE_GRADE_OUT/$id.status"
  [ "$rc" -ne 0 ] && failed=$((failed + 1))
  # The harness writes <model>.<run_id>.json; keep it under the instance id.
  for report in *."$run_id".json; do
    [ -f "$report" ] && cp "$report" "$SWE_GRADE_OUT/$id.report.json" && break
  done
  docker system prune -af --volumes >/dev/null 2>&1 || true
done
rm -rf "$work"
echo "slice $index: $failed harness failure(s)"
