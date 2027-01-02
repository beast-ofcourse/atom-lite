# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Every release increments the patch number, regardless of change size: `0.18.0`
becomes `0.18.1`. Explicitly requested minor versions are the exception.

## v1.1.8 — 2027-01-03

### Added

- `daemon`: per-user background service (`atom-lite service start`, alias `atom-lite daemon`) that hosts sessions, workspaces, tools, MCP servers, LSP clients, and optional persistent terminals over HTTP JSON and Server-Sent Events. It listens on `127.0.0.1:7317` by default, publishes an owner-only `<state>/service.json` registration, keeps settings in `<config>/service.json`, and supports `start`, `stop`, `restart`, `status`, `health`, `sessions`, `logs`, `get`, `set`, `unset`, and `pair`.
- `daemon`: multi-session and multi-workspace hosting with up to 32 concurrent sessions, idle-session sweeping, per-session `.jsonl.lock` ownership, shared daemon-wide MCP servers, usage ledger, and telemetry, plus per-workspace config, persona, skill, and LSP caches.
- `daemon`: turn journal for crash safety that records an in-flight persisted turn and resumes it automatically after a daemon restart or crash (up to 10 attempts).
- `daemon`: companion `pty-daemon` for persistent browser workbench terminals, with single-use handoff tickets so running shells and replay buffers survive `atom-lite service restart` and CLI version upgrades.
- `daemon`: authentication and access control for every `/api/*` route and workbench asset through Basic, Bearer, query token, header, or cookie credentials; single-use 5-minute pairing links (`atom-lite service pair`) that mint 30-day `HttpOnly` session cookies; strict `Host`/`Origin` checks; CORS allowlists; and an optional end-to-end encrypted remote tunnel via `service pair --remote`.
- `cli`: `atom-lite serve [port]` foreground server with `--hostname`, `--cors`, `--service`, `--stdio`, `--share`, `--no-qr`, `--no-browser`, `--workspace`, and `--theme`; `--serve` remains a legacy alias. Runs gain `--standalone`, `--server URL`, `ATOM_LITE_STANDALONE`, and `ATOM_LITE_PASSWORD`.
- `cli`: interactive TUI is daemon-first; headless and one-shot runs reuse a compatible daemon or spawn an ephemeral `serve --stdio` server. Closing the terminal no longer terminates background sessions or persistent workbench shells.
- `web`: browser UI migrated to daemon HTTP JSON and SSE transport (`web/transport.js`); connected browser tabs, TUI windows, and SDK clients are equal peers that can prompt, steer, answer approvals and questions, switch models and modes, and open terminals. Workbench file routes are scoped with `?workspace=`.
- `client`: daemon client SDK with `AtomLiteClient`, SSE parsing, server resolution, `RemoteSession` and `RemoteRuntime`, a daemon-backed headless runner, and a TUI daemon bridge.
- `goal`: redesigned goal flow with a 6-phase FSM (`draft`, `active`, `verifying`, `paused`, `needs_attention`, `complete`), structured criteria with stable IDs and live status, completed-goal history and archival, legacy state migration, and pause/resume race protection that discards stale verdicts.
- `goal`: unified `/goal` parser across TUI, Web, daemon, and headless CLI with direct `/goal <statement>`, inline `--criteria`, `--check`, `--constraints`, `--draft`, and `draft`, `start`, `new`, `edit`, `verify`, `history`, `add-criterion`, `rm-criterion`, `pause`, `resume`, `complete`, `clear`, and `status` subcommands; TUI and Web include interactive goal composers.
- `goal`: Tier-1 deterministic command checks through per-criterion `[cmd: ...]` or `--check`, with async execution, timeout and process-group abort cleanup, live statuses, fast-fail feedback, and deterministic completion when every criterion is a passing check.
- `goal`: Tier-2 independent CodeMode reviewer with a strict read-only git/bash allowlist, structured `submit_verdict` tool, async HEAD-aware work fingerprints, prior-round findings, bounded review rounds, and typed `goal_feedback` context markers. Configure budgets with `goal.maxReviewRounds` (default `2`), `goal.maxCheckFixRounds` (default `3`), `goal.reviewerTimeoutSec` (default `300`), and `goal.reviewerAllowWeb` (default `false`).
- `cli`: headless `--goal` runs with `--criteria`, `--check`, and `--constraints`; they exit `0` when the goal is complete and `2` when verification leaves it unverified or `needs_attention`, and `--json` includes the final goal object.
- `tui`, `web`: goal panels show phase, live per-criterion badges, open findings with `file:line`, constraints, review provenance, history count, inline editors, and Start, Verify, Pause/Resume, Complete, and Clear actions.
- `cli`: clicking a user message in the TUI opens a popover to undo to before that message (restoring files), undo without reverting files, or fork a new session from there. Restored messages support fork only, and multi-turn undo/redo stacks stay consistent.
- `cli`: `/subagents` opens a searchable picker of running and recently finished workers; Enter opens the live full-screen transcript and Escape returns to the picker.
- `agents`: bundled `general` and `explore` subagent personas alongside `worker`.
- `web`: the composer now has a circular context gauge with a popover showing the real context breakdown and cumulative usage; the sidebar context panel, `@` and `/` buttons, and composer focus outline were removed.
- `web`: the context popover includes a Compact context action; compaction accepts an optional focus, locks conflicting mutations while running, survives reconnects, and reports explicit failures.
- `web`: main-pane live subagent thread view with a worker strip, running-worker filtering, task-card navigation, session-scoped rosters and transcripts, stale-response protection, and DOM-preserving updates that keep focus and expansion state.
- `agent`: core loop overhauled into an event-driven finite-state-machine architecture with `AgentEventBus`, `AsyncEventChannel`, `TurnStateMachine` (12 phases), `TurnSingleFlightGuard`, `TurnCommandInbox`, `StopGateTracker`, `LoopGuard` (exact repeats and period-2/3 oscillating doom loops), modular model executor, tool catalog, tool pipeline, session sync, and goal gate. New public APIs include `streamAgentTurn()`, `subscribe()`, `on()`, `once()`, `steer()`, `getTurnState()`, `isTurnActive()`, and `dispose()`, plus new turn, step, phase, execution-progress, steering, and loop-guard events.
- `agent`: failed model calls persist `model_error` events with provider, model, request id, and reason; replayed prompts carry a `retry_of` marker; the stop gate also fires after repeated tool failures; bash result metadata names the shell that ran the command; `websearch` surfaces challenge pages and consecutive empty results as errors with a short circuit breaker.
- `docs`: added `docs/daemon.md` and updated CLI, Web, config, goals, agents, tools, troubleshooting, README, and the docs index for the daemon, redesigned goals, subagent picker, and Web composer.
- `evals`: the Terminal-Bench runner accepts explicit task lists and saves agent sessions; added the 25-task run results document.

### Changed

- `cli`: the interactive TUI runs on the managed background daemon by default; `--standalone` or `ATOM_LITE_STANDALONE=1` forces an isolated ephemeral server, and `--server URL` attaches to an existing local or remote daemon.
- `cli`: `/subagents` replaced the side panel with a picker; `ctrl+g` and `keybindings.toggleSubagentPanel` were removed (`toggleSubagentPanel` is ignored with a warning).
- `web`: the single-controller and read-only-viewer tab model was replaced by equal-peer tabs over the shared daemon session.
- `config`: loaded Code Mode defaults now match the documented values: `runtime.codeMode.timeoutMs` is `120000` ms and `runtime.codeMode.maxToolCalls` is `500`.
- `config`: project config entries for `instructions` must be workspace-relative paths or globs that resolve inside the workspace; `extensions.installed` entries in project config must declare `scope: "project"`; `sessions.enabled`, `sessions.retentionDays`, and legacy `modelThinkingLevels` are user config only.
- `tests`: added the `test:budgets` script, temp-workspace cleanup, a 180-second test timeout, and split the monolithic Web protocol suite into topical files.

### Fixed

- `runtime`: failed cached-prefix compaction keeps instructions and does not duplicate history; skill messages survive compaction; budget truncation accounts for tool-definition tokens; background summaries no longer race inline compaction at the hard limit.
- `runtime`: `Snapshot.restoreToTree` protects `.git` and nested repositories; subdirectory snapshots share the parent Git object store; subagent worktree patches land in the correct subdirectory; plan mode blocks `task followup`; adopted background jobs wait for stdio close and keep per-job timeouts and rounds across restarts; `LockManager` canonical cache is bounded.
- `agent`: restoring a session with no usage clears stale context occupancy; compaction failures report the actual model and strategy; disabled MCP tools are no longer advertised in prompt metadata or instructions; small tool-output byte caps respect UTF-8 boundaries; the instruction baseline no longer reuses persisted event metadata.
- `tools`: `edit` and `write` replace files atomically; workspace containment accepts names beginning with `..` without treating them as parent escapes; package read access is limited to shipped `docs/` and `examples/`; `bash`, `webfetch`, `websearch`, Code Mode, and provider requests honor already-aborted turn signals; LSP tools reject paths and symlinks outside the workspace.
- `providers`: live retry policy enforces the 5-second 429 floor up to 60 seconds, caps `ETIMEDOUT` transport retries at three, ignores past HTTP-date `Retry-After` values, honors per-request model selection in Anthropic and Gemini adapters, parses plain-JSON Anthropic stream responses, and avoids sending requests for pre-aborted signals or after user cancellation.
- `mcp`: chained cross-origin redirects no longer restore credentials; multi-line SSE `data:` events parse correctly; the notification GET stream sends the negotiated protocol version; connect failures retain captured stderr; elicitation survives expired-session reconnects; `initialize` advertises only configured capabilities.
- `extensions`: tool arguments no longer treat `Object.prototype` names as supplied; extension factories are bounded by `handlerTimeoutMs`; Lua `extension_unload` handlers run before engine disposal; offline Git updates skip cleanly; colliding extension ids stay unique; `ExtensionStore.get()` only returns own keys; caret ranges follow semver for `0.x` versions; the test harness no longer reads or mutates real user config; project config cannot install or load user-scope extensions.
- `sessions`: Markdown export uses real newlines; JSON export stays parseable after secret redaction; same-name attachments saved in the same millisecond no longer overwrite each other; session titles ignore empty or image-only messages; search includes extension custom messages; appending at a non-current parent preserves the active projection; truncating a foreign-header session keeps its leading header.
- `cli`: a refused 11th `/attach` no longer blocks later sends; `/cd` clears pending attachments and refreshes `@` completion for the new workspace; clipboard import reports empty files correctly; mouse-wheel scrolling works in the subagent transcript view.
- `web`: disallowed `Host` values and cross-port `Origin` cookies are rejected; file writes require a matching revision and the controlling write capability; workspace-scoped file routes reject escaping paths and symlinks; images above the 20 MiB workspace file cap return `413`; pending approvals fail safe only when no client remains connected.
- `security`: project config can no longer inject absolute, URL, home-directory, or escaping instruction paths, disable session persistence, set legacy model thinking levels, or declare user-scope extensions; package read exceptions are limited to shipped docs and examples.
- `dependencies`: upgraded `htmlparser2` to `^12.0.0` and `ws` to `8.23.4` to resolve high-severity audit advisories.

### Performance

- `daemon`: SSE streams disable Nagle coalescing (`TCP_NODELAY`), idle sessions are swept and released, and goal fingerprinting hashes Git state asynchronously without blocking the daemon event loop.
- `runtime`: context-detail totals reuse cached layout totals without prefix hashing; streamed TUI diffs yield one tick after SSE tool-diff frames so incremental output paints promptly.
- `tests`: the speed-budget reporter, shared temp cleanup, split Web protocol suites, and hardened timing-sensitive fixtures reduce full-suite time and flakiness.

### Breaking

- `cli`: removed `keybindings.toggleSubagentPanel` and the `ctrl+g` subagent side panel; use `/subagents` to open the searchable picker.
- `web`: removed the single-controller/read-only-viewer tab model; all authenticated browser tabs now share control of the live daemon session.

## v1.1.7 — 2026-12-29

### Added

- `tui`: `@` file completion in the TUI composer now works without `fd` by falling back to a bounded workspace walk that skips `.git`, `node_modules`, `dist`, `build`, and `coverage`. Selected files and `/attach <path>` become prompt attachments (up to 10 files, 20 MB each) sent to the model as an `[Attached local files]` section while the transcript shows the plain prompt.
- `tui`: clipboard image and file paste into the composer via `keybindings.pasteImage` (default `ctrl+v`). Clipboard file paths or image bytes are read through the native clipboard helper, then `wl-paste` on Wayland or `xclip` on X11; clipboard images are saved under `.atom-lite/attachments/<session-id>/` and inserted as `@<path>`.
- `cli`: headless `atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]` exports any stored session; with no session id it exports the most recent session in the current workspace.
- `cli`, `web`: `/export --format html` produces a single self-contained HTML transcript with inline CSS, no external requests, session metadata, table of contents, rendered Markdown, collapsible thinking blocks, tool calls with arguments, tool results with diffs, and embedded images as data URIs. Model-provided HTML is escaped and unsafe link schemes are dropped.
- `tui`: opt-in turn-completion alerts under user-owned `ui.attention` (`notifications`, `sound`, `volume`, all off by default). Desktop notifications use OSC 777 (OSC 9 on Apple Terminal and iTerm2); the chime uses a native player with a terminal-bell fallback. Both fire only when the terminal is unfocused at turn completion, and notifications carry only the session title and a short completion or failure body.
- `web`: `/btw <question>` asks side questions from the current web conversation context in a Markdown dialog, without tools and without adding to the transcript or session history. It works while a turn is running, and bare `/btw` opens the same question input as the terminal.
- `web`: new Atom-lite brand and redesigned web interface with the open-orbit mark, bundled JetBrains Mono wordmark font (SIL OFL 1.1), Ember accent, opaque neutral surfaces with hairlines, and a kernel home easter egg. Brand kit assets live under `assets/brand/`.
- `web`: light and dark theme switches animate with a View Transitions circular clip-path reveal from the bottom-left corner, skipped for reduced motion and unsupported browsers.

### Changed

- `runtime`: `/undo` and `/redo` are conversation-only outside Git workspaces, and in broad folders such as the home directory. Synthetic Git snapshots are no longer created. Snapshot capture skips the filesystem root, home, temp, and its own synthetic root even inside a Git repository, and restore skips `.git` and nested repositories.
- `web`: `/export` now renders the transcript server-side through the same export module as `atom-lite export` instead of scraping the DOM, and is always redacted. `/export html` downloads the self-contained HTML version.
- `docs`: updated CLI, commands, config, sessions, safety, telemetry, and web docs for attachments, clipboard paste, export formats and the headless command, turn-completion alerts, web `/btw`, and brand assets.

### Fixed

- `runtime`: file undo no longer runs `git add -A` over the entire workspace on every turn, which could time out in large folders and risk clobbering nested repositories on restore.
- `web`: `@` mention references render once in the composer instead of duplicating across the mention overlay.

