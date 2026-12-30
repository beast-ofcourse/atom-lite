<p align="center">
  <img src="./assets/brand/atom-lite-banner.svg" alt="Atom-lite - local-first, model-agnostic coding agent for the terminal" width="820">
</p>

<p align="center">
  <img src="./assets/web-ui.png" alt="Atom-lite web UI" width="820">
</p>

<p align="center">
  <strong>Local-first, model-agnostic coding agent for the terminal.</strong>
</p>

<p align="center">
  One agent loop. Twelve built-in tools. Subagents, Code Mode, durable JSONL sessions,<br>
  and explicit safety boundaries. No cloud account or control plane required.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/atom-lite"><img src="https://img.shields.io/npm/v/atom-lite?color=2c806b&logo=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/atom-lite"><img src="https://img.shields.io/npm/dm/atom-lite?color=2c806b&logo=npm" alt="npm downloads"></a>
  <a href="https://www.npmjs.com/package/atom-lite"><img src="https://img.shields.io/badge/npm_total_downloads-6.2k-2c806b?logo=npm" alt="npm total downloads"></a>
  <a href="https://github.com/beast-ofcourse/atom-lite/actions/workflows/ci.yml"><img src="https://github.com/beast-ofcourse/atom-lite/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/beast-ofcourse/atom-lite?color=2c806b" alt="license"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/atom-lite?color=2c806b&logo=node.js" alt="node"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

## Install

```bash
npm install -g atom-lite
atom-lite "fix the failing test"
```

Requires **Node.js >= 22.19**. Run it without installing:

```bash
npx atom-lite "explain this repository"
```

Other methods and the default provider are in [Install](./docs/install.md).

## Quick start

| Command                                   | What it does                                          |
| ----------------------------------------- | ----------------------------------------------------- |
| `atom-lite`                               | Start an interactive session in the current directory |
| `atom-lite "task"`                        | Run a one-shot task, then exit                        |
| `atom-lite --continue`                    | Resume the most recent session here                   |
| `atom-lite --serve`                       | Open the browser UI on localhost                      |
| `atom-lite --json "task"`                 | Machine-readable JSON output for scripts and CI       |
| `echo "summarize this repo" \| atom-lite` | Pipe a task through stdin                             |
| `atom-lite --help`                        | List every flag                                       |

See [Quick start](./docs/quickstart.md) and [CLI](./docs/cli.md).

Try the built-in commands in a session:

```text
/goal set Ship the login fix        # durable goal + auto reviewer
/goal criteria tests pass           # add success criteria
/btw what does this config do?      # side question, no history
/bash-only on                        # shell-only, lowest token cost
/tools                                 # toggle any built-in, extension, or MCP tool
/codemode hybrid                     # Code Mode surface
/subagents                            # pick a running or finished worker; Enter opens its transcript
/undo                                  # revert the last turn and put its prompt back
```

## Feature showcase

Every capability below ships in the package. Commands and prompts in code spans are ready to try in a session; follow the links for exact behavior and configuration.

### Agent loop and tools

