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

Each job keeps its Harbor recordings under `.scratch/terminal-bench-eval/jobs/<job-name>/` and a summary in `metrics/<job-name>.{json,md}` here (`metrics/summary.md` aggregates every job). Set `TIMEOUT_MULTIPLIER=2` to give the agent twice the task's timeout; job names get a `-t2` suffix. `TB_JOB_SUFFIX=<name>` suffixes an experiment job. By default `run.sh agent` passes `--time-budget` set to the task's agent timeout minus 120 s; `ATOM_LITE_TIME_BUDGET=<seconds>` overrides it and `ATOM_LITE_TIME_BUDGET=off` disables it. `ATOM_LITE_THINKING=low|high|max` forwards `--thinking` to the agent. `python3 analyze.py <job-dir>` summarizes any recording (turns, tool mix, duplicates, non-zero exits, re-reads, writes); `metrics.py <job-dir>` refreshes metrics.

## CI runs

`.github/workflows/tb-eval.yml` runs the same harness on GitHub-hosted runners, so a long run does not depend on this laptop. Start it from Actions, "TB eval", "Run workflow". Inputs:

| Input                | Meaning                                                                                | Default  |
| -------------------- | -------------------------------------------------------------------------------------- | -------- |
| `mode`               | `subset` (tasks in subset.txt) or `all` (every task except the four with 2 GB+ images) | `subset` |
| `repeats`            | Runs per task                                                                          | `1`      |
| `shards`             | Parallel jobs, each a balanced group of tasks                                          | `8`      |
| `thinking`           | Reasoning effort                                                                       | `low`    |
| `timeout_multiplier` | Agent timeout multiplier                                                               | `1`      |
| `time_cap_minutes`   | Stop starting new tasks in a shard after this long                                     | `300`    |

The run needs the repository secret `ATOM_LITE_API_KEY` (the `subq` key). Each shard runs its tasks one at a time and prunes container images after each task, so disk stays small. Tasks that did not start before the time cap go to `leftover-<shard>.txt`, and tasks whose run failed go to `failed-<shard>.txt`. The final `aggregate` job merges every shard's metrics and writes the report to the workflow summary and the `report` artifact. Metrics for a run are also kept in its `jobs-<shard>` artifact.

## Adapter

`atom_lite_agent.py` is a Harbor `BaseInstalledAgent`. It installs Node and Atom-lite inside the task container, writes an Atom-lite config for the `subq` provider, runs the CLI headless in JSON mode, and records token usage from the JSONL event stream.

The fast install path uploads `atom-lite-runtime.tgz` (the packed CLI with production dependencies) and skips npm resolution. Build it with:

```bash
npm pack
tar -xzf atom-lite-*.tgz -C /tmp/atom-runtime
(cd /tmp/atom-runtime/package && npm install --omit=dev --ignore-scripts)
tar -czf atom-lite-runtime.tgz -C /tmp/atom-runtime package
```

Without the runtime tarball the adapter falls back to `npm install -g` from the registry.

## Baseline (subq/subq-savant-1.4, 2026-12-20)

| Task                             | Reward        | Duration | Output tokens |
| -------------------------------- | ------------- | -------- | ------------- |
| regex-log                        | 1.0           | 346 s    | 7.6k          |
| nginx-request-logging            | 1.0           | 245 s    | 3.2k          |
| fix-git                          | 1.0           | 429 s    | 2.9k          |
| sqlite-db-truncate               | 1.0           | 466 s    | 14.1k         |
| openssl-selfsigned-cert          | 1.0           | 175 s    | 5.7k          |
| log-summary-date-ranges          | 1.0           | 164 s    | 2.0k          |
| raman-fitting                    | 0.0 (timeout) | 1002 s   | 45.5k         |
| largest-eigenval                 | 0.0 (timeout) | 1022 s   | 60.2k         |
| llm-inference-batching-scheduler | 0.0 (timeout) | 2093 s   | 145.5k        |

With `TIMEOUT_MULTIPLIER=2` the timeouts split: largest-eigenval passed (1.0,
1609 s, 105.5k output) while raman-fitting still timed out (1944 s, 101k).
Passing `ATOM_LITE_TIME_BUDGET=780` to the same 1x run makes largest-eigenval
pass in 793 s (36 turns, 47.8k output).
See [findings.md](./findings.md) for the per-task analysis and the running
record of harness fixes and their measured effects.