## v1.1.6 — 2026-12-28

### Changed

- `web`: terminal replay is bounded to 64,000 characters retained server-side, and replay frames are chunked on attach. Trimming happens only at safe boundaries so replay never starts inside an ANSI escape sequence, and the dropped-output notice is now a toast.
- `cli`: removed the `/agents` command, the `/help` alias `/?`, and the `/rename` alias `/session`. `/agent` is the single agent picker and `/rename` is the single session rename command. Telemetry allowlists and docs match.

### Fixed

- `web`: live terminal output keeps streaming after the replay cap is reached instead of stopping at 60,000 characters; only the retained replay buffer is trimmed.
- `web`: terminal output decodes multibyte UTF-8 characters split across chunks instead of emitting replacement characters.
- `web`: retrying a terminal connection restores the writer and leaves the restoring state, so replayed output after a retry is written and the pane reaches the live state.
- `web`: the composer rewrite bulb icon is centered inside its button.
- `goal`: `/goal pause` and `/goal resume` are accepted while a turn runs in both the TUI and the browser, with explicit notices for no goal, already paused, paused, resumed, and rearmed review states.

### Breaking

- `cli`: removed the `/agents` command, `/help` alias `/?`, and `/rename` alias `/session`; use `/agent`, `/help`, and `/rename` instead.

## v1.1.5 — 2026-12-27

### Added

- `tui`: declarative theme registry under `src/cli/themes/` with 36 built-in themes: the base `dark`, `light`, and `ansi` themes plus Dracula, Monokai, Nord, Solarized, Tokyo Night, Catppuccin, Gruvbox, Rosé Pine, Kanagawa, Everforest, One, GitHub, Ayu, Flexoki, Material, Vitesse, Zenburn, Night Owl, Synthwave 84, Min, PaperColor, High Contrast, and their light/dark counterparts. `/theme` and `--theme` accept any built-in name, and the picker lists every theme with its mode.
- `tui`: `/shortcuts` and `/usage` render as Markdown tables through pi-tui's Markdown renderer, preserving grouping, sorting, quota states, reset text, and costs. `src/markdown-table.ts` provides shared escaping for pipes and newlines.
- `web`: 23 WebUI theme families covering all 36 TUI theme names, each with light and dark token sets. Mode (`System / Light / Dark`) and Theme are independent axes and live in the Settings gear with `localStorage` persistence; the server seeds `data-theme-name` from the resolved TUI theme. Open terminals, inline previews, and Office spreadsheet previews repaint on mode or theme change.
- `runtime`: `task followup` sends another prompt to a subagent by task id or child session id, queued while it runs and otherwise reopening the same conversation for another round. Each subagent round emits a completion notice carrying the round number, child session id, and bounded last assistant text.
- `runtime`: `/undo` and `/redo` work outside Git repositories using private temporary snapshots stored outside the workspace. Snapshot capture and restore ignore Git `assume-unchanged` and `skip-worktree` index flags.
- `tui`: `alt+b` (configurable via `keybindings.backgroundShell`) moves a running foreground shell command from TUI shell mode, main-agent `bash`, or a foreground subagent's `bash` to the background job system. User-backgrounded commands tell the model what happened, completion notices route to the owning runtime, and TUI-only shell notices never enter agent context.
- `providers`: OpenCode-style retry policy for retryable provider failures: 10 retries with 2s exponential backoff capped at 10s, `Retry-After` honored up to 15 minutes, 3 transport timeout retries, and a separate one-hour budget for unreachable hosts. `x-should-retry` is supported, and the new `provider_retry` extension hook can force or veto a retry or override the delay.
- `eval`: Terminal-Bench defaults to SubQ Savant 1.5 in bash-only mode; workflow inputs expose provider, model, and bash-only, and the `subq` preset gains `subq-savant-1.5` model defaults.

### Changed

- `tui`: theme resolution, picker entries, command palette entries, and the web theme seed now come from the declarative registry. Adding a theme is one file in `src/cli/themes/` plus registration in `src/cli/themes/index.ts`.
- `web`: removed the `/theme` slash command; mode and theme change only from the Settings gear. Removed the sidebar footer theme toggle and its popover.
- `docs`: README expanded with built-in commands and feature overview; Terminal-Bench 2.1 result updated to 60 of 85 solved (74.1% mean reward) with SubQ Savant 1.5 in bash-only mode; web, config, CLI, and command docs updated for the theme registry, Settings gear, and background shell shortcut.

### Fixed

- `runtime`: snapshot capture and restore ignore Git index flags (`assume-unchanged`, `skip-worktree`) so undo and redo do not silently drop or restore wrong file contents.

### Breaking

- `context`: removed the repo map feature, including `context.repoMap` configuration and its injection into model input; remove any `context.repoMap` block from config.

## v1.1.4 — 2026-12-26

### Added

- `providers`: models.dev catalog support derives a provider preset for every servable catalog entry (OpenAI-compatible and Anthropic API shapes with a valid HTTPS or loopback HTTP URL), exposing hundreds of providers through `/provider` and `--provider` without per-provider code. Curated presets keep ownership of their slugs, the catalog is cached in the user cache directory for 24 hours, and the bundled `@opencode-ai/models` snapshot provides offline fallback.
- `providers`: native Anthropic Messages adapter (`type: "anthropic"`) with streaming SSE, tools, `tool_use` / `tool_result` conversion, thinking deltas, cache usage counters, and retry handling.
- `usage`: `/usage` now shows the session total, cache hit rate, cost, per-provider and per-model token rows, and live provider quota when an endpoint exists. Providers without a quota endpoint print `no usage endpoint`, endpoint-backed providers show `loading…` while resolving, and the same block renders even before any usage is recorded.
- `usage`: pricing resolution for every model: explicit `usage.prices` (`provider/model`, then bare model id), curated prefix overrides checked against provider pricing pages, then the exact provider's models.dev rates. Positive provider-reported `usage.cost` wins over table rates, and cross-provider rate borrowing is forbidden.
- `usage`: per-turn `usage` session events now persist the provider and the billed cost once at turn time, so resumed sessions and `/usage` never re-price history after rate changes.
- `usage`: quota parsers and endpoints for OpenCode Go, Z.ai, Anthropic subscription usage, and OpenAI platform usage.
- `tools`: `edit` supports batched replacements through `edits[]` and returns a bounded changed-lines diff in its result (capped at 3,000 characters, with a pointer to the file when cut).
- `tools`: re-enabling a disabled tool adds a one-shot `User-enabled tools (available again): <names>.` system hint to the next model request.
- `tools`: `bash` documents the foreground timeout contract, reports the effective `timeout_ms` when a command times out, and collapses carriage-return progress output to each line's final text in the visible result while keeping the raw artifact.
- `cli`, `web`: Anthropic-style providers share `/provider` setup, API key probing, model discovery, and web provider connection through the same preset machinery as OpenAI-compatible providers.
- `docs`: added catalog provider, pricing, quota, and `/usage` documentation plus `docs/tools.md` updates for the default tool surface, batched edit, and bash output behavior.

### Changed

- `agent`: the default system prompt is leaner and the default tool surface advertises `read`, `write`, `edit`, `bash`, and `tool_search`; `grep`, `glob`, `webfetch`, `websearch`, `task`, `goal`, and `question` are deferred and load through `tool_search`. Pass `--tools` to declare named tools directly.
- `cli`: provider labels, model pickers, web provider lists, and the command palette now resolve catalog-derived providers alongside curated presets.
- `providers`: `build` now copies JSON assets into `dist`; added `npm run model-catalog:generate` to regenerate the compact bundled catalog.
- `docs`: README benchmark section now states the Terminal-Bench 2.1 result reached 86% with SubQ Savant 1.4.

### Fixed

- `subagents`: background task storage is scoped to the active session so tasks from one session cannot leak into another.
- `cli`: refreshing the model picker no longer drops already listed models.
- `agent`: restored child tool declarations, discovery-off defaults, and the persona split after the lean default prompt change.
- `tools`: `edit` preserves line endings and reports a clear failure when a replacement batch is ambiguous or overlapping, without writing partial edits.

### Performance

- `cli`: deferred theme, mermaid, goal reviewer, and subagent coordinator imports; kept the activity and tools picker out of the headless import graph.
- `sessions`: cached log summaries, lazy search text, single-parse tree listings, shared parse for search listings, and tree active-path counts derived from serialized tails.
- `runtime`: reused the Git index for snapshots and skipped empty undo diffs.
- `context`: cached per-file repo map scans across rebuilds.
- `subagents`: used async metadata manifests for non-git isolation, skipped the redundant final manifest after read-only verification, and load TypeBox only when output schema validation runs.
- `providers`: resolved the bundled catalog from compact generated data instead of the full upstream JSON.

## v1.1.3 — 2026-12-25

### Added

- `web`: chat messages and Markdown file previews render LaTeX math with the locally vendored KaTeX 0.19.1. Inline `$...$` and `\(...\)`, display `$$...$$` and `\[...\]`, and fenced `math`, `latex`, and `tex` blocks render as math; currency `$`, code spans, escaped `\$`, and unclosed delimiters stay plain text. KaTeX runs with `trust: false`, so TeX cannot create links or raw HTML.
- `goal`: the completion reviewer can now run the project's existing test, typecheck, and build commands through `bash` instead of only read-only git inspection. Shell chaining, redirection, substitution, destructive commands, and mutating git or package-manager commands are blocked, and the reviewer falls back to reading and static verification when no test or build command exists.
- `subagents`: independent lifecycle and user-facing control in both interfaces. Stopping the parent turn leaves running subagents alive while still cancelling shell, image, and Code Mode jobs. The background task manager publishes sanitized subagent views on start, patch, settle, and cancel, and exposes scoped per-agent and stop-all operations. User-initiated cancellation aborts the child model turn and declared checks, preserves a pending worktree, and suppresses the parent auto-continue turn.
- `cli`: `/subagents` and the default `ctrl+g` keybinding focus a compact subagent side panel with arrow-key selection, `s`/`x` stop selected, `a` stop all, and Escape to return focus. A `subagents:<n>` status-line count shows active workers when the panel is closed.
- `web`: a Subagents workbench tab and header badge with a running count, live roster updates over WebSocket, expandable row details, per-row Stop and Stop all controls, `/subagents`, `ctrl/cmd+g`, and controller-only authorization for stop messages.
- `config`: user-config `keybindings.toggleSubagentPanel` (default `"ctrl+g"`).
- `runtime`: live, bounded subagent transcripts fed by child `AgentRuntime` events and backfilled from durable child session logs, exposed as `subagent_event` on the CLI event stream and `list_subagent_transcript` / `subagents_transcript` over the web WebSocket.
- `cli`: full-screen interactive subagent transcript view opened with Enter from the subagent panel or by clicking a `task` tool box. It streams the prompt, text, thinking, tool calls, output, diffs, and final result, with scrolling, `f` follow, `ctrl+o` tool expansion, Left/Right worker switching, `s` stop selected, `a` stop all, and Escape back.
- `web`: master-detail Subagents tab with a live transcript pane, Follow toggle, Stop selected and Stop all controls, controller-only stop authorization, and a link from `task` tool cards to the worker's transcript.
- `config`: user-config-only `subagents.maxConcurrent` (default `10`), `subagents.timeoutMs` (default `600000`), and `subagents.isolation` (`"worktree"`, `"readonly"`, or `"shared"`; default `"worktree"`). The concurrency cap covers all background jobs, and project config is ignored with a warning.
- `tools`: `task start` accepts a per-job `timeoutMs` (positive integer, or `null` for no timeout) and records the effective value on the task record. Subagent declared checks use the job's effective timeout as their deadline.
- `subagents`: isolation resolves as `params.isolation`, then `subagents.isolation`, then the persona-derived default; `shared` workers edit the parent workspace directly. The base system prompt defaults subagents to `shared` isolation and uses `worktree` only when the user asks for a separate worktree, and documents starting subagents in Git and non-Git workspaces.
- `runtime` and `cli`: streamed main-agent text and thinking, subagent transcript notifications, and web subagent delta events coalesce to the frame cadence while structural events and turn boundaries flush immediately. The subagent transcript view updates changed entries only.

## v1.1.2 — 2026-12-24

### Added

- `mcp`: remote Streamable HTTP servers alongside local stdio servers. A remote entry declares `url`, optional `headers`, `oauth`, and `protocol` (`legacy`, `auto`, or `2026-07-28`; default `auto` negotiates the modern revision and falls back to legacy). Exactly one of `command` or `url` is required. When Atom-lite's Code Mode wraps a remote server's tools it requests raw tools with `codemode=false` (skipped for loopback URLs and direct exposure, retried against the configured URL on HTTP 400/404). MCP configuration stays user-config only, and stdio children keep their minimal environment allowlist.
- `mcp`: OAuth sign-in for remote servers with PKCE, browser and manual callback flows, configured or dynamically registered clients, automatic token refresh, and owner-only credential storage in `credentials.json`. Servers needing sign-in report a distinct `needs auth` state; `/mcp auth <server>` signs in and `/mcp logout <server>` removes stored credentials without touching config.
- `mcp`: the full server surface beyond tools — complete `initialize.instructions` in model context with Code Mode path hints, rich results (`structuredContent` preserved and returned inside Code Mode, images surfaced, text resources inlined, binary and audio payloads saved to files, `isError` failing the call, oversized text capped), `list_mcp_resources`/`read_mcp_resource` tools, prompts exposed as `/<server>:<prompt>` slash commands, form and URL elicitation through the question UI, and workspace `roots/list`. Sampling is rejected explicitly.
- `mcp`: resilient lifecycle — bounded transient retries, expired legacy HTTP session recovery with one retry, unexpected exits clearing stale catalogs without silent respawn, a two-second startup grace so an unresponsive server cannot hold up a turn, and `tools`/`resources`/`prompts` list-change refresh. `/mcp`, `/doctor`, the startup summary, and the web overlay report transport, negotiated protocol, and auth state.
- `context`: instruction deltas. A user-config `instructions` setting (typed sources with configured patterns and URL fetching) feeds labelled instruction sources; a keyed baseline freezes the first set per session and later changes render as compact add/change/remove deltas in the runtime, events, TUI, and CLI, so edited instruction files do not silently rewrite history assumptions.
- `tools`: `/tools` inventory with per-tool toggles across built-in, extension, and MCP tools, persisted via `runtime.disabledTools`, with a model-facing hint naming disabled tools.
- `runtime`: bash-only mode, toggled by `/bash-only [on|off|toggle|status]` in the terminal UI or seeded from user config `runtime.bashOnly` (default `false`). Project config cannot enable it. While on, the model is offered only `bash` in every Code Mode surface, the Code Mode catalog is suppressed, every other tool call is refused by the tool executor (including alias-resolved calls, MCP and extension tools, session tools, `task`, and Code Mode inner calls), and every request carries a bash-only instruction in the dynamic tail context. The command refuses mid-turn changes, updates the `bash-only` status-line indicator, and never writes config. `/new` and resumed sessions start from the config value.
- `commands`: built-in `/bash-only [on|off|toggle|status]` (bare `/bash-only` toggles) in the Safety category, and `/lsp [on|off|toggle|status]` to toggle LSP tools from the TUI and headless runs.
- `config`: user-config-only `runtime.bashOnly` (boolean, default `false`) starts sessions in bash-only mode. Project config is ignored with a warning.
- `cli`: `bash-only` status-line indicator, independent of the `plan`/`yolo` mode indicator.
- `cli`: a random one-line feature tip beside the startup banner, chosen from a curated pool of undiscoverable TUI shortcuts, commands, and config capabilities. Hide it with user config `ui.startupTips: false` (default `true`).
- `tools`: `write` and `edit` stream their diffs live in the TUI while they run.

