# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

<!-- Dual-surface product: a Terminal TUI (ANSI) as the primary surface plus a
     browser UI served by `atom-lite --serve` (added 2026-11, secondary). The
     product schema has no terminal value, so the bare value stays `web`. -->

## Users

_(Derived from the repository's README, ADRs, and positioning.)_

Developers and agent builders who run coding agents from a terminal and want a
small, readable, hackable harness instead of a large orchestration product.
They work in a repository workspace, often against local or self-hosted models
(Ollama, LM Studio, llama.cpp), and sometimes against hosted OpenAI-compatible
endpoints, Gemini, or the default Kilo gateway. They value offline operation,
explicit safety boundaries, and the ability to extend the agent without forking
the core. A secondary use is the same developers reaching the agent from a
browser (`atom-lite --serve`) — a remote machine, another device, or a quick
look — without giving up the local-first runtime.

## Product Purpose

Atom-lite is a local-first, model-agnostic coding agent for the terminal. It
exists to keep the harness small while making the primitives strong: one agent
loop, a conflict-aware scheduler, durable sessions, context management, and
explicit safety boundaries. Success means a model can drive real repository
work (read, edit, search, run commands) reliably without a cloud account,
telemetry, or control plane, and without the harness becoming the product.

## Positioning

The mechanism a neighboring coding agent could not truthfully copy: **a
deliberately tiny core that gains surface area through Pi-compatible
extensions.** Atom-lite ships one agent loop, one conversation, one registry,
and thirteen built-in tools, then extends through unmodified Pi extensions (tools,
commands, events), MCP servers, and skills. Providers are interchangeable
adapters (OpenAI-compatible, Ollama, Gemini), so the model is a choice rather
than a lock-in.

## Operating Context

- Runs in an interactive terminal (TUI) as the primary surface, as a one-shot
  CLI task, or as a local web server (`atom-lite --serve [port]`, default
  7317, localhost-only, no account) driven from a browser; requires Node.js >=
  22.19 and is distributed on npm as `atom-lite`.
- Primary workflow: open a repository workspace, talk to the agent, approve or
  run tools, inspect streamed tool output/diffs, and resume sessions later.
- The web surface reuses the same runtime, tools, sessions, and approval
  semantics. A per-session lockfile gives one live owner at a time across the
  CLI and server, and a reconnecting tab replays the in-flight turn.
- Configuration lives in `~/.config/atom-lite/config.json` and per-project
  `.atom-lite/config.json`; secrets live in
  `~/.config/atom-lite/credentials.json` (0600) or environment variables.
- Sessions are append-only JSONL event logs, grouped by workspace and resumable.
- Modes are `plan` (blocks write/edit/bash) and `yolo`, with optional
  per-session and per-turn token budgets. The session task ledger stays
  available in both modes because it does not mutate the workspace.
- Extensions, MCP servers, and skills are discovered from the project and user
  directories; project extensions require explicit trust.
- Published documentation is Markdown under `docs/`, with `docs/README.md` as the index. Architecture decision records are private and gitignored; issues and specs live under `.scratch/`.

## Capabilities and Constraints

- **Thirteen built-in tools:** `read`, `write`, `edit`, `bash`, `grep`, `glob`,
  `webfetch`, `websearch`, `task`, `todo`, `goal`, `question`, and `tool_search`.
  Everything else (tests, git, builds, package managers) runs through `bash`.
- **One agent loop, no core sub-agents.** Parallelism lives inside a tool-call
  batch; the scheduler applies per-file read/write locks and a global `bash`
  barrier.
- **Provider-agnostic:** OpenAI-compatible adapter, native Ollama adapter,
  Gemini adapter, and a fake adapter for tests; provider profiles combine
  endpoint, model, auth source, and options.
- **Model capabilities:** one resolved object per profile and model — context
  window, output limit, reasoning support, and exact variants — from the
  models.dev catalog with an offline snapshot, live provider metadata, and
  explicit overrides. Both surfaces show the same window and variant list; an
  unknown window renders as `?` rather than a fabricated number.
- **Safety boundaries:** file tools resolve against the workspace and reject
  escapes; hash guards reject stale `write`/`edit`; shell approval modes and
  process-tree termination are enforced by the runtime.
- **Durability:** JSONL sessions, session index/search, recovery, context
  compaction with the full transcript retained, and a live context meter.
- **Extensibility:** in-process Pi extension compatibility (discovery, trust,
  tools, commands, events, UI surfaces, providers, reload), MCP client/tools,
  and built-in skills.
- **Terminal UI:** pi-tui-based renderer with streaming text, tool boxes, diff
  view, command palette, pickers, themes (auto/dark/light/ansi), mouse support
  that can be disabled, and no-colour fallbacks.
- **Web UI (v1 scope):** browser client over WebSocket against the same
  `AgentRuntime`; streaming chat text, markdown with syntax-highlighted code,
  local image rendering with a lightbox, Mermaid SVG diagrams, foldable thinking
  blocks, tool cards with live output and final result/diff, approval dialogs
  (approve / deny / trust-session), session list/resume/new/rename/delete over
  the same JSONL logs, multiple tabs with one controller, mid-turn input queued
  into the steering queue, reconnect with active-turn replay, model facts and
  variant selection in the composer, plan/yolo switching, native file
  attachments, skills and MCP overlays, a workspace explorer, slash commands and
  a command palette, and System/Light/Dark theming. Explicit opt-in share mode
  binds that surface on the LAN and prints a QR code for phone access.
  A right-hand workbench adds tabs, a workspace file tree and read-only preview with guarded edit mode, PDF preview with annotations, a diff review tab, PTY-backed terminal tabs, and an `@` file picker. Extension widgets stay deferred.
- **Constraints:** TypeScript strict on NodeNext ESM; the small-core principle
  (new built-in tools need strong justification against ADR 0001); local-first
  with no telemetry or hosted database (ADR 0004); the web server binds
  localhost only and is token-guarded against localhost CSRF.
- **Decided:** the browser is an observe + steer surface for session state — goal, ledger, compaction, approvals, questions, and context meter — not a pixel-parity TUI (ADR 0024). ADR 0025 reverses the terminal-only deferral for the right-hand workbench: browser file editing and PTY terminals are in scope there, with approval at shell open. Extension widgets stay deferred.

## Brand Commitments

- Name: **Atom-lite**. Tagline: "Local-first, model-agnostic coding agent for
  the terminal."
- License: MIT. Author: Atom-lite contributors. npm package: `atom-lite`.
- Voice in docs is direct, technical, and anti-hype: it explains trade-offs and
  records decisions as ADRs rather than marketing claims.
- No logo or wordmark guidance beyond `assets/atom-lite.png` and the README
  banner.

## Evidence on Hand

- `README.md` — short landing page with install, quick start, feature list, and the documentation map.
- `docs/README.md` — public documentation index. Topic pages cover CLI, commands, config, tools, providers, agents, sessions, goals, extensions, web, safety, and troubleshooting.
- `docs/agents/` — internal conventions for automated agents. `web/DESIGN.md` records the web surface design system.
- Architecture decision records are private to maintainers and are not part of the published documentation.
- `tests/` — behavioral test suite; `scripts/bench.mjs` — non-gating benchmark.
- `CHANGELOG.md` — release history through 0.9.0.
- **Absences future work must not fabricate:** no customer testimonials, case
  studies, press coverage, pricing page, hosted service, or user-count claims
  exist in the repository.

## Product Principles

1. **Small core, strong primitives.** Add capability by strengthening the loop,
   scheduler, context, and safety layers — not by accumulating orchestration.
2. **The model decides; the runtime enforces.** Validate arguments, enforce
   workspace boundaries, schedule calls safely, and return accurate results
   without hard-coding a workflow.
3. **Local-first is a hard constraint.** No account, telemetry, or control plane
   may become required to use the product.
4. **Extend, don't fork.** Pi extension compatibility, MCP, and skills are the
   preferred path for new surface area.
5. **Thin harness, not weak engineering.** Streaming failures, concurrent file
   access, timeouts, large outputs, context exhaustion, and session recovery are
   handled deliberately.

## Accessibility & Inclusion

- Keyboard-first operation; mouse support is optional and can be disabled
  (`ui.mouse: false`).
- Themes include `auto`, `dark`, `light`, and `ansi`; `NO_COLOR` and
  `--no-color` always win.
- Streaming and status output must remain usable in narrow terminals and
  without colour.