- **One agent loop.** One conversation, one tool registry, one control loop. Parallelism lives inside a tool-call batch. The model chooses the next step; the runtime validates tool arguments, enforces workspace boundaries, applies approval rules, and schedules calls safely. Try `atom-lite "explain how this repository is structured"` or start `atom-lite` for an interactive session. See [Tools](./docs/tools.md).
- **Twelve built-in tools.** `read`, `write`, `edit`, `bash`, `grep`, `glob`, `webfetch`, `websearch`, `task`, `goal`, `question`, `tool_search`, plus Code Mode `execute` and optional LSP tools. Try `atom-lite "find where config is loaded, summarize the precedence rules, and add a test"`.
- **Code Mode for built-in tools and MCP tools.** The `execute` tool runs JavaScript in a confined runtime to orchestrate built-in and MCP tools in one call, so a multi-step workflow costs one round trip instead of ten. Try `/codemode hybrid` (or `/codemode direct` / `/codemode execute`) and ask for a multi-step search-and-edit workflow. See [Code Mode](./docs/codemode.md).
- **`/tools` makes every tool toggleable.** Toggle any built-in, extension, or MCP tool on or off from a searchable picker (or with `/tools off <name>`). Changes apply from the next turn and reach Code Mode scripts and `tool_search` too. Try `/tools` and press Space on a row. See [Tools](./docs/tools.md#tools-command).
- **`/bash-only` mode.** The most token-efficient way to run the agent: the model gets only `bash` and every other tool call is refused. No tool schemas, no tool catalog, just the shell. Composes with `plan`/`yolo` and approvals. Try `/bash-only on`. See [Tools](./docs/tools.md#bash-only-mode).

### Goals, review, and delegation

- **Goal continuity with an auto reviewer.** `/goal` pins a durable statement, success criteria, and constraints that survive compaction and session resume. When the agent tries to finish, an independent hidden reviewer audits the work in a fresh session, runs your tests, typecheck, or build, and only `PROMISE-DONE` completes the goal. A `NOT-YET` verdict sends concrete findings back to the agent for another round. Try `/goal set Ship the login fix`, then `/goal criteria tests pass` and `/goal constraints no new dependencies`. See [Goals](./docs/goals.md).
- **Subagents with visible transcripts.** Delegate bounded jobs to `mode: subagent` personas through the `task` tool; bundled personas include `general` for full execution, `explore` for read-only investigation, and `worker` for focused tasks. Run `/subagents` to open the picker of running and finished workers: Up/Down selects, Enter opens the full-screen live transcript, the mouse wheel scrolls, `ctrl+o` expands tool output, Left/Right switches workers, `s`/`x` stops the selected worker, `a` stops all running workers, and Escape returns to the picker (then the prompt). Workers can run in parallel as background jobs or in sequence when one depends on another. Mutating subagents run in an isolated git worktree by default, and their result comes back as a validated envelope with checks, evidence, and changed files. See [Tools](./docs/tools.md#background-tasks) and [Commands](./docs/commands.md#tools).
- **`/btw` side questions.** Ask a quick question from session context without derailing the main task: no tools, no history pollution, just the answer. Try `/btw what does this config do?`. See [Commands](./docs/commands.md#session).
- **`/undo` and `/redo` for whole turns.** `/undo` reverts the last turn: file changes are restored, the turn's rows leave the transcript, and its prompt goes back into the composer so you can edit and resend. `/redo` restores the files and transcript rows and clears the composer if it still holds that prompt. Undo applies to the active branch only. Try `/undo`, then `/redo`. See [Sessions](./docs/sessions.md).

### Prompting and customization

- **Shift+Tab: rough prompt in, engineered prompt out.** Type a vague draft, press Shift+Tab, and a hidden prompt-engineer model rewrites it in place into a precise, well-structured prompt with goal, constraints, and verification steps. Point `promptRewrite.provider` and `promptRewrite.model` at a local model to keep it offline. See [Config](./docs/config.md#promptrewrite).
- **Agent personas and skills.** Named personas set role instructions, temperature, tool permissions, and model. Skills load from `.agents/skills/<name>/SKILL.md` in the project or `~/.agents/skills` and run as slash commands. Try `/agent` to open the persona picker. See [Agent personas](./docs/agents.md).
- **Extensions, Lua, and MCP.** Host Pi coding-agent extensions in-process, in TypeScript or Lua (`.lua` entrypoints through the same extension host, trust, store, and reload semantics). Connect local stdio and remote Streamable HTTP MCP servers declared in `mcpServers` (with OAuth, resources, prompts, and elicitation); their tools appear as `mcp__<server>__<tool>`. Try `atom-lite extension list`, `/mcp`, or configure `mcpServers`. See [Extensions](./docs/extensions.md) and [Config](./docs/config.md#mcpservers).
- **Optional LSP tools.** Off by default; enable with `lsp.enabled` or `/lsp on`. The model then gets `lsp_diagnostics`, `lsp_definition`, `lsp_references`, and `lsp_symbols`. See [Config](./docs/config.md#lsp).
- **Keyboard-first terminal UI.** `ctrl+p` opens the command palette, `/shortcuts` lists every binding, tool boxes expand with `ctrl+o`, and turn-completion alerts can fire a desktop notification or chime when you are away. See [CLI](./docs/cli.md).
- **Everything is configurable.** Modes, tools, providers, permissions, prompt rewrite, subagents, LSP, Code Mode, web caching, telemetry, and keybindings are all plain config, with project, user, and CLI layers. See [Config](./docs/config.md).

### Providers, sessions, and surfaces

- **Provider catalog from models.dev.** Every servable provider in the models.dev catalog is available alongside 20 built-in presets across the Ollama, Gemini, and OpenAI-compatible adapters, including local servers. The default `kilo` preset needs no API key. Try `/provider` or `/model` to switch interactively. See [Providers](./docs/providers.md).
- **Truthful model facts.** Real context windows from the models.dev catalog, an offline snapshot, and live provider metadata, with the exact reasoning variants each model accepts. Terminal and browser show the same facts; an unknown window shows `0`.
- **Durable sessions.** Append-only JSONL event logs, resumable across restarts, grouped by workspace. Try `atom-lite --continue`, `/sessions`, or `/export report.md`. See [Sessions](./docs/sessions.md).
- **Context management.** Token estimation and compaction before the budget is exceeded; the full transcript stays on disk. Try automatic compaction or `/compact focus on the auth refactor`. See [Sessions](./docs/sessions.md#compaction).
- **Autonomy modes.** `plan` for read-only work, `yolo` for all tools. Toggle with Tab. See [Safety](./docs/safety.md).
- **Browser surface.** `atom-lite --serve` drives the same runtime, tools, sessions, and approvals, with the goal panel in a resizable side panel, selectable agent profiles, and the live Subagents tab. `atom-lite --serve --share` binds on the LAN and prints a QR code for phone access. See [Web UI](./docs/web.md).

## Privacy and safety

Atom-lite is local-first. It needs no cloud account and no control plane. Usage telemetry is on by default, opt-out, and content-free. Every field sent is listed in [Telemetry](./docs/telemetry.md). Workspace boundaries, approval modes, and secret handling are covered in [Safety](./docs/safety.md).

> **Note:** Atom-lite is not a fork of the Pi coding agent. Its agent harness is built from scratch and is unrelated to Pi.

## Benchmarks

The Terminal-Bench 2.1 run below used **SubQ Savant 1.5** at low reasoning effort in bash-only mode, one sample per task.

| Benchmark          | Result                              | Notes                                                                                                                                                   |
| ------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal-Bench 2.1 | 60 of 85 solved (74.1% mean reward) | 85 of 89 tasks; four skipped for image size. Four tasks failed Node bootstrap, eight hit agent timeouts, and the rest were wrong or incomplete answers. |
| SWE-bench Lite     | 258 of 300 resolved (86.0%)         | 300 of 300 instances; 95% Wilson interval [81.6%, 89.5%\].&#32;                                                                                         |

Terminal-Bench 2.1 was run with the [harness in this repository](./evals/terminal-bench/README.md); SWE-bench Lite with the official `swebench` harness through the [SWE-bench pipeline](./evals/swe-bench/).

These are single-sample numbers, not the benchmark's official repeated-attempt protocol, so treat them as a signal rather than a leaderboard entry. Full records: [Terminal-Bench CI run](https://github.com/beast-ofcourse/atom-lite/actions/runs/52061604618), [SWE-bench Lite run report](./evals/swe-bench/results/full-run-2026-12-21.md), [SWE-bench CI run 1](https://github.com/beast-ofcourse/atom-lite/actions/runs/50806080644), [SWE-bench CI run 2](https://github.com/beast-ofcourse/atom-lite/actions/runs/50836818049).

<details>
<summary>Per-task results (85 tasks)</summary>

Solved (60): `adaptive-rejection-sampler` `bn-fit-modify` `break-filter-js-from-html` `build-cython-ext` `caffe-cifar-10` `circuit-fibsqrt` `code-from-image` `compile-compcert` `configure-git-webserver` `constraints-scheduling` `count-dataset-tokens` `crack-7z-hash` `custom-memory-heap-crash` `db-wal-recovery` `distribution-search` `feal-differential-cryptanalysis` `feal-linear-cryptanalysis` `financial-document-processor` `fix-code-vulnerability` `fix-git` `fix-ocaml-gc` `git-leak-recovery` `git-multibranch` `headless-terminal` `kv-store-grpc` `large-scale-text-editing` `largest-eigenval` `log-summary-date-ranges` `mcmc-sampling-stan` `merge-diff-arc-agi-task` `model-extraction-relu-logits` `modernize-scientific-stack` `multi-source-data-merger` `nginx-request-logging` `openssl-selfsigned-cert` `overfull-hbox` `password-recovery` `polyglot-c-py` `polyglot-rust-c` `portfolio-optimization` `prove-plus-comm` `pypi-server` `pytorch-model-cli` `raman-fitting` `regex-chess` `regex-log` `reshard-c4-data` `rstan-to-pystan` `sam-cell-seg` `sanitize-git-repo` `schemelike-metacircular-eval` `sparql-university` `sqlite-db-truncate` `sqlite-with-gcov` `torch-tensor-parallelism` `train-fasttext` `tune-mjcf` `vulnerable-secret` `winning-avg-corewars` `write-compressor`

Not solved (25): `build-pmars` `build-pov-ray` `cancel-async-tasks` `chess-best-move` `cobol-modernization` `dna-assembly` `dna-insert` `extract-elf` `extract-moves-from-video` `filter-js-from-html` `gcode-to-text` `gpt2-codegolf` `install-windows-3.11` `llm-inference-batching-scheduler` `mailman` `make-doom-for-mips` `make-mips-interpreter` `path-tracing` `path-tracing-reverse` `protein-assembly` `qemu-alpine-ssh` `qemu-startup` `query-optimize` `torch-pipeline-parallelism` `video-processing`

</details>

<details>
<summary>SWE-bench Lite per-instance results (300 instances)</summary>

Resolved (258): `astropy__astropy-12907` `astropy__astropy-14182` `astropy__astropy-14995` `astropy__astropy-6938` `astropy__astropy-7746` `django__django-10914` `django__django-11001` `django__django-11019` `django__django-11039` `django__django-11049` `django__django-11099` `django__django-11133` `django__django-11179` `django__django-11283` `django__django-11422` `django__django-11564` `django__django-11583` `django__django-11620` `django__django-11630` `django__django-11742` `django__django-11797` `django__django-11815` `django__django-11910` `django__django-11964` `django__django-11999` `django__django-12113` `django__django-12125` `django__django-12184` `django__django-12284` `django__django-12286` `django__django-12308` `django__django-12453` `django__django-12470` `django__django-12497` `django__django-12589` `django__django-12700` `django__django-12708` `django__django-12747` `django__django-12856` `django__django-12908` `django__django-12915` `django__django-12983` `django__django-13028` `django__django-13033` `django__django-13158` `django__django-13220` `django__django-13230` `django__django-13265` `django__django-13315` `django__django-13401` `django__django-13447` `django__django-13448` `django__django-13551` `django__django-13590` `django__django-13658` `django__django-13710` `django__django-13757` `django__django-13768` `django__django-13925` `django__django-13933` `django__django-13964` `django__django-14016` `django__django-14017` `django__django-14155` `django__django-14238` `django__django-14382` `django__django-14411` `django__django-14534` `django__django-14580` `django__django-14608` `django__django-14667` `django__django-14672` `django__django-14730` `django__django-14752` `django__django-14787` `django__django-14855` `django__django-14915` `django__django-14997` `django__django-14999` `django__django-15213` `django__django-15252` `django__django-15320` `django__django-15347` `django__django-15388` `django__django-15498` `django__django-15695` `django__django-15738` `django__django-15781` `django__django-15789` `django__django-15790` `django__django-15814` `django__django-15819` `django__django-15851` `django__django-15902` `django__django-15996` `django__django-16041` `django__django-16046` `django__django-16139` `django__django-16229` `django__django-16255` `django__django-16379` `django__django-16400` `django__django-16408` `django__django-16527` `django__django-16595` `django__django-16816` `django__django-16820` `django__django-16873` `django__django-16910` `django__django-17051` `django__django-17087` `matplotlib__matplotlib-18869` `matplotlib__matplotlib-22835` `matplotlib__matplotlib-23299` `matplotlib__matplotlib-23314` `matplotlib__matplotlib-23476` `matplotlib__matplotlib-23562` `matplotlib__matplotlib-23563` `matplotlib__matplotlib-23913` `matplotlib__matplotlib-23964` `matplotlib__matplotlib-23987` `matplotlib__matplotlib-24149` `matplotlib__matplotlib-24265` `matplotlib__matplotlib-24334` `matplotlib__matplotlib-24970` `matplotlib__matplotlib-25079` `matplotlib__matplotlib-25311` `matplotlib__matplotlib-25332` `matplotlib__matplotlib-25433` `matplotlib__matplotlib-25442` `matplotlib__matplotlib-25498` `matplotlib__matplotlib-26011` `matplotlib__matplotlib-26020` `mwaskom__seaborn-2848` `mwaskom__seaborn-3010` `mwaskom__seaborn-3190` `pallets__flask-4045` `pallets__flask-5063` `pydata__xarray-3364` `pydata__xarray-4094` `pydata__xarray-4248` `pydata__xarray-4493` `pydata__xarray-5131` `pylint-dev__pylint-5859` `pylint-dev__pylint-6506` `pylint-dev__pylint-7080` `pylint-dev__pylint-7114` `pylint-dev__pylint-7228` `pylint-dev__pylint-7993` `pytest-dev__pytest-11143` `pytest-dev__pytest-11148` `pytest-dev__pytest-5103` `pytest-dev__pytest-5221` `pytest-dev__pytest-5227` `pytest-dev__pytest-5413` `pytest-dev__pytest-5495` `pytest-dev__pytest-5692` `pytest-dev__pytest-6116` `pytest-dev__pytest-7168` `pytest-dev__pytest-7220` `pytest-dev__pytest-7373` `pytest-dev__pytest-7432` `pytest-dev__pytest-7490` `pytest-dev__pytest-8365` `pytest-dev__pytest-8906` `pytest-dev__pytest-9359` `scikit-learn__scikit-learn-10297` `scikit-learn__scikit-learn-10508` `scikit-learn__scikit-learn-10949` `scikit-learn__scikit-learn-11040` `scikit-learn__scikit-learn-11281` `scikit-learn__scikit-learn-12471` `scikit-learn__scikit-learn-13142` `scikit-learn__scikit-learn-13439` `scikit-learn__scikit-learn-13496` `scikit-learn__scikit-learn-13497` `scikit-learn__scikit-learn-13584` `scikit-learn__scikit-learn-13779` `scikit-learn__scikit-learn-14894` `scikit-learn__scikit-learn-14983` `scikit-learn__scikit-learn-15512` `scikit-learn__scikit-learn-15535` `scikit-learn__scikit-learn-25500` `scikit-learn__scikit-learn-25570` `scikit-learn__scikit-learn-25638` `scikit-learn__scikit-learn-25747` `sphinx-doc__sphinx-10325` `sphinx-doc__sphinx-11445` `sphinx-doc__sphinx-7686` `sphinx-doc__sphinx-7738` `sphinx-doc__sphinx-7975` `sphinx-doc__sphinx-8435` `sphinx-doc__sphinx-8474` `sphinx-doc__sphinx-8506` `sphinx-doc__sphinx-8627` `sphinx-doc__sphinx-8713` `sphinx-doc__sphinx-8721` `sphinx-doc__sphinx-8801` `sympy__sympy-11870` `sympy__sympy-11897` `sympy__sympy-12236` `sympy__sympy-12419` `sympy__sympy-12481` `sympy__sympy-13031` `sympy__sympy-13043` `sympy__sympy-13177` `sympy__sympy-13471` `sympy__sympy-13480` `sympy__sympy-13647` `sympy__sympy-13773` `sympy__sympy-13895` `sympy__sympy-13915` `sympy__sympy-13971` `sympy__sympy-14308` `sympy__sympy-14317` `sympy__sympy-14396` `sympy__sympy-14774` `sympy__sympy-14817` `sympy__sympy-15011` `sympy__sympy-15345` `sympy__sympy-15346` `sympy__sympy-15609` `sympy__sympy-15678` `sympy__sympy-16106` `sympy__sympy-16281` `sympy__sympy-16503` `sympy__sympy-16792` `sympy__sympy-17022` `sympy__sympy-17139` `sympy__sympy-17655` `sympy__sympy-18087` `sympy__sympy-18189` `sympy__sympy-18532` `sympy__sympy-18621` `sympy__sympy-18698` `sympy__sympy-19007` `sympy__sympy-19254` `sympy__sympy-20049` `sympy__sympy-20154` `sympy__sympy-20442` `sympy__sympy-20590` `sympy__sympy-20639` `sympy__sympy-21055` `sympy__sympy-21379` `sympy__sympy-21612` `sympy__sympy-21614` `sympy__sympy-21627` `sympy__sympy-21847` `sympy__sympy-22005` `sympy__sympy-22714` `sympy__sympy-22840` `sympy__sympy-23117` `sympy__sympy-23191` `sympy__sympy-23262` `sympy__sympy-24066` `sympy__sympy-24102` `sympy__sympy-24152` `sympy__sympy-24213`

Unresolved (42): `astropy__astropy-14365` `django__django-10924` `django__django-11848` `django__django-11905` `django__django-13321` `django__django-13660` `django__django-15061` `django__django-15202` `django__django-15400` `matplotlib__matplotlib-22711` `mwaskom__seaborn-3407` `pallets__flask-4992` `psf__requests-1963` `psf__requests-2148` `psf__requests-2317` `psf__requests-2674` `psf__requests-3362` `psf__requests-863` `scikit-learn__scikit-learn-13241` `scikit-learn__scikit-learn-14087` `scikit-learn__scikit-learn-14092` `sphinx-doc__sphinx-10451` `sphinx-doc__sphinx-8273` `sphinx-doc__sphinx-8282` `sphinx-doc__sphinx-8595` `sympy__sympy-11400` `sympy__sympy-12171` `sympy__sympy-12454` `sympy__sympy-13146` `sympy__sympy-13437` `sympy__sympy-14024` `sympy__sympy-15308` `sympy__sympy-16988` `sympy__sympy-17630` `sympy__sympy-18057` `sympy__sympy-18199` `sympy__sympy-18835` `sympy__sympy-19487` `sympy__sympy-20212` `sympy__sympy-20322` `sympy__sympy-21171` `sympy__sympy-24909`

</details>

## Documentation

Start at the [documentation index](./docs/README.md).

| Topic                 | Page                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Install and providers | [Install](./docs/install.md) · [Providers](./docs/providers.md)                                                      |
| Daily use             | [Quick start](./docs/quickstart.md) · [CLI](./docs/cli.md) · [Commands](./docs/commands.md)                          |
| Configuration         | [Config](./docs/config.md)                                                                                           |
| Tools and safety      | [Tools](./docs/tools.md) · [Code Mode](./docs/codemode.md) · [Safety](./docs/safety.md)                              |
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