### Changed

- `docs`: README overhauled with TUI and Web UI screenshots and a clearer feature tour.

### Removed

- `tools`: the `todo` tool and the session task ledger (`TodoStore`, `todos_updated`, `ledger_state`, `task_ledger_open`, the TUI todo panel/status counter, and the web Tasks ledger). Goal completion now relies on explicit evidence, and the CLI and web panels show goal state only. Old `todos_updated` session events and `todo` telemetry events from earlier clients remain readable.

### Fixed

- `context`: unknown usage values render as `0` instead of `?`.
- `telemetry`: eval, test, and subagent runs stay out of usage telemetry.

## v1.1.1 — 2026-12-22

### Changed

- `deps`: `@earendil-works/pi-tui` is now `^1.11.0`; the previous `^1.6.0` range could resolve 1.11, which removed the internal child-line layout the transcript read.

### Fixed

- `tui`: the transcript no longer crashes with `TypeError: Cannot read properties of undefined (reading '0')` when installed with `@earendil-works/pi-tui` 1.11. Child heights are read from the current `entries` layout, and tool-box click hit-testing measures rendered children directly.

## v1.1.0 — 2026-12-22

### Added

- `subagents`: `task` delegates bounded work to `mode: subagent` personas. Mutating workers run in isolated git worktrees by default (`worktree`, `readonly`, or `shared`), submit through a hidden `submit_result` tool, and produce a runtime-captured envelope with summary, validated `outputSchema` data, declared checks, evidence, changed files, worktree state, usage, and child session. `task apply`/`discard` land or drop pending worktree patches; child sessions stay durable, parent-linked, and hidden from top-level lists. `subagents.modelRoles` and a persona `model` select child models.
- `tools`: `tool_search` (model-only, constant definition) discovers undeclared `deferred` and `codemode` tools with Okapi BM25 over names, descriptions, parameter names/descriptions, and namespace/server text. `limit` defaults to 8; exact tool names rank first and more matched query terms outrank a higher single-term score. It returns `No matching tools found.` or `Loaded N tool(s). They are available from your next call:` plus one `- <name>: <first line>` line per tool, with `{ loaded }` details, rejects empty queries with `TOOL_ARGUMENT_INVALID: query must not be empty` and invalid limits with `TOOL_ARGUMENT_INVALID: limit must be a positive integer`, and skips tools with invalid provider parameter names with a warning.
- `codemode`: complete `exposure` semantics across `direct`, `hybrid`, and `execute` surfaces: `direct`, `model-only` (declared in every surface, never script-callable), `deferred` (declared only after `tool_search` loads it; catalogued in `hybrid`/`execute` until loaded), `codemode` (declared only after loading, always script-callable), and `hidden` (never declared, catalogued, script-callable, or searchable).
- `sessions`: `tool_loaded` bookkeeping event records branch-local `tool_search` activations without adding a conversation message; the loaded set is rebuilt from `tool_loaded` events on the active path so it survives resume and `/tree` navigation, and forks inherit activations only on their copied path.
- `codemode`: script `search()` and `tool_search` share the extracted BM25 ranker in `src/codemode/ranking.ts` (exact-name first, term-coverage ordering, camelCase/plural/Unicode tokenization, deterministic tie-breaking); `model-only` and `hidden` tools are absent from script `tools`.
- `mcp`: per-server `exposure` (`direct`, `codemode`, `deferred`, `hidden`; default `codemode`), per-tool `toolExposure` overrides (exact remote name wins, then first matching `*` pattern in declaration order), optional `description` (config, or the first line of MCP `initialize` instructions), and legacy `codemode` mapping (`false` is equivalent to `exposure: "direct"` when `exposure` is omitted; explicit `exposure` wins with a warning on conflict).
- `config`: `runtime.toolSearch.enabled` (default `true`) controls the `tool_search` tool; `--tools tool_search` can name it in an allowlist and `--no-tools` removes it. `--tools` is an exact allowlist: the synthetic `execute` tool is included only when `execute` is named (or when no `--tools` filter is set).
- `context`: in `direct` mode, MCP servers whose effective tools are not all `direct` are listed in a trailing system message with their reach mechanism and description (`- mcp__<server> (tool_search): <description>.`); the list is rebuilt on change without rewriting the leading prompt, and `hybrid`/`execute` omit it.
- `context`: a successful `tool_search` activation is attributed in prompt-cache diagnostics as a `tools-changed` cache miss with detail `tool_search`.
- `config`: a user-config-only `shell` section with `shellPath` (supports `~`, fails loudly with `Custom shell path not found: <path>` when missing) and `shellCommandPrefix` (prepended with a newline to every command). Shell settings reach the `bash` tool (foreground, background, timeout-adopted), `!` shell mode, image jobs, and subagent declared checks through one shared helper; project config is ignored with a warning. The resolved shell name appears in the `bash` tool description and runtime environment note.
- `config`: a `formatter` config section, off by default (`false`), that runs the matching project formatter after `write` and `edit` commit a file inside the workspace. `true` enables 26 built-in formatters (gofmt, mix, oxfmt, prettier, biome, zig, clang-format, ktlint, ruff, air, uv, rubocop, standardrb, htmlbeautifier, dart, ocamlformat, terraform, latexindent, gleam, shfmt, nixfmt, rustfmt, pint, ormolu, cljfmt, dfmt); an object overrides/adds named formatters with `command`, `extensions`, `environment`, and `disabled`. `$FILE` is substituted as one argv element, the first successful formatter wins, failures log a warning and never fail the tool, and the timeout is 30 seconds. Project config requires a trusted project; layered merge semantics apply.
- `tools`: schema-based tool input repair before any tool runs (direct calls, Code Mode inner calls, extension tools, MCP tools): stringified numbers/booleans, stringified JSON containers, optional `null`/`{}` placeholders, closed-object extra keys, nested objects/arrays/tuples/dictionaries, local `$ref`s, depth cap 6, identity preserved for valid inputs. `bash`/`Bash` calls resolve to `shell` when no `bash` tool exists, with a `<tool-repair>` note in the result.
- `tools`: `write` and `edit` results and diffs reflect post-format content and report `Formatted with <name>.` (or a formatter failure note); formatter availability is cached per process and cleared on `/reload`.
- `tools`: `edit` matches `old_string` in three tiers — exact, Unicode-normalized (curly quotes, dashes, special spaces, CRLF/LF), then line-wise ignoring trailing whitespace and CRLF — while preserving the file's line endings and untouched bytes. Ambiguity still returns `EDIT_AMBIGUOUS_MATCH`; `EDIT_NOT_FOUND` appends a hint when `new_string` already appears in the file.
- `commands`: built-in `/init [focus]` and `/review [target]` commands under `General`. `/init` creates or improves `AGENTS.md`; `/review` reviews uncommitted changes by default, or a commit, branch, or GitHub PR via `gh`, with extra text appended as focus. Both run through `runTurn` (or steer the active turn), are slash-only, and win name collisions over prompt templates and skills.
- `cli`: `/undo` removes the undone turn's transcript rows and restores its user prompt to the composer; `/redo` re-inserts those rows and clears the composer when it still holds the restored prompt.
- `web`: fenced and block-level HTML and SVG in assistant messages render inline in a sandboxed, network-free frame with a **Source** toggle; fenced and block-level XML renders as a collapsible element tree with a **Source** toggle and a highlighted-source fallback for malformed XML; a small allowlist of formatting tags (`details`, `kbd`, `mark`, and similar) renders inline in prose with all attributes stripped. Workbench file previews are unchanged.
- `providers`: layered prompt-cache profiles with per-model `providers.<name>.models.<model>.cache` overrides and built-in host/model defaults - OpenAI hosts (`prompt_cache_key`), Anthropic's OpenAI-compatible endpoint (`anthropic` markers), OpenRouter (`X-Session-Id` and `prompt_cache_key`, with `anthropic/*`, `qwen/*`/`alibaba/qwen*`, and default marker rules), Moonshot, Fireworks, Azure OpenAI, DigitalOcean, Cerebras, DeepInfra, Meta, Mistral, and the audited catalog hosts (`api.abliteration.ai`, `aihubmix.com`, `api.anyapi.ai`, `api.auriko.ai`, `api.edenai.run`, `api.jalapeno-cloud.ai`, `api.llama.com`, `api.morphllm.com`, `api.lkeap.cloud.tencent.com`, `api.upstage.ai`, `api.venice.ai`) (`prompt_cache_key`), Snowflake Cortex (`prompt_cache_key`, plus `anthropic` markers for Claude models), xAI (`x-grok-conv-id`), Vercel AI Gateway (`x-session-affinity`), and Databricks Claude models (`anthropic` markers). Local and unknown hosts receive nothing automatically.
- `providers`: `markers: "alibaba"` skips tool markers and marks the leading system boundary and conversation tail; `markers: "none"` disables automatic inline markers without disabling implicit caching; markers dropped beyond the four-breakpoint cap emit a warning.
- `context`: provider and model `cache.warming` override `context.warming`; warming re-anchors to each real request (including compaction summaries), never overlaps a real request, stops only on a real cache miss (`cacheRead < cacheWrite`, or `cacheRead === 0` when only `cacheRead` is reported), retries after a failed ping, runs only for top-level sessions, and derives `interval: "auto"` from the resolved cache lifetime (90%, or four minutes). Warming stays off when the resolved cache lifetime is at least `duration`, regardless of interval mode.
- `context`: usage-ledger records gain the resolved `cacheProfile` summary and a `cacheMiss` attribution naming the first changed segment (`first-request`, `model-switch`, `options-changed`, `tools-changed`, `system-changed`, `compaction`, `history-rewritten`, `idle-ttl`, `provider-eviction`), backed by a per-runtime fingerprint over model, cache-relevant request options and variant, tools, system prompt, and provider-bound messages. `cacheProfile` reports `sessionHeader`/`sessionKey` only when a non-empty session id was sent, Gemini reports only the fields it applies, and a response with no cache counters records `cacheProfile` without `cacheMiss` or fingerprint hashing.
- `eval`: SWE-bench Lite pipeline on GitHub Actions: plan instances from the Lite dataset sharded across 20 jobs, run Atom-lite per instance, grade with the official `swebench` harness, and aggregate resolved rate with a Wilson interval and failure attribution.
- `eval`: subagent isolation, structured-result, and read-only regression tasks plus an in-process versus spawned subagent fan-out benchmark.

### Changed

- `docs`: `extensions`, `tools`, `codemode`, `config`, `cli`, and `telemetry` document `tool_search`, the shared BM25 ranker, the exposure semantics table, `tool_loaded` session state, MCP exposure/toolExposure/description, `runtime.toolSearch`, and direct-mode MCP server listing.
- `web`: the desktop composer shares the transcript's 900px column cap (`--column-max`), so their edges line up at every desktop width; mobile keeps its existing gutters.
- `web`: assistant replies no longer show the round atom avatar; assistant prose, the copy/stats row, thinking blocks, and suppressed-chat lines all align to the transcript column's left edge.
- `docs`: `config`, `tools`, `commands`, and `cli` document the `shell` and `formatter` sections, edit match normalization, tool input repair, the formatter-after-edit flow, and the built-in `/init` and `/review` commands.
- `context`: the `goal` tool stays advertised for the whole session, so creating or clearing a goal does not rewrite the leading tool declaration; calling it without a goal returns `GOAL_NOT_SET`. `question` remains gated on the interactive question bridge.
- `context`: foreground, background, and native compaction requests reuse the last real request's prefix, tools, session affinity, variant, and request options; background precompute is skipped after a model switch and when the cache lifetime has likely expired.
- `providers`: session affinity is trimmed and clamped to 64 Unicode code points, and every model call of a conversation (turns, summaries, native compaction, warming) sends the same root session affinity through the OpenAI-compatible adapter; Gemini and Ollama never send it.
- `providers`: OpenAI-compatible usage parsing also reads DeepSeek's `prompt_cache_hit_tokens` (with OpenCode's precedence: `prompt_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`, `cached_tokens`, `cache_read_input_tokens`) and keeps input exclusive.
- `providers`: a configured `ttl` rides placed inline markers; when no marker is placed, only OpenAI hosts get the request-level fallback (`prompt_cache_retention` for `24h`, `prompt_cache_options.ttl` otherwise).
- `cli`: aborting a running turn in the TUI requires a double `Escape`; a single `Escape` shows a hint.
- `telemetry`: `/init` and `/review` are included in the built-in command taxonomy and the telemetry docs.
- `docs`: config, providers, sessions, and tools describe the automatic host defaults, per-model overrides, marker formats, TTL behavior, warming lifecycle, stable tool declaration, compaction shape reuse, and cache-share formulas.

### Fixed

- `tui`: the transcript stays attached across `/new` and `/sessions` resume instead of rendering invisibly.

### Breaking

- `extensions`: `exposure` semantics are now enforced: `deferred` tools are not declared until `tool_search` loads them, `model-only` tools are declared in every surface but are no longer callable from Code Mode scripts, and `hidden` tools are never reachable.
- `cli`: `--tools` is an exact allowlist; the synthetic `execute` tool is included only when `execute` is named (for example `--tools read,execute`). A filter such as `--tools read` no longer adds `execute` implicitly.
- `commands`: the built-in `/init` and `/review` commands shadow same-named prompt templates and skills; a shadowed prompt template logs a warning at startup.

## v1.0.10 — 2026-12-21

### Added

- `agent`: a stop gate feeds back the evidence when a final answer follows a failed `bash`, `write`, or `edit` call, or a successful check whose output reports failing tests; it runs at most twice per turn, never for the same evidence, and a clean batch restores the budget.
- `agent`: `--time-budget SECONDS` adds a cache-prefix-safe trailing reminder with the remaining time and an urgent nudge at 20% left.
- `agent`: the newest read of each file stays verbatim in context (up to 8 reads, 120k chars) so the model does not re-read elided files; a later write or edit to the path makes the read stale.
- `cli`: `--mode json` streams `tool_call` and `tool_result` records, so headless runs are auditable without a session.
- `tools`: `webfetch` retries connection errors and transient statuses (408, 425, 429, 500, 502, 503, 504) with exponential backoff, honoring `Retry-After`.
- `tools`: `websearch` falls back to Bing HTML results when DuckDuckGo fails, and both providers share short-lived cooldowns.
- `eval`: a Terminal-Bench 2.1 harness through Harbor, with an Atom-lite adapter, analysis scripts, and a `tb-eval` GitHub Actions workflow that shards tasks, prunes images, and aggregates metrics.

