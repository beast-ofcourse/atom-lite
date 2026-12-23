#!/usr/bin/env bash
# Run Atom-lite on one SWE-bench instance and record its prediction.
#
# Clones the repository at the instance's base commit, runs the agent on the
# problem statement, and writes the resulting patch as one predictions.jsonl
# line. Every instance gets its own directory under $SWE_OUT so failures can
# be diagnosed later: prediction, agent transcript, and a status file.
#
# Usage: run_instance.sh <instance_id> <repo> <base_commit> <problem_statement_file>
set -uo pipefail

# Automated runs stay out of the telemetry dataset.
export ATOM_LITE_TELEMETRY="${ATOM_LITE_TELEMETRY:-0}"
export ATOM_LITE_EVAL="${ATOM_LITE_EVAL:-1}"

instance_id=$1
repo=$2
base_commit=$3
problem=$4

: "${SWE_OUT:?SWE_OUT must be set}"
: "${SWE_WORKDIR:=$SWE_OUT/work}"
: "${SWE_TIME_BUDGET:=900}"
: "${SWE_THINKING:=low}"
: "${ATOM_LITE_PROVIDER:=subq}"
: "${ATOM_LITE_MODEL:=subq-savant-1.4}"

dir="$SWE_OUT/instances/$instance_id"
checkout="$SWE_WORKDIR/$instance_id"
mkdir -p "$dir" "$SWE_WORKDIR"

write_status() {
  printf '%s\n' "$1" > "$dir/status.txt"
}

write_status started
rm -rf "$checkout"
if ! git clone --quiet "https://github.com/$repo" "$checkout"; then
  write_status clone-failed
  exit 1
fi
if ! git -C "$checkout" checkout --quiet "$base_commit"; then
  write_status checkout-failed
  exit 1
fi

started=$SECONDS
(
  cd "$checkout" || exit 1
  atom-lite "$(cat "$problem")" \
    --provider "$ATOM_LITE_PROVIDER" --model "$ATOM_LITE_MODEL" \
    --thinking "$SWE_THINKING" --time-budget "$SWE_TIME_BUDGET" \
    --mode json --no-session
) > "$dir/agent.jsonl" 2>&1
agent_exit=$?
duration=$(( SECONDS - started ))

# Stage everything so new files the agent created are part of the patch, then
# diff only tracked/staged content (no untracked junk like venvs is possible
# after `add -A`, so exclude nothing).
git -C "$checkout" add -A >/dev/null 2>&1
git -C "$checkout" diff --cached > "$dir/model.patch" 2>/dev/null
patch_bytes=$(wc -c < "$dir/model.patch" | tr -d ' ')

jq -cn --arg id "$instance_id" --arg m "$ATOM_LITE_MODEL" --rawfile p "$dir/model.patch" \
  '{instance_id: $id, model_name_or_path: $m, model_patch: $p}' > "$dir/prediction.jsonl"

jq -n --arg id "$instance_id" --arg repo "$repo" --argjson exit "$agent_exit" \
  --argjson patch_bytes "$patch_bytes" --argjson duration "$duration" \
  '{instance_id: $id, repo: $repo, agent_exit: $exit, patch_bytes: $patch_bytes, agent_duration_s: $duration}' \
  > "$dir/result.json"

if [ "$agent_exit" -ne 0 ]; then
  write_status "agent-exit-$agent_exit"
else
  write_status done
fi

rm -rf "$checkout"
exit 0
