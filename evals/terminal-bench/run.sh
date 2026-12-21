#!/usr/bin/env bash
# Run Terminal-Bench 2.1 tasks against Atom-lite through Harbor.
#
# Usage:
#   ./run.sh oracle <task>   # reference solution: validates the podman sandbox
#   ./run.sh agent <task>    # evaluate Atom-lite on one task
#   ./run.sh subset          # evaluate Atom-lite on the tasks listed in subset.txt
#   ./run.sh all             # evaluate Atom-lite on every task under TB_TASKS
#
# Every job's recordings stay under jobs/<job-name>/ and its metrics under
# $TB_METRICS_DIR (default jobs/metrics); both are local run artifacts.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
VENV="${TB_VENV:-$REPO/.scratch/terminal-bench-eval/venv}"
TB_TASKS="${TB_TASKS:-/tmp/tb21-research/terminal-bench-2-1}"
JOBS="${TB_JOBS:-$REPO/.scratch/terminal-bench-eval/jobs}"
METRICS_DIR="${TB_METRICS_DIR:-$JOBS/metrics}"
RUNTIME_DIR="${TB_RUNTIME_DIR:-$REPO/.scratch/terminal-bench-eval}"
MODEL="${ATOM_LITE_MODEL:-subq-savant-1.4}"
PROVIDER="${ATOM_LITE_PROVIDER:-subq}"
TB_ENV="${TB_ENV:-podman}"
TB_CONCURRENCY="${TB_CONCURRENCY:-1}"
TB_MAX_RETRIES="${TB_MAX_RETRIES:-0}"

if [[ ! -d "$TB_TASKS" ]]; then
  echo "Terminal-Bench 2.1 tasks not found: $TB_TASKS" >&2
  echo "Download them with: harbor datasets download terminal-bench/terminal-bench-2-1 --export -o /tmp/tb21-research" >&2
  exit 2
fi

export TB_METRICS_DIR="$METRICS_DIR"
export PATH="$VENV/bin:$PATH"
export PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}"

# The subq key lives in Atom-lite's own credential store; never echo it.
if [[ -z "${ATOM_LITE_API_KEY:-}" ]]; then
  ATOM_LITE_API_KEY="$(python3 - <<'PY'
import json, pathlib
path = pathlib.Path.home() / ".config/atom-lite/credentials.json"
print(json.loads(path.read_text())["apiKeys"]["subq"])
PY
)"
  export ATOM_LITE_API_KEY
fi

ensure_tarball() {
  if [[ ! -f "$RUNTIME_DIR/atom-lite.tgz" ]] ||
     [[ -n "$(find "$REPO/src" "$REPO/package.json" -newer "$RUNTIME_DIR/atom-lite.tgz" -print -quit)" ]]; then
    (cd "$REPO" && npm pack --silent >/dev/null && mv ./*.tgz "$RUNTIME_DIR/atom-lite.tgz")
  fi
}

ensure_runtime() {
  if [[ ! -f "$RUNTIME_DIR/atom-lite-runtime.tgz" ]] ||
     [[ -n "$(find "$REPO/src" "$REPO/package.json" -newer "$RUNTIME_DIR/atom-lite-runtime.tgz" -print -quit)" ]]; then
    ensure_tarball
    local stage
    stage="$(mktemp -d)"
    tar -xzf "$RUNTIME_DIR/atom-lite.tgz" -C "$stage"
    (cd "$stage/package" && npm install --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
    tar -czf "$RUNTIME_DIR/atom-lite-runtime.tgz" -C "$stage" package
    rm -rf "$stage"
  fi
}

harbor_run() {
  local job_name="$1"
  shift
  local extra=()
  if [[ -n "${TIMEOUT_MULTIPLIER:-}" ]]; then
    extra=(--agent-timeout-multiplier "$TIMEOUT_MULTIPLIER")
    job_name="$job_name-t${TIMEOUT_MULTIPLIER//./_}"
  fi
  if [[ -n "${TB_JOB_SUFFIX:-}" ]]; then
    job_name="$job_name-$TB_JOB_SUFFIX"
  fi
  harbor run -m "$PROVIDER/$MODEL" --skip-model-parsing-and-provider-mapping \
    -e "$TB_ENV" -n "$TB_CONCURRENCY" -o "$JOBS" --allow-agent-host api.subq.ai -y \
    -r "$TB_MAX_RETRIES" --job-name "$job_name" "${extra[@]}" "$@"
  python3 "$REPO/evals/terminal-bench/metrics.py" "$JOBS/$job_name" || true
}

oracle_task() {
  harbor_run "oracle-$1" -p "$TB_TASKS/$1" -a oracle
}

task_budget_sec() {
  python3 - "$TB_TASKS/$1/task.toml" "${TIMEOUT_MULTIPLIER:-1}" <<'PY'
import sys, tomllib
agent = tomllib.load(open(sys.argv[1], "rb")).get("agent", {})
timeout = float(agent.get("timeout_sec", 900)) * float(sys.argv[2])
print(int(timeout - 120 if timeout > 180 else timeout / 2))
PY
}

agent_task() {
  ensure_runtime
  local budget="${ATOM_LITE_TIME_BUDGET-}"
  if [[ -z "$budget" ]]; then
    budget="$(task_budget_sec "$1")"
  elif [[ "$budget" == "off" ]]; then
    budget=""
  fi
  ATOM_LITE_RUNTIME="$RUNTIME_DIR/atom-lite-runtime.tgz" \
    ATOM_LITE_TIME_BUDGET="$budget" \
    harbor_run "atom-lite-$1" -p "$TB_TASKS/$1" -a atom_lite_agent:AtomLiteAgent
}

run_many() {
  local status=0 task
  for task in "$@"; do
    echo "=== $task"
    agent_task "$task" || { echo "task failed: $task" >&2; status=1; }
  done
  return "$status"
}

mode="${1:?usage: run.sh oracle|agent|subset|all [task]}"
case "$mode" in
  oracle) oracle_task "${2:?task required}" ;;
  agent)  agent_task "${2:?task required}" ;;
  subset) mapfile -t tasks < "$HERE/subset.txt"; run_many "${tasks[@]}" ;;
  all)    mapfile -t tasks < <(find "$TB_TASKS" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
          run_many "${tasks[@]}" ;;
  *) echo "unknown mode: $mode" >&2; exit 2 ;;
esac