### Changed

- `providers`: the SubQ Savant preset defaults to low reasoning effort; explicit `--thinking` choices still win.
- `agent`: the default system prompt states rules and tool mechanics only, dropping tool-choice heuristics (-19% chars), and adds a rule to cross-check computed numbers with an independent method.
- `tools`: `bash` no longer flags a Python heredoc as shell-based file editing.
- `tools`: `websearch` and `webfetch` share one bounded response reader and parse fetched HTML once for metadata and main content.
- `cli`: `--time-budget` is accepted on the command line.

### Fixed

- `tools`: a connection dropped mid-body in `webfetch` returns a tool error instead of throwing out of the call.
- `tools`: `websearch` and `webfetch` cap response size, prune cached entries, and cool down failing providers instead of retrying them immediately.
- `eval`: the Terminal-Bench adapter's Node bootstrap falls back to busybox wget, tolerates a broken package manager, and fails with one clear error when no downloader works.
- `ci`: the shard matrix is emitted as one JSON line, the metrics report does not fail an empty run, and the action tags resolve.

### Performance

- `context`: provider elision keeps recent tool results verbatim and only considers results inside the quantized frontier, so the cached prefix stays stable between frontier crossings.

## v1.0.9 — 2026-12-18

### Added

- `cli`: `Home` and `End` jump the transcript to the start or end while the prompt is empty; with text in the prompt they keep their editor cursor meaning.
- `tools`: `read` accepts a negative `offset` to read from the end of a file, and directory listings page with the same cursor.

### Changed

- `tools`: `read` streams large files in bounded chunks with no text size limit, holding only the current chunk plus the returned page.
- `cli`: read-only tool calls (`read`, `grep`, `glob`, `websearch`, `webfetch`) render as one-line transcript entries with a result count instead of panels.
- `tools`: `write` and `edit` no longer take `expected_hash`; `write` replaces a file directly and the `FILE_CHANGED_SINCE_READ` guard is gone.
- `eval`: a task can set `requirePristineFailure` so `eval:validate` proves the untouched workspace fails at least one grader, and a trial that errored no longer counts as passed. Two read-navigation tasks join the corpus.
- `bench`: large-file paging, tail and negative-offset reads, and a 1000-entry directory read.

### Fixed

- `cli`: a resumed session renders mermaid diagrams as art instead of raw fences, and rebuilds footer token, cost and cache totals plus context occupancy from persisted usage.
- `tools`: on Windows, `bash` hands the command to `cmd.exe` verbatim (`/d /s /c`), so quoted paths and nested quotes such as `powershell -Command "..."` work instead of being mangled.

## v1.0.8 — 2026-12-17

### Added

- `cli`: `/update [--check]` checks npm for a newer release and installs it with the package manager that owns the running install (`npm`, `bun`, `pnpm`, or `yarn`); under `npx` it prints the `npx atom-lite@latest` command instead. A hint beside the startup banner announces a newer version, backed by a once-per-day cached check that `ui.updateCheck` or `ATOM_LITE_NO_UPDATE_CHECK` can disable.
- `providers`: a `providers.<name>.cache` descriptor for prompt-cache controls - session affinity header/body key, inline `cache_control` markers, and cache lifetime - with host defaults kept for OpenRouter (`X-Session-Id`) and OpenAI (`prompt_cache_key`).
- `providers`: Gemini adapters send a configured `cachedContent` resource and expose `cacheTtlMs`.
- `cli`: the footer reports a cumulative cache-read share beside the last-step value.

### Changed

- `context`: the provider-bound elision frontier advances in quanta of four tool results, so the cached prefix stays byte-identical between batches instead of changing every step.
- `context`: compaction summaries reuse the conversation prefix (messages and tools) rather than a fresh serialized transcript, keeping the provider cache warm; an overflow falls back to the shrunk body.
- `context`: cache warming derives its interval from the provider's cache lifetime (90% of the TTL), carries the session id, and is skipped when the cache outlives the warming window.
- `providers`: inline cache markers land on the last tool, the stable leading system run, and the conversation tail (at most four), with the configured lifetime lowered to what the provider supports.
- `providers`: tool media is delivered as user messages and vision support is resolved from the model catalog, so `read` returns images and other media for multimodal models.
- `sessions`: forks and child sessions share their source session's cache affinity.

### Fixed

- `eval`: eval runtimes receive the resolved vision capability.

## v1.0.7 — 2026-12-17

### Added

- `telemetry`: opt-out usage telemetry (on by default) covering app version, platform, architecture, Node major, surface, sessions, turn outcomes, tool/command counts, latency buckets, and error classes. Prompt text, model output, file paths, workspace names, shell commands, model/provider names, keys, and IP addresses are never collected. See [docs/telemetry.md](docs/telemetry.md).
- `telemetry`: `/telemetry` command group (`status`, `on`, `off`, `preview`, `reset-id`, `delete-data confirm`) and `telemetry.enabled` / `telemetry.endpoint` user config, with `DO_NOT_TRACK` and `ATOM_LITE_TELEMETRY` environment overrides.
- `telemetry`: a Cloudflare Worker + D1 intake service under `infra/telemetry/` with `POST /v1/events`, `POST /v1/delete`, a maintainer-only `GET /v1/stats`, and a pruning cron.

### Changed

- `runtime`: plan mode admits `bash` (direct, background, and Code Mode inner calls) while `write` and `edit` stay blocked; shell keeps the approval gate outside yolo.
- `runtime`: background shell runs go through the same approval gate as foreground runs; non-interactive runs deny with `COMMAND_APPROVAL_REQUIRED`.

### Fixed

- `runtime`: background jobs enforce the four-job cap for produced jobs before the producer runs, reject duplicate ids, keep running records in the task store, survive throwing stores and observers, clamp huge wait budgets, prune finished records on every start path, escalate cancel to SIGKILL and reach surviving process-group members by token, report lost jobs as errors, strip recovery descriptors from `task list`, and suppress cancelled-job steering notices.
- `tools`: `task start` no longer advertises `codemode` (Code Mode jobs are created by `execute` with `background:true`).

## v1.0.6 — 2026-12-16

### Added

- `providers`: built-in presets for Token Harbor, SubQ, Z.ai, Cloudflare Workers AI, Requesty, AIHubMix, and Pollinations, with verified base URLs, key environment variables, and default models.
- `web`: connect a provider from the `/provider` overlay. Enter a key, have it validated and saved with owner-only permissions, and switch to the provider live; key material is never sent back to the browser.
- `web`: assistant answers render as Markdown while they stream, repainting only the Markdown block that changed.
- `web`: a Latest pill returns the transcript to the tail after scrolling away.
- `cli`: `/steer` is a registered command, so it appears in autocomplete, the command palette, and `/help`.

### Changed

- `providers`: preset capability defaults are merged below the model catalog and the user's `modelOverrides`, so hosted presets offer effort variants for models the catalog does not know.
- `providers`: a `${NAME}` placeholder in a preset base URL expands from the environment, so Cloudflare's account-scoped endpoint works with `CLOUDFLARE_ACCOUNT_ID`.
- `web`: the transcript follows late layout such as lazy blocks and images, and keeps following as content grows; only an upward scroll cancels it.
- `web`: reopening a session lands at the latest message, and resizing keeps a followed transcript pinned.
- `web`: the mobile header keeps the model name readable, the role chip collapses to its status dot under 480px, overlays dock as bottom sheets, touch targets grow on coarse pointers, and the app follows the visual viewport while the keyboard is open.

### Fixed

- `extensions`: regenerated the compatibility matrix so its consumer line references match the current CLI.

## v1.0.5 — 2026-12-16

### Added

- `sessions`: the JSONL log is now an append-only tree. Every entry carries a stable id, a parent id, and a global sequence number; new logs start with a versioned header, and legacy logs load unchanged as a linear chain. Labels and branch summaries are stored as ordinary entries, and fork/clone write a new session linked to its source.
- `cli`: `/tree [entry-id] [--summarize|--no-summary]`, `/fork`, and `/clone`. The tree selector folds branches, searches, filters, copies text, edits labels, and navigates the active branch; a double `Escape` on an empty editor opens it.
- `runtime`: goal, todos, instruction baseline, compaction checkpoints, provider/model/variant selection, and undo/redo follow the active branch after navigation, resume, fork, or clone.
- `extensions`: the Pi session manager is backed by the shared session tree store, so extension views read the active branch and stable entry ids.
- `config`: `sessions.treeFilterMode`, `sessions.branchSummarySkipPrompt`, `ui.doubleEscapeAction`, and `ui.startupSummary`.
- `tui`: startup summary of loaded context files, skills, prompts, extensions, and MCP servers. Compact by default, expanded with the tools toggle, refreshed on reload and MCP changes.
- `tui`: vertical padding in the user message box.
- `web`: glass islands surface treatment for the sidebar, main pane, ledger, workbench, composer, tool cards, and user bubbles, with opaque fallbacks for reduced-transparency users.

### Changed

- `cli`: tool boxes render as one neutral theme-aware panel instead of a saturated full-width wash; status stays in foreground colour, diffs tint only changed rows, and boxes recolor on theme switch.
- `tools`: oversized tool output keeps both ends within the byte cap, bash keeps the tail of spilled output, grep emits shared context lines once, task status omits a running job's output, and edit/write/read/lsp errors name ids, lines, hashes, media, sizes, and 1-based columns.
- `agent`: the goal tool is advertised only when a goal exists, and the question tool only when the client can render it.
- `sessions`: listing a large log (over 256 KiB) uses one raw scan for title, workspace, and counts instead of parsing message payloads; deep search text parses only when searched.

### Fixed

- `sessions`: hardened tree operations, filters, and branch selection; fixed legacy headers, header-only clones, and copied lineage; guarded empty-session clones and cleaned up failed activation.
- `tui`: picker and autocomplete selections no longer carry a white highlight.
- `web`: terminal repaints keep focus and output on theme changes, and fast divider drags resize reliably.
- `agent`: post-batch LSP diagnostics are recorded with the tool result, so a resumed session matches the live turn.
- `runtime`: the RW lock no longer deadlocks when the signal is already aborted.
- `agent`: completion nudges reset after progress and are capped per turn; empty provider responses retry with changed input.
- `providers`: fetch abort listeners stay attached, so a streaming body remains cancellable.
- `lsp`: language servers are killed synchronously at process exit.
- `test`: the runner has a timeout, so a hung test cannot block the suite.
- `eval`: the fix-syntax-error prompt matches its grader, and persona-denies-write attempts the edit so the deny path is exercised.

### Performance

- `cli`: startup is 17.3% faster (measured; 750.2 ms → 620.6 ms median, 15 interleaved runs) by loading the shortcut table with the TUI. The pi-tui/marked subtree no longer loads in headless runs.
- `agent`: provider-bound context is 74% smaller over 49 real sessions (measured; 54.1M → 14.0M characters). Older tool results, bulk arguments, and image attachments are elided by age, and token estimates count only wire fields. Instructions and the skill index move ahead of history for prefix caching, and the skill index shrinks from 34,958 to 26,334 characters.
- `providers`: OpenAI-compatible requests send tools before messages, add session cache-affinity headers, and the cache warmer reuses the real tool set with `max_tokens: 1`.
- `agent`: the active-path projection reuses the session tree index, and the redundant store projection is skipped in tool turns. Measured on a 2400-message loop workload: turn time -16.2%, between-step gap -25%.
- `web`: static assets are gzip-compressed and ETag-revalidated (repeat loads 683KB → 6KB), and the workbench bundle and @ picker load on demand (cold chat load 683KB → 155KB). Workbench layout persistence waits for restore, and motion and dark-theme contrast are polished.

## v1.0.4 — 2026-12-14

### Added

- `providers`: built-in FreeAI preset (`freeai`) at `https://www.freeai.com/api/v1` with the free `auto/coding:free` model. A FreeAI API token is required (`FREEAI_API_KEY` or the `/provider` prompt); Kilo remains the default provider.
- `providers`: built-in Freepi preset (`freepi`) at `https://inference.freepi.ai/v1` with its default `deepseek-v4.1-flash` model. A Freepi API key created at `https://freepi.ai/dashboard/api` is required (`FREEPI_API_KEY` or the `/provider` prompt).

## v1.0.3 — 2026-12-14

### Added

- `goal`: completion now requires independent review. `/goal set` starts a turn, and when the agent tries to finish, a hidden read-only reviewer audits the workspace against the statement, criteria, and constraints in a fresh session. Only a validated `PROMISE-DONE` verdict completes a model-requested goal; `NOT-YET` findings loop back to the agent for at most two fingerprint-gated rounds, after which the answer is delivered with a not-verified warning and the goal stays active for `/goal resume` to rearm. An animated "Background reviewer agent running — do not interrupt" indicator shows while review runs, and panel/status output records provenance (reviewed, user-completed, or forced) on terminal and web.
- `web`: the last user prompt gains an Edit button with an inline editor that rewinds the last turn and reruns it, backed by a session truncation primitive and undo hardening.
- `web`: voice dictation is caret-anchored, and manually editing recognized text stops recognition.
- `queue`: recall queued messages with Alt+X in the terminal and a revert icon on web `/steer` entries.
- `cli`: any leading `!` enters shell mode with a red prompt border, and shell command output renders in tool boxes.
- `cli`: `/shortcuts` prints a grouped shortcuts table.
- `cli`: Alt+D deletes the current line, and a fast second press clears the prompt.
- `context`: `MEMORY.md` is adopted as an uncapped instruction file.
- `web`: Settings opens as an overlay instead of a popover panel.

### Changed

- `goal`: the model-facing `goal` tool's complete action is now a completion request approved by review, not self-approval. Your own `/goal complete` skips the reviewer and is recorded as user-completed; `--force` also bypasses the criteria gate. `/goal resume` on a review-exhausted goal rearms the review.

### Fixed

- `providers`: 429 retry backoff for queued lanes now floors at whole seconds.
- `web`: edit-and-rerun review fixes for redo clearing, editor prefill, and attachment reruns.

### Breaking

- `goal`: `/goal set` now starts a turn instead of only recording the goal, and model-requested completion no longer completes the goal by itself when a reviewer is configured (the normal app setup). Declare criteria with `/goal criteria` before setting the statement if you want them checked from the first round.

## v1.0.2 — 2026-12-13

### Added

