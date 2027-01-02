# Documentation

Atom-lite is a local-first, model-agnostic coding agent for the terminal. These pages document shipped behavior; commands and prompts in code spans are copy-pasteable.

## Feature showcase

Start with a capability, then follow the link for exact behavior, flags, and configuration.

| Feature                         | Try it                                                                         | What you get                                                                                                                                                                                                                | Deep dive                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Interactive or one-shot agent   | `atom-lite` or `atom-lite "fix the failing test"`                              | One agent loop with streaming output, tool calls, and session persistence                                                                                                                                                   | [Quick start](./quickstart.md), [CLI](./cli.md)                                                                |
| Twelve built-in tools           | `atom-lite "find where config is loaded and summarize its precedence"`         | `read`, `write`, `edit`, `bash`, `grep`, `glob`, `webfetch`, `websearch`, `task`, `goal`, `question`, `tool_search` with safe scheduling                                                                                    | [Tools](./tools.md)                                                                                            |
| Code Mode                       | `/codemode hybrid`                                                             | Run JavaScript that orchestrates built-in and MCP tools in one tool round trip; also `direct` and `execute` surfaces                                                                                                        | [Code Mode](./codemode.md)                                                                                     |
| Tool picker                     | `/tools`, `/tools off websearch`                                               | Toggle any built-in, extension, or MCP tool; changes apply from the next turn                                                                                                                                               | [Tools](./tools.md#tools-command)                                                                              |
| Bash-only mode                  | `/bash-only on`                                                                | Model sees only `bash`; no other tool schemas or tool catalog                                                                                                                                                               | [Tools](./tools.md#bash-only-mode)                                                                             |
| Goals with an auto reviewer     | `/goal set Ship the login fix`, then `/goal criteria tests pass`               | Durable goal, criteria, and constraints that survive compaction/resume; independent reviewer gates completion                                                                                                               | [Goals](./goals.md)                                                                                            |
| Subagents with live transcripts | Delegate through `task` (`agent: "general"` or `"explore"`), then `/subagents` | Picker lists running and finished workers; Enter opens a full-screen transcript with mouse-wheel scrolling, `ctrl+o` tool expansion, Left/Right worker switching, `s`/`x` stop, `a` stop all, and Escape back to the picker | [Agents](./agents.md#subagent-personas), [Tools](./tools.md#background-tasks), [Commands](./commands.md#tools) |
| `/btw` side questions           | `/btw what does this config do?`                                               | Quick answer from session context with no tools and no history pollution                                                                                                                                                    | [Commands](./commands.md#session)                                                                              |
| Undo and redo                   | `/undo`, then `/redo`                                                          | Revert or restore a whole turn, including file changes and transcript rows                                                                                                                                                  | [Sessions](./sessions.md)                                                                                      |
| Durable sessions                | `atom-lite --continue`, `/sessions`, `/export report.md`                       | Append-only JSONL logs, workspace grouping, search, resume, Markdown/JSON/HTML export                                                                                                                                       | [Sessions](./sessions.md)                                                                                      |
| Context management              | Automatic, or `/compact focus on the auth refactor`                            | Token estimation and compaction before the budget is exceeded while the full transcript stays on disk                                                                                                                       | [Sessions](./sessions.md#compaction)                                                                           |
| Prompt rewrite                  | Type a rough draft and press `Shift+Tab`                                       | Rewrites the draft into a structured prompt with goal, constraints, and verification steps                                                                                                                                  | [Config](./config.md#promptrewrite)                                                                            |
| Agent personas and skills       | `/agent`, or add `.agents/skills/<name>/SKILL.md`                              | Named roles with instructions, permissions, and model; skills run as slash commands                                                                                                                                         | [Agent personas](./agents.md)                                                                                  |
| Extensions, Lua, and MCP        | `atom-lite extension list`, `/mcp`, or `mcpServers` config                     | In-process TypeScript/Lua extensions plus stdio and Streamable HTTP MCP servers                                                                                                                                             | [Extensions](./extensions.md), [Config](./config.md#mcpservers)                                                |
| Optional LSP tools              | `/lsp on`                                                                      | `lsp_diagnostics`, `lsp_definition`, `lsp_references`, `lsp_symbols` for matching files                                                                                                                                     | [Config](./config.md#lsp)                                                                                      |
| Providers and local models      | `/provider`, `/model`, `/variants`                                             | models.dev catalog plus built-in presets and local Ollama/OpenAI-compatible servers                                                                                                                                         | [Providers](./providers.md)                                                                                    |
| Plan / yolo and safety          | `Tab`, approvals, workspace boundaries                                         | Read-only `plan` mode or full `yolo`, with approvals, trust, and secret handling                                                                                                                                            | [Safety](./safety.md), [CLI](./cli.md)                                                                         |
| Daemon service                  | `atom-lite service start`, then `atom-lite service pair`                       | Per-user background HTTP + SSE service hosting multi-workspace sessions, turn auto-resume, persistent terminals, pairing links, and optional remote tunnel                                                                  | [Daemon service](./daemon.md)                                                                                  |
| Web UI                          | `atom-lite service pair`, or `atom-lite serve --share`                         | Equal multi-tab browser UI over HTTP + SSE with workbench previews, persistent terminals, approvals, tools, and Subagents tab                                                                                               | [Web UI](./web.md)                                                                                             |
| Turn-completion alerts          | `ui.attention` config                                                          | Desktop notification and/or chime when a turn finishes while the terminal is unfocused                                                                                                                                      | [CLI](./cli.md#turn-completion-alerts), [Config](./config.md#turn-completion-alerts)                           |

## Get started

- [Install](./install.md) — package managers, standalone binaries, the default provider.
- [Quick start](./quickstart.md) — first session, one-shot tasks, stdin, first prompt.
- [CLI](./cli.md) — flags, the terminal interface, keybindings, modes.

## Use

- [Commands](./commands.md) — slash commands and the command palette.
- [Tools](./tools.md) — the built-in tool set and how calls are scheduled.
- [Code Mode](./codemode.md) — scripts, surface modes, catalog, fetch, and job lifetime.
- [Sessions](./sessions.md) — resume, search, export, compaction.
- [Goals](./goals.md) — goal statement, criteria, pause and resume, completion gate.
- [Safety](./safety.md) — workspace boundaries, approvals, trust, secrets.
- [Telemetry](./telemetry.md) — exactly what is sent, the opt-outs, identity, retention, and erasure.

## Customize

- [Config](./config.md) — every field, default, scope, and precedence rule.
- [Providers](./providers.md) — adapter types, credentials, model selection.
- [Agent personas](./agents.md) — persona files, frontmatter, permissions.
- [Extensions](./extensions.md) — discovery, trust, tool and UI tiers.
- [Extensions](./cli.md#extensions) — install, inspect, and remove extensions from the CLI.
- [Daemon service](./daemon.md) — per-user background service, CLI commands, persistent terminals, auth, and remote access.
- [Web UI](./web.md) — daemon-hosted browser UI, pairing, share mode, workbench tabs, and reconnects.

## Reference

- [Troubleshooting](./troubleshooting.md) — common failures and exact fixes.
- [Test suite](../tests/README.md) — test layers and conventions.
- [Product context](../PRODUCT.md) — users, positioning, principles.
- [CHANGELOG](../CHANGELOG.md) — release history.

## Contribute

- [CONTRIBUTING](../CONTRIBUTING.md) — setup, checks, commit style, review.
- [Evals](./eval.md) — task format, suites, graders, commands, metrics, artifacts, transcript review.
- [Security policy](../SECURITY.md) — supported versions and private reporting.

Architecture decision records are private to maintainers and ignored by git. Do not link to them from published docs.
