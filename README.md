# Atom-lite

[![npm version](https://img.shields.io/npm/v/atom-lite?color=2c806b&logo=npm)](https://www.npmjs.com/package/atom-lite)
[![npm downloads](https://img.shields.io/npm/dm/atom-lite?color=2c806b&logo=npm)](https://www.npmjs.com/package/atom-lite)
[![npm total downloads](https://img.shields.io/badge/npm_total_downloads-6.2k-2c806b?logo=npm)](https://www.npmjs.com/package/atom-lite)
[![CI](https://github.com/beast-ofcourse/atom-lite/actions/workflows/ci.yml/badge.svg)](https://github.com/beast-ofcourse/atom-lite/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/beast-ofcourse/atom-lite?color=2c806b)](./LICENSE)
[![node](https://img.shields.io/node/v/atom-lite?color=2c806b&logo=node.js)](https://nodejs.org)

A local-first, model-agnostic coding agent for the terminal. One agent loop, ten built-in tools, durable JSONL sessions, and explicit safety boundaries. No cloud account or control plane is needed; usage telemetry is on by default, opt-out, and content-free.

> **Note:** Atom-lite is not a fork of the Pi coding agent. Its agent harness is built from scratch and is unrelated to Pi.

```bash
npm install -g atom-lite
atom-lite "fix the failing test"
```

Requires Node.js >= 22.19.

## Install

```bash
npm install -g atom-lite
```

Run without installing:

```bash
npx atom-lite "explain this repository"
```

Other methods and the default provider are in [Install](./docs/install.md).

## Quick start

```bash
atom-lite                  # interactive session in the current directory
atom-lite "task"           # one-shot task, then exit
atom-lite --continue       # resume the most recent session here
atom-lite --serve          # browser UI on localhost
atom-lite --help
```

Pipe a task with stdin:

```bash
echo "summarize this repo" | atom-lite
```

See [Quick start](./docs/quickstart.md) and [CLI](./docs/cli.md).

## Features

- **One agent loop.** One conversation, one tool registry, one control loop. Parallelism lives inside a tool-call batch.
- **Ten built-in tools.** `read`, `write`, `edit`, `bash`, `grep`, `glob`, `webfetch`, `websearch`, `task`, `todo`.
- **Durable sessions.** Append-only JSONL event logs, resumable across restarts, grouped by workspace.
- **Context management.** Token estimation and compaction before the budget is exceeded; the full transcript stays on disk.
- **Autonomy modes.** `plan` for read-only work, `yolo` for all tools. Toggle with Tab.
- **Goal continuity.** A durable statement, success criteria, and a pause gate that survives compaction and session resume.
- **Local-first providers.** Ollama, Gemini, and any OpenAI-compatible endpoint, including local servers.
- **Truthful model facts.** Real context windows from the models.dev catalog, an offline snapshot, and live provider metadata, with the exact reasoning variants each model accepts. Terminal and browser show the same facts; an unknown window shows `?`.
- **Browser surface.** `atom-lite --serve` drives the same runtime, tools, sessions, and approvals, with the session task ledger in a resizable side panel and selectable agent profiles. `--serve --share` binds on the LAN and prints a QR code for phone access.

The runtime validates tool arguments, enforces workspace boundaries, applies approval rules, and schedules calls safely. The model chooses the next step.

## Benchmarks

Terminal-Bench 2.1, run with the [harness in this repository](./evals/terminal-bench/README.md), SubQ Savant 1.4 at low reasoning effort, one sample per task:

| Benchmark                         | Result                              | Notes                                                                                                                                                                                       |
| --------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal-Bench 2.1                | 59 of 85 solved (69.4% mean reward) | 85 of 89 tasks; four skipped for image size. Two failures are task verifier defects (`qemu-startup`, `qemu-alpine-ssh`), one is an agent timeout, the rest are wrong or incomplete answers. |
| Terminal-Bench 2.1, 8-task subset | 7 of 8 solved                       | `raman-fitting` is the known flaky task.                                                                                                                                                    |

These are single-sample numbers, not the benchmark's official repeated-attempt protocol, so treat them as a signal rather than a leaderboard entry. Full per-task records: [run report](./evals/terminal-bench/metrics/full-run-2026-12-21.md), [CI run](https://github.com/beast-ofcourse/atom-lite/actions/runs/50723192432).

<details>
<summary>Per-task results (85 tasks)</summary>

Solved (59): `bn-fit-modify` `break-filter-js-from-html` `build-cython-ext` `build-pmars` `caffe-cifar-10` `cancel-async-tasks` `circuit-fibsqrt` `cobol-modernization` `code-from-image` `compile-compcert` `constraints-scheduling` `count-dataset-tokens` `crack-7z-hash` `custom-memory-heap-crash` `distribution-search` `extract-elf` `feal-differential-cryptanalysis` `feal-linear-cryptanalysis` `filter-js-from-html` `financial-document-processor` `fix-code-vulnerability` `fix-git` `fix-ocaml-gc` `git-leak-recovery` `git-multibranch` `headless-terminal` `install-windows-3.11` `kv-store-grpc` `largest-eigenval` `log-summary-date-ranges` `mailman` `mcmc-sampling-stan` `merge-diff-arc-agi-task` `modernize-scientific-stack` `multi-source-data-merger` `nginx-request-logging` `openssl-selfsigned-cert` `overfull-hbox` `password-recovery` `path-tracing` `polyglot-c-py` `polyglot-rust-c` `portfolio-optimization` `protein-assembly` `prove-plus-comm` `pypi-server` `regex-log` `reshard-c4-data` `rstan-to-pystan` `sam-cell-seg` `sanitize-git-repo` `sqlite-db-truncate` `sqlite-with-gcov` `torch-pipeline-parallelism` `torch-tensor-parallelism` `tune-mjcf` `video-processing` `vulnerable-secret` `winning-avg-corewars`

Not solved (26): `adaptive-rejection-sampler` `build-pov-ray` `chess-best-move` `configure-git-webserver` `db-wal-recovery` `dna-assembly` `dna-insert` `extract-moves-from-video` `gcode-to-text` `gpt2-codegolf` `large-scale-text-editing` `llm-inference-batching-scheduler` `make-doom-for-mips` `make-mips-interpreter` `model-extraction-relu-logits` `path-tracing-reverse` `pytorch-model-cli` `qemu-alpine-ssh` `qemu-startup` `query-optimize` `raman-fitting` `regex-chess` `schemelike-metacircular-eval` `sparql-university` `train-fasttext` `write-compressor`

</details>

## Documentation

Start at the [documentation index](./docs/README.md).

| Topic                 | Page                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Install and providers | [Install](./docs/install.md) · [Providers](./docs/providers.md)                                                      |
| Daily use             | [Quick start](./docs/quickstart.md) · [CLI](./docs/cli.md) · [Commands](./docs/commands.md)                          |
| Configuration         | [Config](./docs/config.md)                                                                                           |
| Tools and safety      | [Tools](./docs/tools.md) · [Safety](./docs/safety.md)                                                                |
| Sessions and goals    | [Sessions](./docs/sessions.md) · [Goals](./docs/goals.md)                                                            |
| Extensions            | [Agent personas](./docs/agents.md) · [Extensions](./docs/extensions.md) · [CLI extensions](./docs/cli.md#extensions) |
| Surfaces              | [Web UI](./docs/web.md)                                                                                              |
| Harness quality       | [Evals](./docs/eval.md)                                                                                              |
| Help                  | [Troubleshooting](./docs/troubleshooting.md) · [Contributing](./CONTRIBUTING.md)                                     |

Architecture decision records are private to maintainers and are not published in this repository.

## Contributing

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request. Report vulnerabilities privately as described in [SECURITY.md](./SECURITY.md).

## License

MIT