- `codemode`: opt-in `hybrid` surface via `runtime.codeMode.mode`. `edit`/`write`/`bash` and session tools stay direct, while bulk read tools (`read`, `grep`, `glob`, `webfetch`, `websearch`, LSP, MCP, and extension tools) are callable only from `execute` scripts behind a budgeted catalog in the prompt. The default remains `direct`, and `execute` mode is unchanged.
- `cli`: `/codemode` toggles the hybrid surface for the interactive session. Bare `/codemode` switches between `direct` and `hybrid` and prints the new state; `on`/`off`/`direct`/`hybrid`/`execute`/`status` set it explicitly. The switch is runtime-only (no config write), mid-turn changes are rejected, and subagent runtimes inherit the in-memory mode.
- `eval`: `--codemode-mode` runs the pinned tasks on the `direct` or `hybrid` surface for A/B comparison.

### Changed

- `codemode`: unknown programmatic mode values now normalize to `direct` in tool selection, the agent loop, and Code Mode tool creation, and `hybrid`/`execute` no longer append an empty catalog when no tools are hidden.

### Fixed

- `providers`: streaming requests are no longer aborted after 30s while a gateway queues them. Gateways such as Kilo free withhold response headers until the first token is ready, often after 30-60s, and the fixed abort discarded that queue progress and restarted it on every attempt. The header wait is now bounded by the 120s stream-idle budget, `Retry-After` is honored up to 60s, and retry waits are shown in the TUI status line. The same treatment applies to the Ollama and Gemini retry paths.
- `test`: four deterministic failures repaired — the compaction-suppression fixture now sizes history past the hard token limit, web serve startup awaits the context-window probe so the first model snapshot agrees with the runtime window, and the extension compatibility matrix is regenerated after consumer line drift.

### Performance

- `agent`: time-to-first-token and per-turn loop latency cut. The skill index moved out of the system prefix into a trailing message and system/instruction messages are memoized in the context manager (the first system message in this repository drops from 37.9k to 4.5k characters, measured); skill-cache signatures are async, usage attribution is skipped when no ledger is enabled, and git undo snapshots run async off the event loop. MCP pre-connects at startup, the initial context-window probe is deferred off the startup path, model-list fetches time out at 1.5s with the LM Studio probe gated to loopback, the `stream_options` fallback is memoized per adapter, LSP diagnostics append after a 500ms grace instead of blocking up to 1s, and the `webfetch` import-time artifact prune is dropped.

### Breaking

- `skills`: the 11 bundled skills no longer ship with the package and are removed from the repository. Skills still load from `~/.agents/skills` and `<workspace>/.agents/skills`; copy any bundled skill you rely on into one of those locations.

## v1.0.1 — 2026-12-12

### Added

- `web`: HTML files preview rendered in the workbench file tab, beside Markdown. The page renders in a sandboxed frame with scripts enabled: workspace-local stylesheets are inlined, images and media are rewritten to the token-guarded routes, and an injected CSP blocks external subresources, connections, forms, and top navigation. A Preview/Source toggle shows the raw markup; there is no edit control for HTML.
- `web`: the prompt-rewrite bulb now shows rewrite state. Running turns the bulb amber with a stepped flicker, success flashes green, and failure flashes red, with labels tracking state so it never relies on colour alone; session switches clear a pending rewrite.
- `cli`: command aliases are listed in autocomplete, the Ctrl+P palette, and `/help` (for example `/quit` and `/q` for `/exit`), including previously invisible aliases such as `/?`, `/session`, `/chdir`, and `/clear`. Behaviour is unchanged.
- `cli`: `--no-browser` with `--serve` prints the URL without opening a browser.
- `eval`: `npm run eval:validate` deterministically proves every task solvable by applying its reference solution overlay and requiring the workspace graders (or check script) to pass; check-script fixtures must also fail their own check before the solution is applied, which catches vacuous tasks.
- `eval`: manifest support for `finalTextContains`, `finalTextNotContains`, and `fileNotContains` graders, multi-turn `conversation` follow-ups in the same session, `initGit` workspaces, and a `runtime` block (`mode`, `approvals`, `persona`, `compaction`) passed through to each trial.
- `eval`: expanded task corpus covering multi-turn correction, harness behaviour (plan mode, persona denial, approval denial, tool-error recovery, no-op restraint, context retention), realistic and capability tasks, and instruction-file following. Legacy `check.cjs` tasks are migrated to manifest graders with reference solutions.
- `eval`: a committed baseline at `evals/baseline.json`, stamped with provider, model, prompt hash, git commit, and trial count, with pin guards that refuse mismatched or unpinned baseline writes and comparisons. `npm run eval:regression` gates releases at three trials on the pinned provider/model, the capability suite runs nightly in CI as an advisory check, and trials support `--jobs` concurrency, `--trial-timeout-ms` bounds, and `--allow-fail` for advisory runs.

### Changed

- `context`: `cacheMode` now defaults to `explicit`. The system prompt, session memory, and replayed conversation form an append-only stable prefix; goal, ledger, active files, and project instructions move to a trailing section so they no longer invalidate provider prefix caches. Set `context.cacheMode` to `"off"` to keep the original message order; `"automatic"` uses the same cache-stable layout.
- `eval`: manifests are strict — a malformed manifest fails the run naming the task, and task discovery accepts `prompt.txt` plus either a legacy `check.cjs` or a manifest declaring graders. Runs are honest about outcomes: the exit code is 0 when the selected suite passes, 1 when any task fails, and 2 when the baseline is incomparable, and reports record git commit, dirty-tree flag, version, resolved provider/model, prompt hash, and trial count.

### Fixed

- `test`: `node --test` discovery is scoped to `tests/`, so eval solution fixtures under `evals/tasks/` are no longer collected as tests by `npm test`.

### Performance

- `agent`: tool results now feed back into the next model step without episodic stalls. Crossing the compaction threshold no longer awaits a summarization call mid-turn (compaction still runs at the hard budget limit, when forced, or on provider overflow, and a failed compaction is not retried in the same step); post-batch LSP diagnostics run concurrently under one 1s total budget; extension `tool_execution_update` handlers no longer block the next request (they still settle before the turn ends) and `tool_result` dispatches run concurrently across results. Turn timing now records per-step build time, post-batch tail, request-sent offset, and first-token latency for every model call.
- `context`: provider-bound builds elide tool results older than the newest eight (full output stays in the session record), so per-step request size stops growing linearly with completed batches. The opt-in repo map no longer re-walks the workspace tree on every build: dependency/VCS/hidden directories are pruned during traversal and unchanged workspaces serve the cached map within a 1s freshness window.
- `tools`: `grep` and `glob` now prune `.git`, `node_modules`, `dist`, and `.next` by default in external search instead of walking them (name the directory in the pattern to search it). Anchored patterns are relative to the search root (`path` or the workspace), and `grep` count mode keeps exact per-file counts: the result cap limits listed files, not the counts.
- `context`: a changed, added, or removed `SKILL.md` now lands in the skill index on the next build (previously edits could wait out a 1s freshness window). Repeat builds with ~150 skills installed cost about 2.4ms for the exact check, up from about 0.5ms with the window.
- `sessions`: listing a large log scans raw lines for the newest rename and directory-change events anywhere in the log and counts events and messages exactly in the same pass, instead of reading only the head and tail windows (a mid-log rename or `/cd` could previously be missed) and re-reading the log to materialize counts for the CLI table. Listing is stat-first, resume parses the log once, and appends coalesce instead of writing per event.
- `cli`: startup loading is split by mode and optional machinery loads lazily, so commands that do not need a subsystem no longer pay to load it.
- `providers`: per-message wire fragments and the toolset wire form are cached, so repeat provider-bound builds do not re-serialize unchanged history and tools.
- `agent`: loop bookkeeping is memoized and extension dispatch takes a fast path, and context freshness checks run off the build hot path instead of blocking each build.
- `context`: token estimation is allocation-free and attribution is incremental instead of recomputed per build.
- `tools`: `read` hashes each page once on read, `write` and `edit` display diffs are built from change regions and capped at 200 lines (files over 200,000 characters show no diff), and the `bash` artifact loads lazily.
- `dev`: `build:fast` runs a transpile-fast build and `typecheck` is incremental, with `test` and `bench` on the fast build. `npm run bench:all` orchestrates the bench suites against committed baselines refreshed to post-optimization numbers.

### Breaking

- `eval`: manifest-level `maxTurns` and `maxToolCalls` fields are removed; declare the graders of the same names instead. The accepted baseline is now the committed `evals/baseline.json` rather than a file written into the run output directory.

## v1.0.0 — 2026-12-11

### Added

- `web`: suppressed chat mode. A gear button in the sidebar footer opens Settings, where **Suppressed chat** collapses tool calls and thinking behind one animated activity line that starts as soon as you send and cycles playful status words without repeating. Assistant text streams as it arrives; when a text segment starts, the preceding activity collapses into an aligned **Worked for …** row. The choice is stored in browser storage (default off), never changes the session or config, and turning it off restores full tool cards immediately. Approvals and questions still appear as dialogs.

### Fixed

- `agent`: retry counters are now consecutive and reset on progress, so long turns no longer die on their third intermittent empty or overflow response.
- `providers`: retryable mid-stream drops retry twice with the partial answer persisted instead of discarding everything after the first token; blocked (`finishReason` error) responses retry once then fail loudly instead of settling as a normal answer; clean EOF without a terminal marker is reported as an error instead of a fabricated stop. All provider adapters gain a 120s stream idle timeout.
- `runtime`: tool results are recorded before todo/goal/LSP writes, tool output is capped centrally, and the session token budget is checked only after pending tools run. Dangling tool calls in resumed history are repaired, extension continuations and repeated identical tool batches are capped, approvals race abort/timeout safely, persona denials become recoverable results, failed compaction is not retried every iteration, oversized single messages are truncated instead of overflowing context, background completions restart an idle agent, and web session flush failures no longer fail a successful turn.

### Performance

- `web`: streaming text appends only the new slice instead of rewriting the full string per frame, collapsed tool output renders on expand instead of on every chunk, scroll handlers skip popover writes when no popover is open, and the suppressed line paint avoids rewriting unchanged text.

## v0.19.11 — 2026-12-09

### Changed

- `agent`: the system prompt now describes the real host OS and shell, so models emit correct shell syntax on Windows and other hosts instead of assuming bash.
- `config`: project config can no longer set `providers`, `defaultProvider`, or `lsp`; those fields are ignored with a warning because a repository must not redirect credentials or launch processes.
- `config`: legacy `runtime.approvalMode` values migrate to `runtime.mode` without escalating unrecognized values to `yolo`.

### Fixed

- `agent`: turns no longer settle silently on empty provider responses; an empty completion (no text, no tool calls) retries twice and then fails with `PROVIDER_EMPTY_RESPONSE` instead of ending mid-task with no output.
- `providers`: OpenAI-compatible streams keep the final chunk when a gateway closes the stream without a trailing newline, so trailing text and tool calls are no longer lost.
- `extensions`: `exec` resolves the real executable against the trusted `PATH`, confines `cwd` to the workspace, and drops `LD_*`/`NODE_OPTIONS` environment overrides; negative `maxBuffer` values are clamped instead of hanging the host.
- `extensions`: scoped JS extensions are denied direct `process` and network builtin imports at load; scoped handlers receive a read-only session facade; `session.read` alone no longer returns a writable session manager; extension ids must be single path segments; tool arguments are validated; the Lua engine closes on extension unload.
- `sessions`: resume truncates a torn JSONL tail before appending, appends await the disk write and release their lock, and session ids are contained to the store root.
- `context`: compaction covers only unsummarized history and never splits a tool call from its result; compaction and background precompute calls abort on cancel or session/model switch.
- `web`: malformed URLs, cookies, and frames are answered with 400/error instead of crashing the server; terminal stream errors and shutdown races are handled.
- `runtime`: task start/cancel are blocked in plan mode at the executor and tool boundary; supervised spawn failures are recorded; a nonexistent background `cwd` is rejected instead of crashing; bash output is bounded.
- `personas`: permission globs match across newlines.
- `codemode`: stdlib `bytes`/`math`/`regexp` and VM bounds are hardened, including concurrent-run and array-length limits.
- `providers`: cache usage accounting is corrected for cached-write tokens, and Ollama image results are handled.
- `sessions`: tool-result images persist in session history.

### Performance

- `cli`: transcript rendering is bounded and viewport-proportional instead of scaling with the whole transcript, so resuming large sessions and long thinking lines stay fast; live markdown/thinking tails are bounded, and cwd/banner/user-box renders are cached per width.

## v0.19.10 — 2026-12-02

### Added

- `cli`: top-level `atom-lite install <source>` and `atom-lite remove|uninstall <id|source>` shortcuts for extension installs and removal.
- `extensions`: `npm:` registry sources including scoped and exact-version packages; npm-installed `dependencies` preserved in the managed manifest; local file and directory sources installed as absolute `file:` paths.
- `extensions`: `owner/repo` GitHub shorthand classified as git (never npm), with optional `#ref`/`@ref` pinning; `git:owner/repo`, `git:host/owner/repo`, SSH and HTTPS forms; shorthand matches installed git declarations on removal; `.git` appended and GitHub host inferred for shorthand.
- `web`: `rewrite_prompt` client message, `prompt_rewritten` / `prompt_rewrite_failed` server messages, `rewritePrompt` server hook; composer rewrite button and Shift+Tab rewrite for the hidden prompt-engineer model, applied only when the draft is unchanged; controller-only.
- `codemode`: system prompt, `execute` tool description, and catalog header steer multi-step work into one Code Mode script (`Promise.allSettled`, `background:true`, no polling) while keeping single calls direct.

### Changed

- `extensions`: explicit CLI sources (`-e`, one-run `npm:`/git sources, CLI paths) must resolve to a loadable extension entrypoint or fail before the TUI instead of reporting and continuing (`strictCliSources`).
- `extensions`: `npm install` receives the resolved spec directly; managed manifest no longer pins the source package; invalid npm sources rejected (`npm:owner/name` invalid; unscoped names cannot contain `/`); `git:` prefix no longer forces a host.
- `docs`: extension installation, Code Mode, CLI, web, tools, and install guides updated; shipped extension skill synced.

## v0.19.9 — 2026-12-01

### Added

