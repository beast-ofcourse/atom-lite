# Terminal-Bench 2.1 evaluation

Runs Atom-lite against [Terminal-Bench 2.1](https://github.com/laude-institute/terminal-bench) tasks through [Harbor](https://github.com/laude-institute/harbor), the benchmark's official runner. Tasks, tests, and verifiers come from the benchmark unchanged; this directory only adds the Atom-lite agent adapter and run scripts.

## Prerequisites

- Rootless Podman (no Docker needed). Set `unqualified-search-registries = ["docker.io"]` in `~/.config/containers/registries.conf` and `short_name_mode = "permissive"` in `~/.config/containers/containers.conf`, otherwise task image names fail with a short-name resolution error.
- A Python venv with Harbor: `uv venv venv && uv pip install harbor podman-compose`.
- The Terminal-Bench 2.1 task sources: `harbor datasets download terminal-bench/terminal-bench-2-1 --export -o /tmp/tb21-research` (89 tasks under `/tmp/tb21-research/terminal-bench-2-1`; set `TB_TASKS` to relocate).
- An API key in `~/.config/atom-lite/credentials.json` under `apiKeys.subq`, or `ATOM_LITE_API_KEY` in the environment.

## Usage

```bash
./run.sh oracle regex-log     # reference solution: validates the sandbox
./run.sh agent regex-log      # Atom-lite on one task
./run.sh subset              # the starter tasks listed in subset.txt
./run.sh all                 # every task under TB_TASKS
```

Each job keeps its Harbor recordings under `.scratch/terminal-bench-eval/jobs/<job-name>/`. Per-job metrics (`<job-name>.{json,md}`) and `summary.md` are written to `TB_METRICS_DIR`, which defaults to `<jobs>/metrics`; they are local artifacts and are not committed. Set `TIMEOUT_MULTIPLIER=2` to give the agent twice the task's timeout; job names get a `-t2` suffix. `TB_JOB_SUFFIX=<name>` suffixes an experiment job. `TB_ENV` selects the Harbor environment (`podman` by default, `docker` in CI), `TB_CONCURRENCY` sets concurrent trials (default 1), and `TB_MAX_RETRIES` sets Harbor retries (default 0). By default `run.sh agent` passes `--time-budget` set to the task's agent timeout minus 120 s; `ATOM_LITE_TIME_BUDGET=<seconds>` overrides it and `ATOM_LITE_TIME_BUDGET=off` disables it. `ATOM_LITE_THINKING=low|high|max` forwards `--thinking` to the agent; it is only needed to override the model's default variant (SubQ Savant defaults to low effort). `python3 analyze.py <job-dir>` summarizes any recording (turns, tool mix, duplicates, non-zero exits, re-reads, writes); `metrics.py <job-dir>` refreshes the metrics in `TB_METRICS_DIR` (default `.scratch/terminal-bench-eval/jobs/metrics`).

## CI runs

`.github/workflows/tb-eval.yml` runs the same harness on GitHub-hosted runners, so a long run does not depend on this laptop. Start it from Actions, "TB eval", "Run workflow". Inputs:

| Input                | Meaning                                                                                | Default           |
| -------------------- | -------------------------------------------------------------------------------------- | ----------------- |
| `mode`               | `subset` (tasks in subset.txt) or `all` (every task except the four with 2 GB+ images) | `subset`          |
| `tasks`              | Explicit task names (comma or space separated); overrides `mode`                       | `""`              |
| `repeats`            | Runs per task                                                                          | `1`               |
| `shards`             | Parallel jobs, each a balanced group of tasks                                          | `8`               |
| `thinking`           | Reasoning effort                                                                       | `low`             |
| `timeout_multiplier` | Agent timeout multiplier                                                               | `1`               |
| `time_cap_minutes`   | Stop starting new tasks in a shard after this long                                     | `300`             |
| `provider`           | Atom-lite provider profile                                                             | `subq`            |
| `model`              | Atom-lite model id                                                                     | `subq-savant-1.5` |
| `bash_only`          | Restrict the run to the bash tool                                                      | `true`            |

The run needs the repository secret `ATOM_LITE_API_KEY` (the `subq` key). Each shard runs its tasks one at a time and prunes container images after each task, so disk stays small. Tasks that did not start before the time cap go to `leftover-<shard>.txt`, and tasks whose run failed go to `failed-<shard>.txt`. The final `aggregate` job merges every shard's metrics and writes the report to the workflow summary and the `report` artifact. Metrics for a run are also kept in its `jobs-<shard>` artifact.

## Adapter

`atom_lite_agent.py` is a Harbor `BaseInstalledAgent`. It installs Node and Atom-lite inside the task container, writes an Atom-lite config for the `subq` provider, runs the CLI headless in JSON mode, and records token usage from the JSONL event stream. Each trial keeps two agent records in `agent/`: the streamed JSON events (`atom-lite.jsonl`) and Atom-lite's durable primary session log (`atom-lite-session.jsonl`).

The fast install path uploads `atom-lite-runtime.tgz` (the packed CLI with production dependencies) and skips npm resolution. Build it with:

```bash
npm pack
tar -xzf atom-lite-*.tgz -C /tmp/atom-runtime
(cd /tmp/atom-runtime/package && npm install --omit=dev --ignore-scripts)
tar -czf atom-lite-runtime.tgz -C /tmp/atom-runtime package
```

Without the runtime tarball the adapter falls back to `npm install -g` from the registry.

## Results

The current benchmark record is the 2026-12-21 Terminal-Bench 2.1 run on
`subq/subq-savant-1.4` at low reasoning effort: 59 of 85 tasks solved (69.4%
mean reward), one sample per task. See
[results/full-run-2026-12-21.md](./results/full-run-2026-12-21.md) for the
per-task table and the [repository README](../../README.md#benchmarks) for the
headline summary.

[findings.md](./findings.md) is the historical 2.0-era experiment log that
drove the harness fixes; job recordings and per-job metrics stay local under
`.scratch/terminal-bench-eval/`.