- `tui`: Shift+Left / Shift+Right / Shift+Up / Shift+Down select text in the prompt; typing or pasting replaces the selection, Backspace/Delete remove it, plain arrows collapse it, and ctrl+c copies it. Selection is disabled while autocomplete is open.
- `tui`: Shift+Tab rewrites the current draft in place via a hidden prompt-engineer model; `promptRewrite.provider` / `promptRewrite.model` configure it (default `kilo` / `kilo-auto/free`); nothing auto-submits and editor undo restores the draft.
- `web`: typing a printable character while focus is outside any input, text area, select, or editable region focuses the composer and inserts it; modals, pending approval, and read-only views are exempt.
- `codemode`: `runtime.codeMode.mode` `direct` (default) or `execute`; execute is catalog-first, offering `execute`, `question`, `task`, `todo`, `goal`, with a TypeScript-signature catalog and `search` for hidden tools.
- `codemode`: `fetch` global for raw HTTP (streaming `Response`, `text`/`json`/`bytes`/`arrayBuffer`/`body`, manual redirects, `file:` and credential URLs refused, 30s cap, 20-redirect limit) alongside `webfetch`.
- `codemode`: images produced by inner tools are returned with the `execute` result; unknown tool paths suggest real ones; catalog paths support nested namespaces (`mcp__server__tool`, `mcp.server.tool`).
- `codemode`: `timeoutMs` is a foreground wait; longer scripts detach as a `codemode` job returning a task id; `background: true` returns immediately; per-call `timeout` overrides; cancellation records; jobs left running at process stop are reported `lost` and never replayed.
- `codemode`: plan mode admits `execute`; read-only inner calls run while mutating calls are refused per tool.
- `codemode`: `mcp.codemode` (default `true`) exposes MCP tools to Code Mode; notices for truncation/degraded cases.
- `codemode`: `NOTICE`, `docs/codemode`.
- `providers`: typed models.dev catalog with bundled snapshot and live provider fallback; custom model profiles resolve variants; model variants/effort clamped.
- `cli`: ordered session listing, sessions flushed before exit, headless exit handling.

### Changed

- `tui`: ATOM-LITE wordmark replaced with a 3-line top-left atom symbol; the symbol is no longer pinned and scrolls with the transcript.
- `codemode`: `runtime.codeMode.timeoutMs` default 30000 → 120000; `maxToolCalls` default 100 → 500; honest script results.
- `docs`: Code Mode, CLI keybindings, config, tools, extensions, providers updated.
- `perf`: lazy-parse bundled model snapshot; faster CLI start.

### Fixed

- `providers`: resolve variants for custom model profiles.
- `cli`: keep listing order; flush sessions before exit.
- `codemode`: deterministic tool paths; normalized scanned paths; skip search alias; inner-call block; honest results.
- `extensions`: Code Mode inner calls honor extension blocks, persona rules, and plan-mode gating.

## v0.19.8 — 2026-11-30

### Added

- `cli`: extension package commands install, remove, uninstall, list, update, enable, disable, doctor, link, new, and test, with local, npm, git, and URL sources.
- `config`: `extensions.installed` declarations record user and project installs, enabled state, and pins.
- `extensions`: one-run source caching, version pins with safe updates, and TypeScript or Lua scaffolding with a passing test fixture.
- `extensions`: engine declaration warnings and automatic repair of missing installs on start, reload, list, and doctor.

### Changed

- `docs`: extensions, CLI, config, and install guides document the full installation workflow; shipped extension skill synced.
- `extensions`: scopes come from the source manifest before trust approval; managed npm manifests preserve engine and capability declarations; dry runs print resolved entrypoints and manifests.

### Fixed

- `tools`: `glob` caps results at 100 and rejects `max_results` above 100.
- `extensions`: doctor reports load failures instead of swallowing them; update failures name the real cause; npm identity ignores version pins; conflicting extension ids are rejected.

## v0.19.7 — 2026-11-30

### Added

- `web`: guarded media streaming and Office asset routes with token-gated access and realpath containment.
- `web`: file previews dispatched by kind, including Office documents, spreadsheets, and slides.
- `web`: workspace tree toggles, drag-and-drop moves, dock animation, and full preview controls.
- `web`: persistent terminal shells that survive tab and socket detach, with a Ghostty-based terminal pane and lazy engine loading.
- `web`: terminal tab actions, composer hooks, and a pipe-shell fallback when node-pty is unavailable.
- `providers`: a typed models.dev catalog with a bundled snapshot and live provider fallback for context windows and reasoning support.
- `agent`: selected model variants route through provider requests, with OpenCode-style effort, toggle, and budget variants.
- `cli`: a variant picker, `/variants` command, truthful model facts, and a cycle keybinding in the TUI.
- `web`: resolved model facts, validated variant control, and a `/variants` command in the composer.
- `sessions`: restore provider, model, and variant when reopening a session.
- `config`: per-model variant defaults persist in user config.
- `web`: `ctrl/cmd+l` focuses the composer, with `alt+l` as a fallback.

### Changed

- `web`: the workbench maximum width increased to 900px.
- `providers`: live probes leave unpublished context windows unknown instead of guessing.
- `docs`: the web guide documents persistent terminals, preview controls, guarded previews, and model capability variants.

### Fixed

- `web`: workbench preview review findings across media streaming, previews, drag, and design.
- `web`: terminal parity review findings across attachment ownership, notifications, output caps, and focus restoration.
- `model-capabilities`: review findings across documentation, casts, restore errors, variant wire parameters, and turn guards.
- `web`: variant choices persist and `/variants` handles aliases and target selection.
- `web`: the context meter and model list reflect resolved reasoning state.

### Performance

- `web`: the PDF engine and worker load only when a PDF tab opens, so ordinary sessions do not pay for the asset.

## v0.19.6 — 2026-11-27

### Added

- `web`: a right-hand workbench with tabs, a workspace file tree, read-only previews with guarded edits, PDF annotations, diff review, PTY terminals, and an `@` file picker.
- `web`: token-guarded `/tree`, `/file`, and `/diff` endpoints with realpath containment, bounded listings, and explicit truncation.
- `web`: terminal transport over the browser protocol with resize messages, approval at shell open, output caps, and child cleanup on close or disconnect.
- `eval`: `--system-prompt` and `--prompt-name` compare prompt variants on the same tasks and record the variant in each report.

### Changed

- `agent`: the default system prompt is a structured operating manual covering investigation, change discipline, verification, and communication.
- `web`: slash autocomplete spans the composer width, matching the terminal's command panel.
- `web`: the task ledger and goal render inside the workbench Tasks tab with no change to their behavior.
- `docs`: the web guide, design system, product context, and README describe the workbench, terminal approval boundary, and project positioning.
- `packaging`: the web surface declares `node-pty` and allows its native build script.

### Fixed

- `cli`: transcript links open through a platform-safe URL handler that allows only `http`, `https`, and `mailto`.
- `web`: the context counter reflects the resumed session's usage instead of a stale value.
- `web`: the PDF canvas no longer collapses to zero width in a narrow dock, and dark-theme secondary copy on raised surfaces meets 4.5:1 contrast.
- `web`: tab and action icons use authored sprite SVGs instead of Unicode stand-ins.

### Performance

- `web`: the PDF engine and worker load only when a PDF tab opens, so ordinary sessions do not pay for the asset.

## v0.19.5 — 2026-11-26

### Added

- `extensions`: `.lua` entrypoints load through the same host as JavaScript, with `activate` and `test` exports, tools, commands, events, scopes, services, middleware, store, session, and diagnostics parity.
- `extensions`: a shipped Pi-compatible subagent example runs delegated agents in separate processes and documents single, parallel, and chain workflows.
- `cli`: `/mcp` opens an interactive picker that enables or disables servers and saves each toggle to user config.
- `cli`: markdown prompt templates in user and trusted project `prompts/` directories become slash commands with `$@` and `$ARGUMENTS` substitution.
- `cli`: startup config problems appear as a warning panel in the TUI and as stderr lines in non-interactive runs; `/doctor` lists current warnings.
- `cli`: tool boxes toggle with a mouse click, and `npm run bench:interactive` measures interactive startup and input latency.
- `agent`: per-turn timing records context build, preflight, first token, tool batches, and token counts in session events and `--mode json` streams.
- `packaging`: the npm package declares the `wasmoon` runtime and verifies the Lua asset during publish.

### Fixed

- `cli`: startup continues when config files contain malformed JSON, invalid values, unknown keys, or bad provider profiles.
- `cli`: `/btw` passes session tools to the generated response instead of running without them.
- `extensions`: a failed Lua activation no longer clears callbacks needed by fault-injection fixtures.

### Changed

- `config`: `runtime.bashConcurrency` defaults to `parallel`, so independent bash calls run together under a barrier exclusive with file operations.
- `config`: `ui.theme` defaults to `nord`.
- `config`: MCP servers accept `disable` and legacy `disabled` aliases that override `enabled`.
- `cli`: `/btw` now runs as a modal side-question overlay during a turn.
- `docs`: extension, CLI, command, config, and troubleshooting pages cover Lua extensions, prompt templates, MCP toggles, and config warnings.
- `skills`: the shipped extension skill documents Lua entrypoints and parity limits.

### Performance

- `agent`: tool results stream into the next model call instead of waiting for the full batch.

## v0.19.4 — 2026-11-24

### Added

- `cli`: `/undo` and `/redo` revert and restore the last turn's file changes and conversation pointer using git snapshots.
- `runtime`: git snapshot service with capture, restore, diff, and files backed by git plumbing; best-effort outside git repositories.
- `cli`: `/btw <question>` answers a side question from session context without mutating history or calling tools.
- `agent`: `AgentRuntime.generate()` runs a single no-tool model call for side questions.
- `cli`: `/cd` (alias `/chdir`) changes the working directory mid-session, expands `~`, validates the target, and re-scopes tools; the change is rejected while a turn is active.
- `cli`/`web`: the thinking indicator shows measured reasoning duration beside it in both surfaces.

### Fixed

- `providers`: local models from LM Studio, llama.cpp, and Ollama now report real tokens/sec and context window usage.
- `ci`: the release workflow publishes directly to npm instead of staging, avoiding staged-version publish conflicts.

### Changed

- `sessions`: `session_directory_changed` events record the workspace so resume restores the latest directory.

## v0.19.1 — 2026-11-22

### Changed

- `npm`: republish the v0.19.0 changes because npm held v0.19.0 in staging. No source changes since v0.19.0.

## v0.19.0 — 2026-11-22

### Added

- `tools`: `task` adds `list` and `start` actions; background records carry job kind, error, duration, output path, and timeout state.
- `runtime`: background shell jobs persist a PID, output file, and exit-status file, and reattach to a still-running child after restart.
- `runtime`: generic job kinds cover `shell`, `subagent`, `image`, and `codemode`, with registered producers and recoverers.
- `agent`: a timed-out foreground bash command moves to the background instead of being killed and reports its output path.
- `agent`: completed background jobs notify the session automatically and resume the turn when a steering queue is available.

### Fixed

- `providers`: OpenAI-compatible requests now send `none` for neutral `off` and `xhigh` for neutral `max`, avoiding 400 errors on models that reject `off` and `max`.
- `runtime`: cancel settles a background job immediately, propagates cancellation to produced work, and escalates to SIGKILL.
- `runtime`: background completion notices use one channel, system-message fallback works without a steering queue, and restored jobs do not re-announce stale results.
- `runtime`: output polling reads only appended bytes and keeps the event loop unblocked; finished output files are pruned.

### Changed

- `tools`: background stdout and stderr are combined in one record; `task wait` reports `timed_out` separately from the task's own status.
- `cli`: turn cancellation stops every background task in the session.
- `docs`: document background job kinds, task actions, and reattach behavior.

## v0.18.10 — 2026-11-22

### Added

- `agent`: Code Mode is available as the `execute` tool. It runs JavaScript in a confined runtime to orchestrate multiple Atom Lite tools in one call, with configurable timeout, tool-call, and output limits.
- `agent`: Code Mode builds nested namespaces from dotted and `__`-separated tool names.
- `agent`: compaction retries transient summarizer failures once and degrades gracefully by trimming the recent tail when compaction fails.
- `agent`: provider overflow now triggers one forced compaction and retries the turn.
- `agent`: tool result events carry Code Mode execution details for UI and session consumers.
- `skills`: bundle `code-review`, `docx`, `pdf`, `pptx`, and `xlsx` skills with their scripts, schemas, and licenses.
- `agent`: default system prompt documents when and how to use Code Mode efficiently.

### Fixed

- `runtime`: serialize concurrent approval checks so parallel tool calls no longer leave unanswered approval prompts.
- `runtime`: manual compaction clears stale context occupancy and reports failure instead of "nothing to compact".
- `agent`: long-horizon turns compact and continue across multiple turns without a fixed iteration cap.

### Changed

- `config`: add `runtime.codeMode` with `enabled`, `timeoutMs`, `maxToolCalls`, and `maxOutputBytes`.
- `agent`: Code Mode is added only when tools are available; direct tools remain available for simple tasks.
- `docs`: document Code Mode and its configuration.

## v0.18.8 — 2026-11-21

### Changed

- `npm`: republish the v0.18.7 changes because npm held v0.18.7 in staging. No source changes since v0.18.7.

## v0.18.7 — 2026-11-21

### Added

- `cli`: footer shows the model's context window, occupancy percentage, cumulative token and cache counts, cache-hit rate, and cost.
- `cli`: `/thinking` selects the reasoning level from the levels the active model supports; `/effort` is an alias. `keybindings.cycleThinking` can cycle them.
- `config`: `modelOverrides` and `modelThinkingLevels` carry per-model metadata and default thinking levels. The shipped model catalog can be refreshed by a curated remote overlay.
- `cli`: `/usage` prints token and cost totals grouped by the models that answered in the session.
- `cli`: `/q` is an alias for `/exit`.
- `agent`: a neutral seven-level thinking scale is clamped to each model's supported levels before a provider request.
- `cli`: a shipped model catalog plus a curated refresh overlay resolves context windows and reasoning capabilities.
- `usage`: per-call ledger records expose a separate tool and summary bucket for cost breakdowns.
- `bench`: TUI benchmarks cover streaming, keystroke latency, scrolling, and a side-by-side comparison against Pi's TUI.

### Fixed

- `cli`: streamed assistant answers now render after the current user turn instead of at the top of the transcript.
- `cli`: the status line shows `agent:default` when no other persona is selected.
- `cli`: provider and path are no longer duplicated in the footer and status line.
- `runtime`: plan mode returns an error naming the blocked tool and telling the agent to press Tab to switch to yolo mode.
- `cli`: tool-box clicks map to the correct block when the transcript is scrolled up.
- `agent`: Kilo gateway models resolve their context window from the catalog or provider metadata instead of showing zero.
- `web`: DuckDuckGo search uses browser-style headers to avoid bot blocking.

### Changed

- `agent`: the model context window is fixed for the session. Oversized requests are handled by compaction instead of growing the window.
- `agent`: context occupancy is unknown after compaction until the next response supplies real usage.
- `agent`: the window now resolves from profile config, user overrides, and the shipped catalog instead of live provider metadata or a model-name guess.
- `cli`: the status line and footer use two compact rows with the path dimmed after a pipe separator.
- `cli`: the footer reports the active thinking level for reasoning models.
- `cli`: the bundled `pi-tui` dependency is upgraded to 1.6.

### Performance

- `cli`: the live streaming block is reused and pre-warmed, cutting the first-token render from about 33 ms to about 6 ms.
- `cli`: the one-time cold render runs at startup, leaving no interaction frame over 16 ms in the live TUI benchmark.
- `cli`: stream sealing invalidates layout once per seal instead of twice; transcript pruning uses smaller batches to avoid scroll jumps.
- `bench`: 10k-line frame builds measure about 0.04 ms, streamed-line appends peak around 5 ms, and thinking frames measure about 0.7 ms against a 16 ms budget.

## v0.18.6 — 2026-11-19

### Fixed

- `web`: clicking the workspace path on Android or Termux now opens the in-app directory explorer instead of hanging on the unavailable native SAF picker.
- `cli`: thinking lines re-render with the current theme and terminal width instead of keeping stale styled output.

### Changed

- `web`: `hello` carries a `nativePicker` flag so the browser chooses a folder picker the host can actually open.

### Performance

- `cli`: reasoning streams wrap incrementally instead of re-wrapping the whole buffer each frame. Measured frame cost on a 512 KiB buffer at 120 columns drops from 35.01 ms to 2.41 ms.
- `bench`: add a thinking-frame metric with a 16 ms budget; 4k sealed lines measure 0.54 ms.

## v0.18.5 — 2026-11-19

### Added

- `agent`: normalize provider finish reasons (`length`, `MAX_TOKENS`, `max_tokens`, `content_filter`) through a shared resolver across Gemini, Ollama, OpenAI-compatible, and fake providers.
- `agent`: emit a `response_truncated` event when a model hits its output token limit.
- `runtime`: add `LockManager.cacheStats` and a bounded lock cache with idle-only eviction for long-session diagnostics.
- `agent`: allow a shared `lockManager` override on `AgentRuntimeOptions` for cross-batch tool exclusion.

### Changed

- `agent`: type the agent-loop session and tool-call boundary with `AgentSession` and `SessionEventLike`, cutting ad-hoc `as any` casts from 12 to 1.
- `cli`: display provider errors and output-limit truncations in the transcript.
- `web`: display provider errors and output-limit truncations as toasts.

### Fixed

- `agent`: resume a truncated answer once and return the full accumulated text to one-shot and JSON callers instead of only the final continuation.
- `agent`: place the truncation continuation in conversation flow so Gemini keeps the system hint global and other providers keep the resume hint next to the truncated answer.
- `agent`: surface provider content-filter blocks as errors instead of presenting them as complete answers.
- `runtime`: wire the shared lock manager into `AgentRuntime` so cross-batch tool exclusion actually runs.
- `runtime`: fix RWLock writer starvation under reader bursts, detach abort listeners, and bound the live lock map without evicting held locks.

### Performance

- No performance tuning in this release. The non-gating bench reports startup at 244.5 ms against a 300 ms budget; read and write tool overhead remains over its internal 5 ms budget (8.93 ms full, 6.57 ms partial, 5.55 ms write).

## v0.18.4 — 2026-11-19

### Added

- `context`: memory checkpoints use fixed sections, validate summaries with one corrective retry, keep a token-sized recent tail, and fold instruction files into a new baseline at each compaction.
- `context`: compaction events record schema version, covered count and tokens, kept count, model, strategy, and usage; legacy events still restore.
- `context`: `keepTokens`, `buffer`, `background`, and `warming` control the recent tail, compaction reserve, background summaries, and opt-in prompt-cache keep-alive.
- `context`: native compaction uses provider-side checkpoints when advertised; `compactionStrategy` and per-provider or per-model overrides select `auto`, `summary`, or `native`.
- `web`: `webfetch` streams bounded responses, negotiates content type, extracts main content, revalidates with ETag or Last-Modified, and spills oversized output to a readable artifact.
- `web`: `websearch` parses and ranks results, collapses duplicates, adds publication dates, and supports Tavily, Brave, Exa, and Serper from environment keys with cooldown and failover.
- `config`: a new `web` section sets fetch and search cache TTLs, byte and result limits, extraction mode, provider, and fallback.
- `agents`: a deep researcher persona produces structured, cited reports from layered web and local research.
- `skills`: ship the Anthropic skill-creator and improve skills, and update the extensions skill for the current API.
- `web`: the browser shows goal and compaction status beside the task ledger, accepts `/goal` through guarded messages, and restores goal state on resume.
- `tools`: add a non-gating web benchmark and `bench:web` with committed baseline and results.

### Changed

- `context`: compaction reserves accept a percent of the model window or an exact token count, independent of response headroom.
- `web`: cached fetch and search responses are held in memory for the process lifetime, with `no-store` responses excluded.
- `deps`: add `htmlparser2` for bounded HTML parsing without a full DOM library.
- `style`: tracked sources are formatted with Prettier 3.9; the generated compatibility matrix is excluded from formatting.

### Fixed

- `context`: native provider payloads replay on later builds and after resume instead of showing a placeholder.
- `web`: `webfetch` cache entries include the extraction mode, so changing `extract` no longer returns the previous mode's body.
- `web`: goal mutators are refused for read-only viewers and while a turn is running.
- `docs`: provider cooldown behavior now matches the search tool's failure handling.

### Performance

Measured on this machine with non-gating benchmarks.

- `web`: large HTML fetch p50 is 12 ms versus 14.07 ms in the committed baseline; plain-text fetch and search p50 are 6.6 ms and 4.76 ms versus 4.04 ms and 3.25 ms.
- `cli`: the final bench run reports startup at 222 ms; read-path overhead remains over its internal 5 ms budget (8.35 ms full, 6.37 ms partial).

## v0.18.3 — 2026-11-18

### Added

- `web`: the question dialog shows numbered steps, answered checkmarks, a live answered count, and arrow-key navigation between options.

### Changed

- `cli`: assistant text, thinking, and tool output invalidate the transcript every display frame (16 ms) instead of every 50 ms, so streamed text refreshes at the render rate.
- `web`: streamed text drains up to 512 characters per 16 ms frame instead of 64 per 48 ms, so fast providers do not back up the display queue.

### Fixed

- `cli`: switching models no longer prints a "switched to" line into the transcript; the persisted choice is still recorded in the session log.

### Performance

Measured on this machine with a local paced SSE server and a real browser. `bench` is non-gating.

- `providers`: Gemini first delta arrives in 7.9 ms versus 398.8 ms for the full 20-chunk response. Earlier builds buffered the response, so first token waited for completion.
- `web`: first token paints synchronously in 0.2 ms in a browser smoke test instead of waiting a 48 ms timer.
- `cli`: stream append max 3.76 ms and uncached live 200-line frame 0.77 ms (both budget ≤ 16 ms).

### Breaking

- `context`: the repo map is now off by default. Set `context.repoMap.enabled` to `true` to restore it; the docs warn against enabling it in a home directory that contains several projects.

## v0.18.2 — 2026-11-18

### Added

- `tools`: `read` returns bounded pages with a continuation cursor, so a long file resumes at the exact next line instead of ending in a dead-end truncation marker.
- `tools`: `read` lists directories with sorted entries, trailing separators, and the same paging cursor as text.
- `tools`: `read` detects images and PDFs from file bytes, attaches them inline, and enforces a 20 MiB media ingestion limit.
- `tools`: `read` corrects mistyped paths from a same-stem sibling, Unicode look-alikes, or a wrong-root absolute path, and suggests up to three ranked siblings otherwise.
- `context`: `read` discovers `AGENTS.md` and `CLAUDE.md` beside the path and injects them as project instructions for the session.

### Changed

- `tools`: text pages carry a header with the path, size, hash, and returned line range; line-number prefixes are model-visible reference, not file content.
- `tools`: the runtime `maxToolOutputBytes` cap stays authoritative; internal 50 KiB and 2000-line budgets bound each page before that cap applies.
- `agent`: the default system prompt answers general-knowledge questions directly without tools, prefers Mermaid fences for concept diagrams, and keeps inline image paths inside the workspace.
- `docs`: tool reference and troubleshooting describe paging, directory listings, media, path recovery, and the new media errors.

### Fixed

- `tools`: clipped read output now names the first unseen line, including after the output cap clips a page or a past-end tail.
- `tools`: NUL detection applies only to the consumed page, and the sha256 header still covers the whole file after a paged read.
- `tools`: directory listings sort by raw name, bound past-end tails, and keep header ranges consistent with the entries shown.
- `context`: adding or changing a discovered instruction file invalidates the context cache on the next build.

### Performance

Measured on this machine, 15 runs, 1024 KiB file. `bench` is non-gating.

- `read full`: overhead 9.52 ms (budget ≤ 5 ms, over).
- `read partial`: overhead 7.43 ms (budget ≤ 5 ms, over).
- `write`: overhead 5.01 ms (budget ≤ 5 ms, over).
- `startup`: `--version` 266.1 ms (budget ≤ 300 ms).

## v0.18.1 — 2026-11-18

### Added

- `context`: a default-on repo map injects a bounded map of workspace definitions into every turn, with deterministic relevance ranking and TS/JS, Python, Go, Rust, and generic sources; `context.repoMap` keys resize or disable it.
- `extensions`: a generated compatibility matrix and `/extensions doctor --json` name the supported, reduced, no-op, and unsupported APIs for each extension.
- `extensions`: `pi.store` persists namespaced JSON state across restarts and reloads with versioned migrations and archiving on unload.
- `extensions`: `pi.wrapTool` intercepts built-in and extension tools; `pi.provide` and `pi.consume` share versioned services between extensions.
- `extensions`: a capability manifest exposes declared scopes in the trust prompt, enforces `exec` and `fetch` allowlists, and reports denied scopes with a typed compatibility error.
- `extensions`: `atom-lite extension test` runs a fixture with a fake provider, fake TUI, and fake session; `pi.span` and `pi.metric` record bounded observability data in doctor.
- `cli`: `matrix:generate`, `skills:sync`, and `skills:check` keep generated artifacts and the shipped extension skill in sync.
- `agent`: the system prompt gives per-tool guidance, including when to use `question`, `todo`, `goal`, and `task`.

### Changed

- `extensions`: activation and reload are transactional. A factory that throws or a reload that fails leaves zero new registrations and keeps the previous set live.
- `extensions`: the model-visible tool set resolves from the live loader on every refresh, so tool changes, `--no-tools`, and reload take effect immediately.
- `extensions`: tool registration validates name and schema, renames collisions deterministically, filters hidden tools from the model, and rejects stale definition hashes.
- `extensions`: turn, message, tool, and lifecycle events are typed and awaited; handlers run behind catch, timeout, and a reload generation guard.
- `extensions`: `getSessionManager` returns a real session read model, entries persist through resume, and extension commands receive `ExtensionContext`.
- `release`: version bumps always increment the patch number, regardless of change size.

### Fixed

- `extensions`: async lifecycle handlers, command handlers, and dialog promises no longer leak unhandled rejections or hang when an overlay closes.
- `extensions`: removing an extension drops its providers and models from selection and does not persist partial provider config to `config.json`.
- `extensions`: `exec` no longer blocks the event loop and enforces `maxBuffer` in bytes for multi-byte output.
- `extensions`: compatibility documentation, diagnostics, and the shipped skill now match the implemented API.

### Breaking

- `extensions`: deferred (Tier 3) APIs now throw a typed `ExtensionCompatibilityError` instead of a raw `TypeError`. Check `pi.supports(name)` before calling one.

## v0.18.0 — 2026-11-18

### Added

- `tools`: `question` asks you to choose labeled options or type an answer mid-turn. Supports multi-select, a custom-answer row, tabs, and a review step; dismissal stops the turn instead of inventing an answer.
- `cli`: question prompt in the TUI with number, arrow, tab, space, and escape controls. It works in plan mode and falls back to a model-facing error without an interactive terminal.
- `cli`/`web`: every completed turn reports its measured wall time and output-token throughput (`56 tok/s`) from real provider usage and call timing.
- `web`: the sidebar shows the live context window (`1.3k / 200k`, percent and fill) from the runtime's current occupancy; reconnects receive the same value in `hello`.
- `web`: the header agent chip lists primary personas and switches the active profile for the next turn; the switch is refused while a turn runs.
- `web`: the MCP overlay gains a refresh action and per-server Connect/Disconnect controls; changes apply to the running process only and are refused during a turn.
- `web`: question tool calls render as a stacked form with single-select options, multi-select checkboxes, custom answers, and dismissal that stops the turn.
- `web`: the favicon is now an `A` monogram with an orbital ring and nucleus, legible at 16px and richer at 32px and above.
- `web`: a chat's row menu can pin or unpin it; pinned chats stay in a `Pinned` group above the dated history and the choice is stored locally.
- `web`: the sidebar workspace path opens the host OS's native folder picker on Linux, macOS, Windows, and Android/Termux, and switches the workspace to the selected directory.
- `agent`: the system prompt tells the model when to show generated images inline in the web UI.

### Changed

- `web`: the desktop transcript widens to 900px while the composer stays at 768px; MCP and persona state labels are clearer and low-contrast metadata is raised.
- `web`: the home state drops the four suggestion chips and the "Atom-lite can make mistakes" disclaimer; the heading sits directly above the composer.
- `repo`: the git skill automates audit, branch, commit, gates, merge, and cleanup behind an explicit push gate; local agent and Playwright artifacts are ignored.

### Fixed

- `cli`/`web`: sub-second turns show their measured duration (`0.4s`) instead of rounding to a misleading `0s`.
- `web`: the slash-command menu no longer flickers shut while a turn streams, or when session/context updates and viewport resizes arrive.

## v0.17.0 — 2026-11-16

### Added

- `cli`: `--serve --share` now binds the web server on the LAN and prints a direct LAN URL plus QR code. Phone access needs only the same Wi-Fi network and a scan.
- `agent`: goal system with persistent statement, criteria, and constraints; `/goal` command with set, status, pause, resume, clear, and complete subcommands; goal panel in the TUI sidebar.
- `agent`: task ledger (opt-in) that the model can write to decompose work; persisted through session resume and surfaced in the TUI panel and web UI.
- `cli`: `ctrl+j` toggles the sidebar; background fill on sidebar rows; hint lines removed for cleaner rendering.
- `context`: automatic stable-prefix prompt layout keeps system prompt, skills, and context headers fixed while conversation scrolls.
- `usage`: per-call cost ledger (opt-in) with monetary cost and no-cache counterfactual fields; provider cache counters surfaced in usage and ledger; ledger tokens attributed to context components.
- `eval`: full evaluation harness with repeated isolated trials, structured graders with partial credit, pass@1 and pass^k distributions, per-suite baselines with explicit updates, durable per-run artifacts, and failed-trial review.
- `eval`: deterministic fake-provider smoke gate for CI; eval maintainer skill and public eval documentation.
- `web`: task ledger panel and resizable sidebars in the web UI.
- `web`: share mode accepts the machine's LAN address in Host and Origin checks; the per-run token remains mandatory.
- `docs`: deterministic git maintenance skill; redesigned published docs with privatized ADRs and docs skill.

### Changed

- `cli`: the outbound tunnel provider, `--tunnel-command`, and the cloudflared setup step removed; `--no-qr` remains.
- `cli`: share mode does not open a local browser; it prints the local URL for diagnostics instead.
- `runtime`: goal state persists across compaction, pause, tools, commands, and TUI; goal injection works in plan mode without enabling write tools.
- `runtime`: model decides when to use the task ledger (not forced on every turn).
- `config`: new schema fields for goal, ledger, and eval settings.

### Removed

- `cli`: the outbound tunnel provider, `--tunnel-command`, and the cloudflared setup step.
- `eval`: legacy eval scripts replaced by the new harness.

### Performance

- `read` tool: full read overhead 6.00 ms (target ≤ 5 ms); partial read 1.88 ms; write overhead 4.38 ms; edit overhead 2.89 ms; bash overhead 0.41 ms.
- `startup`: --version 192.3 ms (target ≤ 300 ms).
- `frame build`: 1k components first render 0.82 ms, cached 0.19 ms; 10k streamed lines 0.00 ms; stream append max 3.72 ms.

## v0.16.2 — 2026-11-16

### Added

- `cli`: `--serve --share` publishes the web surface through an outbound HTTPS tunnel and prints a tokenized URL plus a terminal QR code for phone access.
- `cli`: `--tunnel-command COMMAND` substitutes another tunnel provider with a `{port}` placeholder, and `--no-qr` prints only the URL.
- `web`: the server accepts exactly one published tunnel hostname in Host and Origin checks. The per-run token remains mandatory for HTTP and WebSocket requests.
- `docs`: ADR 0021 records the explicit opt-in cross-machine path and keeps default serve mode localhost-only.

### Changed

- `cli`: tunnel and server shut down together on Ctrl-C, SIGTERM, tunnel failure, or early provider exit.
- `cli`: share mode does not open a local browser; it prints the local URL for diagnostics instead.
- `deps`: terminal QR rendering adds `qrcode` to the CLI dependency set.
- `release`: v0.16.1 was superseded before npm publication; v0.16.2 carries the same web changes.

## v0.16.0 — 2026-11-16

### Added

- `web`: assistant and thinking deltas are presented through a bounded pacing queue, so a burst provider reveals text in readable steps. A live stream uses plain text with a quiet caret and gets one final markdown render; history renders only the latest 80 events behind a `Load earlier messages` control that preserves scroll position.
- `web`: `write` and `edit` results render as inline unified diffs with a path/stats header, hunk separators, sign column, subtle add/remove tints, and word-level highlights. The full diff remains available through Copy.
- `web`: thinking disclosures are restored from durable `message.thinking` in session history instead of a volatile client cache, with explicit live/done labels and a short expand transition. Mobile adds safe-area padding, larger coarse-pointer targets, and internally scrolling code and diff blocks.
- `web`: tool cards start collapsed, thinking blocks stay expanded, the composer send button becomes the stop control while a turn runs with a quiet ring pulse, and selecting a skill in `/skills` inserts `/<name> ` at the composer caret.
- `web`: live thinking gains a drawn constellation mark, a faint wash, and a pulsing rail; completed thoughts keep the expanded disclosure. A mic button uses browser speech recognition where supported and inserts recognized text at the caret.
- `web`: Escape, `/stop`, and the server-side stop protocol cancel a running turn and end it with `stopped` instead of an error.

### Removed

- `web`: the separate activity status row above the composer. Running state is now carried by the send button and the live thinking block.

### Fixed

- `web`: switching sessions no longer loses, duplicates, or misplaces thinking blocks; a single view token invalidates queued stream frames and late events from the outgoing session. Reconnecting during a thinking turn produces exactly one live block.

## v0.15.0 — 2026-11-16

### Added

- `web`: `atom-lite --serve [port]` starts a localhost web server (default 7317, next free port on conflict) and opens a browser UI for the same agent runtime, tools, sessions, and approvals. The server binds localhost only, issues a per-run token carried by the page and every asset, and rejects requests with a foreign origin or host.
- `web`: assistant text streams into the transcript; tool calls render as collapsible cards with live output and their final result or diff; approval prompts offer approve, deny, and trust-for-session, and fail safe as a denial when the browser goes away.
- `web`: the sidebar lists workspace sessions with title, update time, and message count, and supports resume and new. Listings are workspace-scoped and use the same JSONL logs as the terminal.
- `web`: multiple tabs share the stream; the first tab controls, later tabs are read-only viewers, and control passes on when the controller leaves. Messages sent mid-turn join the runtime's steering queue and are delivered in order before the turn ends.
- `web`: a dropped socket reconnects and replays the in-flight turn once, using buffered events and session history sliced to before the turn. A pending approval survives the drop and fails safe if nobody returns.
- `web`: a ChatGPT-style workspace with a dated session sidebar, centered 768px transcript, unframed assistant prose, right-aligned user bubbles, a 28px composer, and a System/Light/Dark theme switch seeded from the configured UI theme.
- `web`: sessions can be renamed and deleted; deleting the active chat opens a fresh one first. The header model overlay refreshes its catalog from every configured provider, and effort and plan/yolo mode are visible and switchable from the composer.
- `web`: markdown supports local workspace images with a lightbox and Mermaid fences as themed SVG with a source fallback. The composer supports file attachments under `.atom-lite/attachments`, live `/skills` and `/mcp` overlays, a workspace explorer, slash autocomplete, a command palette, and `/export`.
- `sessions`: a per-session `.jsonl.lock` gives one live owner. The terminal and the server both refuse a session held by another process and name the holder; a stale lock from a killed process is reclaimed after a short grace period.
- `docs`: ADR 0019 records the server-side web surface and ADR 0020 records session ownership; `web/DESIGN.md` documents the visual system and component decisions.
- `tests`: web protocol, session ownership, browser-serve E2E, and editor keybinding coverage.

**Deliberately deferred for the web surface:** ANSI rendering, shell mode, extension widgets, and any cross-machine access. The terminal remains the primary surface.

### Changed

- `cli`: the prompt editor binds `ctrl+backspace` to delete the previous word and `ctrl+shift+backspace` to delete the current line; legacy `ctrl+w`, `alt+backspace`, and `ctrl+u` bindings remain.
- `sessions`: a new session is written on its first message; creating one and quitting without sending a message leaves no JSONL file.
- `web`: switching sessions preserves rendered markdown, Mermaid diagrams, and the cached thinking block; a pending stream batch is flushed before the transcript resets.

### Fixed

- `tools`: the JS grep fallback applies the `glob` filter on hosts without ripgrep; previously it silently reported non-matching files.
- `web`: `ws` is pinned to 8.23.0, clearing published high-severity memory-exhaustion and moderate memory-disclosure advisories in 8.18.3.
- `web`: session retirement, pending-approval resend, and runtime-state broadcasts now share one path each, so the ownership lock is released on every flush-failure path.

## [0.14.0] — 2026-11-12

### Removed

- Checkpoint feature removed entirely (ADR 0018): automatic pre-mutation snapshots, `/undo`, and the checkpoint runtime (~1,200 lines). Recovery is git-native now; use commits, `git stash`, or your editor's local history.
- `/diff` is now git-only: working-tree changes against `git HEAD` (added, modified, deleted, untracked), same `--stat` and path-filter syntax; outside a git repository it prints a clear unavailability message instead of falling back to checkpoints.
- The `runtime.checkpointing` config key is accepted but ignored; existing user configs still parse unchanged.
- Old session logs containing checkpoint events (`checkpoint_created` / `checkpoint_failed` / `checkpoint_unavailable` / `checkpoint_restored`) still resume cleanly and keep every message intact.
- Orphaned checkpoint capture directories (left by terminated workers before a manifest was written) are purged automatically at startup. Remaining legacy data can be removed manually with `rm -rf ~/.config/atom-lite/checkpoints`; measured on a real machine this reclaims gigabytes of stale captures.

### Changed

- `temp/` scratch directory excluded from Prettier and git.

## [0.13.0] — 2026-11-12

### Added

- `/trust` command: allow, deny, or reset project trust for extensions/agents from within a session (previously the decision could only be made once at the startup prompt).
- Transient scrollbar on the TUI transcript: appears on scroll activity while the content overflows and hides after an idle delay; streaming follow does not trigger it.
- `tests/e2e/` layer: the CLI binary is spawned end-to-end against a local stub provider, verifying the full flow (args → config → streamed tool call → read tool → session log → `--json` result) with no network.
- `tests/README.md` documents the test suite's layering (unit / integration / E2E), conventions, and anti-growth rules.
- `test-suite` agent skill (`.agents/skills/test-suite/SKILL.md`) for maintaining and auditing the suite.
- `extreme-single-file-optimization` skill (`skills/extreme-single-file-optimization/SKILL.md`): an evidence-driven process for optimizing one file with differential testing and a graded report.
- Test coverage added for: the background-task pipeline (`bash background:true` → `task` tool), tool-executor plan-mode gating and lock classification, every `checkApproval` branch, `createProvider` wiring, streamed tool-call assembly, context token budgeting, process-tree termination, session crash-recovery and retention pruning, skill discovery, and config schema validation.

### Changed

- Runtime limits (`runtime.maxParallelToolCalls`, `maxToolOutputBytes`, `maxBashTimeMs`) now reach `AgentRuntime` and the tools; they were documented but silently ignored. `npm run eval` accepts the same limits.
- Plan mode now blocks mutating MCP and extension tools unless they declare `readOnlyHint: true`; previously only the built-in `write`/`edit`/`bash` were gated.
- `read` and the four `lsp_*` tools declare `readOnlyHint: true`, so concurrent reads of the same path no longer serialize on a write lock and read-only turns no longer trigger checkpoints.
- Default system prompt slimmed by ~35% by merging redundant framing, keeping every functional fact and the persona-composition contract.
- `read`, `edit`, `write`, `grep`, and `glob` use non-blocking `fs/promises` IO, so parallel tool calls stop stalling each other and the TUI event loop.
- bash live-output forwarding is coalesced (at most one TUI event per 33 ms or 8 KB) instead of one event per stdout chunk, so chatty commands no longer flood the event pipeline and renderer. Delivery is unchanged: everything pending is flushed before the tool result resolves.
- `ToolBox` renders are cached per (mutation version, width); repeated renders during streaming no longer re-wrap every line of every box in the transcript.
- `ActivityIndicator.setPhase` skips no-op transitions, and tool-output events look up their box via a Map instead of a linear scan.
- `/export` redaction now also applies the shared `security/redaction.ts` rules, catching `key: value` secret forms the inline patterns missed.
- Unknown `--flags` warn on stderr instead of vanishing.
- Removed dead modules and exports: `cli/renderer.ts`, `cli/approvals.ts`, `context/compaction.ts`, the `ModelTurn` wrapper class, unused panel color helpers, and `estimateTokens`.
- Repository formatting brought under Prettier compliance (the `format:check` CI gate was failing on master for previously unmodified files).

### Fixed

- bash resolves as soon as the shell exits even when detached descendants (`setsid`, daemons) hold the output pipes open; the grace period before the pipes are destroyed is 500 ms. stdin-reading commands get an immediate EOF instead of blocking until the timeout.
- bash tool no longer prompts twice for one command when plan mode and an outside-workspace `cwd` both apply.
- `BackgroundTaskManager` prunes finished task records (bounded at 32) so long sessions cannot leak memory.
- grep passes the pattern after `--`, so patterns starting with `-` are no longer parsed as ripgrep flags.
- Checkpoint worker creation terminates and falls back to the synchronous path after a hard timeout instead of hanging the turn forever.
- `sessions.enabled` and `sessions.retentionDays` are honored: disabled sessions run ephemeral (in-memory), and retention prunes session files older than the configured window.

### Performance

- Tool-box click hit-testing renders from a per-child height cache: 291 → 0.07 ms per click on an expanded-box transcript (measured, -99.98%).
- Context build memoizes message token estimates: 2,292 → 133 ms per build on a 400-turn session (measured, -94%).
- Checkpoint capture memoizes ignore matchers, classifies entries from `Dirent`s, and stats each file once: create 99 → 58 ms, diff 63 → 35 ms on a 1022-file workspace (measured, -41..-46%).
- `webfetch` caches successful responses for 60 s (8 entries); grep/glob accumulate ripgrep output linearly instead of quadratic string concatenation.
- bash streaming and ToolBox rendering no longer re-wrap the whole transcript per output event on chatty commands (expected; the per-event cost is bounded by the cache instead of the transcript size).

## [0.12.0] - 2026-11-08

### Added

- Primary agent personas: bundled, global, project, and `.opencode` discovery with override precedence, trust gating, and `/agents`/`/agent` commands plus an agent picker.
- Persona system prompt composition, per-persona temperature, and tool permission policies (allow/ask/deny with glob patterns).
- Architect persona shipped by default alongside default, reviewer, and ultracode.
- Async checkpoint creation via worker threads to keep the TUI responsive, with synchronous fallback.
- Project trust review now covers untrusted project agent personas alongside extensions.
- Reload (`/reload`) rescans extensions, skills, agents, and project instructions.
- Status line shows the active agent name.
- ADR 0017 and `docs/agents.md` documenting primary agent personas.

### Changed

- Agent registry layering: project beats `.opencode` beats global beats bundled; untrusted project/opencode personas are hidden until the project is trusted.
- Persona body replaces the default role instructions while task discipline and tool policy remain intact.
- Checkpoint workspace file listing uses a single combined `git ls-files` invocation with fallback.
- `/reload` refreshes skill and agent registries and recomposes the active persona.
- Trust approval of project files reloads extensions and registers their commands.

### Fixed

- Bundled architect persona is now discovered (removed stray leading blank line).
- `/reload` no longer keeps a stale skill registry.
- Deleted or renamed agent personas are reflected immediately in pickers and lists.
- Active persona is cleared when it disappears after a rescan.
- Project config cannot override the user's `runtime.agent` selection.
- Permission globs split on the final colon so patterns may contain colons.

### Performance

- Checkpoint creation runs off the main thread to avoid blocking the TUI.

## [0.11.0] - 2026-11-07

### Added

- Thinking blocks now persist with assistant messages and are restored when revisiting/resuming a session in the TUI.
- Extensions documentation (`docs/extensions.md`) describing Pi extension support.

### Changed

- Transcript blocks gain vertical spacing (`Spacer`) for clearer separation between user, assistant, tool, and thinking blocks.
- User messages render with trailing breathing room before the agent reply.
- Type-safety cleanup: `Record<string, any>` replaced with `Record<string, unknown>` across CLI, providers, extensions, MCP, and context modules; typed interfaces for provider config, model entries, and schema properties.
- Context window and vision capability extraction use typed model entries instead of untyped records.
- Agent loop and model-turn types tidied (removed unused imports, clarified unreachable return).

### Fixed

- Thinking blocks no longer disappear when leaving and revisiting a session in the TUI.
- MCP manager now returns `undefined` from cleanup path instead of an implicit value.
- Extension tool argument coercion returns are typed correctly.

### Docs

- Added extensions documentation.
- Refreshed atom-lite-extensions skill.

## [0.10.0] - 2026-11-07

### Added

- TUI user messages now render in a distinct boxed panel (`UserBox`) for clear separation from tool panels.
- Four new color themes: dracula, monokai, nord, solarized.
- Release workflow skill (`.agents/skills/release-workflow/`) documenting the full ship procedure.
