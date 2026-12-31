# Tools

Atom-lite ships built-in tools. The model chooses which to call; the runtime validates arguments, applies permissions, and schedules execution.

| Tool          | Behavior                                                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `read`        | Inspect files, directories, images, and PDFs, with ranges.                                                                                |
| `write`       | Create or replace a file. Run the configured formatter after the write.                                                                   |
| `edit`        | Find-and-replace edit, single or batched via `edits[]`; exact match first, then Unicode- and line-wise fallbacks; preserves line endings. |
| `bash`        | Run a shell command (in `shell.shellPath`, with `shell.shellCommandPrefix`). Tests, Git, builds, and manual formatter runs go here.       |
| `grep`        | Search file contents with ripgrep, with a JavaScript fallback.                                                                            |
| `glob`        | Find files matching a glob pattern.                                                                                                       |
| `webfetch`    | Fetch a URL and convert HTML to markdown.                                                                                                 |
| `websearch`   | Search the web and return ranked results.                                                                                                 |
| `task`        | Inspect, wait on, cancel, apply, discard, or list background jobs.                                                                        |
| `question`    | Ask you to choose an option or type an answer mid-turn.                                                                                   |
| `tool_search` | Search deferred and Code Mode tools with BM25 and load matches for the next call.                                                         |

## Default tool surface

The model sees `read`, `write`, `edit`, `bash`, and `tool_search` by default. `grep`, `glob`, `webfetch`, `websearch`, `task`, `goal`, and `question` are registered as deferred tools and load on demand through `tool_search`. Enabling LSP adds its tools directly. Pass `--tools` with an explicit list to declare named tools directly instead. Code Mode (`execute`) is off by default; set `runtime.codeMode.enabled` to `true` to enable it.

`goal` stays advertised for the whole session when enabled, even before a goal exists, so creating or clearing a goal mid-session does not rewrite the leading tool declaration and invalidate the provider's cached prefix; calling it without a goal returns `GOAL_NOT_SET` (see [Goals](./goals.md)). `question` is offered only in a client that can render a prompt, which is constant per process. Real tool changes (MCP discovery or reload, extension reload, a Code Mode surface change, a `tool_search` activation) are explicit cache boundaries and appear in cache-miss diagnostics.

`edit` accepts either `old_string`/`new_string` for one replacement or `edits: [{ old_string, new_string, replaceAll? }]` for multiple disjoint replacements in one call. Each entry matches the original file text before any replacement is applied; overlapping or ambiguous batches fail without writing. The result includes the changed lines from the diff, capped at 3,000 characters, and points to the file when the diff is cut.

## Reading large files

`read` returns a bounded page: at most 2000 lines or 50 KiB of content, whichever comes first. The header names the path, size, and returned line range. Each text line is prefixed with its 1-based number for reference; the prefix is not file content. Lines longer than 2000 characters are clamped with a visible marker. When more content remains, the result ends with `[Output truncated. Continue reading with offset: N]`. Pass that offset to the next call to resume at the exact line.

```jsonc title="tool call"
{ "path": "src/large.ts", "offset": 2001, "limit": 2000 }
```

A negative `offset` reads from the end of a file: `offset: -100` starts 100 lines before the end. Directories accept only positive offsets.

The runtime [`maxToolOutputBytes`](./config.md) cap is authoritative and applies on top of these bounds. With its default of `30000`, the smaller cap wins. If the cap clips first, the cursor still names the first line you did not see. An offset past the end returns the file's last lines and states the actual line count.

A directory path lists its entries instead of failing. Directories come first with a trailing `/`, then files in name order. Use the same `offset` and `limit` arguments to page the listing; the cursor follows the same form as text reads. Symlinks appear as entries but are not followed.

Images and PDFs are detected from file bytes, not extensions, and reach the model in a user message that follows the tool result, since providers accept media only there. Vision support comes from the model catalog, provider metadata, or `supportsVision` config; when it is unknown the media still attaches, and an explicitly non-vision model returns `UNSUPPORTED_MEDIA`. Media ingestion is capped at 20 MiB; a larger file returns `MEDIA_TOO_LARGE`. Text files have no size limit: reads stream in bounded chunks and hold only the current chunk plus the page.

`read` also accepts absolute paths into the installed package's shipped `docs/` and `examples/` directories from any workspace, so the agent can read its own documentation. Other outside-workspace paths still need approval. See [Safety](./safety.md#workspace-boundary).

A missing path is corrected when one sibling has the same stem with another extension, when a name differs only by Unicode look-alikes, or when an absolute path was written from the workspace's parent directory. Otherwise the error names up to three ranked sibling suggestions, and a missing folder names its nearest existing parent. Recovery never reads outside the workspace.

`AGENTS.md`, `CLAUDE.md`, and `MEMORY.md` files beside a path you read become project instructions for the session. The walk stops at the workspace root, and root-level instruction files are always injected. See [Project instructions](#project-instructions) for all instruction sources and how changes are reported.

## Project instructions

Project instructions load from built-in files and from the [`instructions`](./config.md#instructions) config array. Built-in sources are `AGENTS.md` and `MEMORY.md` in the user config directory, `AGENTS.md`, `CLAUDE.md`, and `MEMORY.md` in the workspace, and matching files beside paths you read. Configured entries can be relative paths or globs searched from the workspace up to the project root, `~/` paths, absolute paths or globs, or `http(s)://` URLs fetched once at startup with a 5-second timeout.

Every source is rendered with its provenance as `Instructions from: <path>\n<content>`. Sources are deduplicated by resolved path, and an empty file adds no message. `MEMORY.md` injects whole. Every other instruction file and configured source is capped at `context.maxProjectInstructionBytes` (default `30000`).

Instruction changes take effect on the next context build, without `/reload` or a restart. The update appears after the previous instruction messages and before conversation history, so the model sees it before the next prompt:

- Added: `Instructions from: <path>\n<content>`.
- Changed: `The instructions from <path> changed. Here's the diff:` followed by a fenced `diff` block with 3 lines of context when the diff is shorter than the replacement text. Otherwise: `The instructions changed:\nInstructions from: <path>\n<new content>`.
- Removed: `The instructions from <path> no longer apply.`

Deleting a source, or any `ENOENT` read error, removes it and sends the removal message. Any other read error preserves the last known content instead of treating the source as removed. Updates are frozen into the session log, so resume and fork replay the stored text without needing the original files. Compaction folds the current sources into a new labelled baseline. See [Sessions](./sessions.md#compaction) for the session-log details.

## Searching

`grep` searches file contents by regular expression and `glob` finds files by pattern. Both accept an optional `path` inside the workspace, or an absolute path into the installed package's shipped `docs/` or `examples/` directory for self-documentation reads. See [Safety](./safety.md#workspace-boundary). `grep` returns matching lines by default (`content`), or matching files (`files_with_matches`) or per-file counts (`count`); `max_results` defaults to 100 for both tools, and output is also bounded by `runtime.maxToolOutputBytes`. In `count` mode per-file counts stay exact: the result cap limits how many files are listed, not the count reported for each one.

By default, searches prune `.git`, `node_modules`, `dist`, and `.next` without walking them. Name the directory in the pattern to search it anyway, for example a glob of `node_modules/**`. Patterns are anchored to the search root: a pattern that starts with a directory name matches relative to `path` (or the workspace), not to the shell's working directory.

## Web fetch

`webfetch` takes a `url` and optional `format` (`text`, `markdown`, or `html`), `timeout` in seconds, `freshness`, and `extract` (`auto`, `main`, or `full`). Markdown is the default. The tool sends format-specific `Accept` headers and reads the response in bounded chunks, cancelling the stream once the useful-text threshold or `web.fetch.maxBytes` is reached. A body over the byte cap returns `OUTPUT_TRUNCATED: response too large`.

The `extract` mode selects the main or article element when it is substantial, always prefers it with `main`, or converts the whole body with `full`. Page title and description come back in structured content, not in the model-visible text. When the converted result exceeds the output cap, the full text is written to a bounded output-artifact directory and the model sees a preview plus `OUTPUT_TRUNCATED: full output at <path>`; that path can be read with `read`. The artifact is not a cache entry.

The result is capped by the smaller of `web.fetch.maxOutputChars` and `runtime.maxToolOutputBytes`. With `freshness` set to `fast` (the default), a cached result is returned immediately and refreshed in the background while it is stale; `fresh` revalidates with ETag or Last-Modified and reuses the body on `304`; `strict` bypasses and never populates the cache. Responses marked `Cache-Control: no-store` are not cached. Cache lifetime and limits are set in [`web`](./config.md).

## Web search

`websearch` takes a required `query` and optional `num_results`. It parses results, removes tracking parameters, collapses duplicate destinations, and ranks by query-term matches with domain diversity. The text result keeps a numbered title, URL, and snippet layout; structured content carries title, URL, content, and published fields. An empty result set returns `No results found.`; three consecutive empty results or a provider challenge page surface as an error (`isError: true`) and open a short circuit breaker instead of being reported as legitimate zero-hit answers.

`web.search.maxResults` supplies the count when `num_results` is absent and caps an explicit value at 20. Search selects Tavily, Brave, Exa, or Serper from environment keys. With no key configured it uses DuckDuckGo's HTML endpoint, and when DuckDuckGo fails it tries Bing's HTML results. A failing provider is cooled down and skipped on later calls; set `web.search.fallback` to `false` to disable failover and the HTML fallbacks. The same `freshness` modes as `webfetch` apply. Provider keys and cache settings are in [`web`](./config.md).

## Code Mode

`execute` runs JavaScript in a confined runtime to orchestrate multiple Atom Lite tools in one call. See [Code Mode](./codemode.md) for when to use it, surface modes, the catalog, `search`, `fetch`, limits, detach, and restart behaviour. Simple tasks should still use direct tool calls.

Available tools are exposed as `tools.<name>(...)`. Limits are configured under `runtime.codeMode`: `enabled`, `timeoutMs`, `maxToolCalls`, and `maxOutputBytes`. Set `"background": true` to return a task id immediately and run the script as a `codemode` job; completion notifies the session like any other background job.

### Job lifetime and restart

A Code Mode job has a lifetime of its own, derived from neither the foreground wait nor the turn that started it. It runs until the script ends, is cancelled, or the process stops; there is no wall-clock kill. Cancelling a job stops the script and records the cancellation. A job that was running when the process stopped is reported as `lost` on the next start, with its task record intact, and is never replayed; no Code Mode work is re-executed on startup. The `task` tool can still inspect it and read whatever output was captured. Lost is a real status, not a throw.

### Foreground wait and detach

A foreground `execute` waits for the script up to a budget instead of killing it. The configured wait is `runtime.codeMode.timeoutMs` (default `120000` ms); an optional per-call `timeout` (ms) overrides it. `background: true` still returns a task id immediately. A script that outlives the wait keeps running as a job; the call returns its task id and the result arrives later with the same text a foreground run would have produced. The wait never interrupts an inner tool call. Cancelling a turn cancels a script that is still being waited on; a script that has already detached is not cancelled.

### Result format

The result text is honest about what happened: the final value as JSON; on failure `Code Mode failed (<kind>): <message>` plus any `Suggestions:`; a `Warnings:` section for unhandled rejections and other runtime warnings; a `[output truncated; byte limit <n>]` notice when output exceeds `maxOutputBytes` (the runtime also truncates the value in-band and names the byte limit); then any `console` logs. A clean script with no warnings or logs returns exactly the final value. The structured result keeps the admitted `toolCalls` list, the `truncated` flag, and `warnings`.

### Plan mode

In plan mode `execute` is admitted, but every inner tool call is still gated by the same per-tool rules as direct calls: read-only tools (reads and searches) and `bash` run, while a mutating call (`write`, `edit`, or any tool not marked read-only) is refused with the plan-mode explanation naming the blocked tool and how to switch modes, which fails the script. A read-only script succeeds. `bash` keeps the approval gate it has outside yolo mode. Yolo mode is unchanged. Plan-mode behavior applies per inner call, not to `execute` as a whole.

### Surface mode

`runtime.codeMode.mode` selects the tool surface. `"direct"` (default) offers `direct` and `model-only` tools plus `execute`; `hidden` tools are never offered, and `deferred`/`codemode` tools are declared only after `tool_search` loads them. `"hybrid"` keeps `execute`, `edit`, `write`, `bash`, and the session tools direct, plus `model-only` tools and any `tool_search`-loaded tools; every other tool is callable only from a script. `"execute"` is catalog-first: the model is offered `execute`, `question`, `task`, `goal`, `model-only` tools, and `tool_search`-loaded tools; every other tool is callable only from a script. In the catalog modes (`"hybrid"` and `"execute"`) the system prompt carries a Code Mode catalog: a budgeted (~2000 token) list of each catalogued tool's TypeScript signature grouped by namespace, cached against the tool inventory and re-rendered when the inventory changes. Dotted names and `__` separators form nested namespaces; `search` finds tools not listed.

### Tool paths

Tool paths resolve identically regardless of registration order. Dots and double-underscore separators both produce the documented namespace path (`mcp__server__tool` and `mcp.server.tool` are `tools.mcp.server.tool`); a tool and a deeper path sharing its prefix are both callable. The canonical path is the tool name split on `.` and `__`, empty segments dropped, rejoined with `.`. Before a script runs, every `tools.<path>` it references is checked against the inventory; an unknown path fails with the runtime's `UnknownTool` diagnostic naming the path and suggesting a real one, before any inner tool executes (no side effects). Extension tools appear in the catalog without the `__atomToolHash` definition token; direct calls still require it.

### Inner images

When a tool called inside a script produces images, those images are returned with the `execute` result in the same structured shape a direct image-returning call uses. The result text stays the script's final value; images ride alongside it in call order. A text-only script returns no images and an unchanged result. Images are subject to the same media size limits as direct `read` calls.

### `fetch`

Scripts have a `fetch(url, init?)` global for HTTP requests. It accepts an optional `method`, `headers`, and `body` (string, or object serialized as JSON), follows redirects manually, and returns a streaming `Response` with `text()`, `json()`, `bytes()`, `arrayBuffer()`, and a readable `body`. The same URL validation and persona rules as `webfetch` apply to the initial request and every redirect hop: only `http:` and `https:` are allowed, URLs with credentials are refused, and a persona rule denying a URL refuses the request. Redirects to a non-HTTP scheme or to a denied host are refused after the first hop; cross-origin redirects drop `Authorization`, `Cookie`, and `Proxy-Authorization` headers; more than twenty redirects fails. Each request has a thirty-second cap. `file:` URLs are refused.

### Discovery

In execute mode the catalog lists each catalogued tool's signature grouped by namespace. An overflowing namespace reports how many tools are hidden and points at `search`. Use `search('query')` or `tools.search({ query })` to find an unlisted tool; copy a returned path verbatim and do not build a path from a computed value. An unknown path still suggests a real one from the current inventory.

Script `search()` and `tool_search` share the same Okapi BM25 ranker: an exact tool-name query ranks that tool first, tools matching more distinct query terms rank above tools matching fewer, and tokenization splits camelCase, stems plurals, and segments non-ASCII text with `Intl.Segmenter`. `model-only` and `hidden` tools are absent from the script `tools` object and `search()`, so `tool_search` itself is not callable from a script. `tool_search` complements the catalog in `hybrid` and `execute`: it searches only undeclared `deferred` and `codemode` tools and activates matches for direct calls. See [Tool search](#tool-search).

## Scheduling

A tool-call batch runs with at most `runtime.maxParallelToolCalls` (default `10`) concurrent calls. Per-file read/write locks prevent conflicting edits. `bash` calls run together under a shared barrier by default; set `runtime.bashConcurrency` to `serial` to make each `bash` call a global exclusive barrier. Background jobs (shell, subagent, image, Code Mode) share a separate cap set by `subagents.maxConcurrent` (default `10`).

Each result is capped at `runtime.maxToolOutputBytes` (default `30000`). When output exceeds the cap, the full stream is saved to a file, the result includes `outputPath`, and the visible text keeps both ends: the first lines and the last `output tail` bytes, where a failing command reports the failure. Carriage-return progress updates collapse to the final text of each line in the visible result; the artifact keeps the raw stream. The runtime applies the same head-and-tail rule to any tool result that is still over the cap. A `bash` call times out at `runtime.maxBashTimeMs` (default `120000`). A foreground command still running at that deadline moves to the background instead of being killed, keeping its collected output and reporting `outputPath`; without a background manager it is stopped and the result includes the effective `timeout_ms`.

## Background tasks

```jsonc title="tool call"
{ "command": "npm run build", "background": true }
```

`bash` starts the process and returns a task id. The session is notified automatically when the task finishes, so you do not need to poll for completion. In the terminal UI, pressing `alt+b` (or `keybindings.backgroundShell`) moves a running foreground `bash` call to the background; the tool result tells the model the user did it and returns a task id. The same shortcut covers foreground `bash` calls inside foreground subagents, whose completion notice goes back to that subagent. A record carries `status`, `exit_code`, `signal`, `output`, `duration_ms`, `truncated`, and `outputPath` with the full uncapped stream. Failures also carry `error`; a wait that reaches its deadline reports `timed_out`.

Use `task` to inspect or control tracked work:

| Action    | Arguments                       | Behavior                                                                           |
| --------- | ------------------------------- | ---------------------------------------------------------------------------------- |
| `status`  | `id`                            | Return the live record.                                                            |
| `output`  | `id`                            | Return the live record, including collected output.                                |
| `wait`    | `id`, `timeoutMs`?              | Block until the task ends or the deadline; reports `timed_out`.                    |
| `cancel`  | `id`                            | Stop the process and report `cancelled` immediately.                               |
| `list`    | none                            | Enumerate all tracked tasks.                                                       |
| `start`   | `kind`, `params`?, `timeoutMs`? | Launch a produced job; returns a task id, `outputPath`, and effective `timeoutMs`. |
| `apply`   | `id`                            | Land a pending subagent worktree patch in the parent workspace.                    |
| `discard` | `id`                            | Drop a pending subagent worktree without touching the parent.                      |

`kind` is `subagent` or `image`. Shell jobs start through `bash` with `background:true`, and Code Mode scripts through `execute` with `background:true`; both appear as jobs here and support `status`, `output`, `wait`, `cancel`, and `list`. `image` runs `params.command` and reports `params.path`. A kind without a registered producer returns `NO_PRODUCER_FOR_<kind>`.

`task start` accepts an optional top-level `timeoutMs`. A positive integer overrides the configured default for that job only. `null` disables the wall-clock timer for that job. There is no hard upper bound, and values above the timer maximum are clamped internally so they do not fire immediately. The effective value is stored on the task record as `timeoutMs` and shown by `task status` and `task output`. Subagent declared checks use the job's effective timeout as their deadline. A `null` job timeout gives checks no deadline beyond each command's own `runtime.maxBashTimeMs` limit.

`subagent` delegates one bounded task to a persona whose mode is `subagent`. Its `params` are `prompt` (required), `agent`, `model`, `isolation` (`worktree`, `readonly`, or `shared`), `outputSchema`, `checks`, and `path`. Top-level `agent`, `model`, and `path` are aliases for the matching `params` fields; a pair with different values fails with `CONFLICTING_FIELDS`. Isolation resolves in this order: `params.isolation`, then user config `subagents.isolation` (default `worktree`), then the persona-derived default (`worktree` for a persona that can mutate the workspace, `readonly` for a read-only persona). A `worktree` worker runs in a private Git worktree and its patch is landed with `apply` or dropped with `discard`. A `shared` worker edits the parent workspace directly and reports no worktree. A `worktree` request in a non-Git workspace fails with `ISOLATION_UNAVAILABLE`; pass `isolation: "shared"` or `"readonly"` instead. Checks run in the task workspace and require a mutable isolation mode; declaring `checks` with `readonly` fails with `CHECKS_NOT_ALLOWED_IN_READONLY`. Check commands must also be allowed by the selected persona's `bash` policy, and extension `tool_call` guards see them. The worker submits through a hidden `submit_result` tool. The runtime validates the submitted data against `outputSchema`, runs the declared `checks` itself, and records evidence from observed commands and workspace snapshots. The task record carries a structured `envelope` with the summary, data, verification status, checks, evidence, changed files, worktree state, usage, child session, and a typed error when the task fails. Use `apply` to land a pending patch and `discard` to drop it; both require a pending worktree.

Subagents run with an independent lifecycle. Stopping the parent turn cancels running shell, image, and Code Mode jobs, but leaves subagents running until they finish or you stop them. Use `/subagents` in the terminal UI or the Subagents tab in the web UI to inspect live transcripts, select and stop any running worker, or stop all of them. In the terminal UI, `/subagents` opens a searchable picker of running and recently finished workers; Enter opens the full-screen transcript and Escape returns to the picker. Child transcripts stream from the worker's `AgentRuntime` events and backfill from the durable child session log, so finished workers remain inspectable from their child session id. Streamed transcript updates coalesce to the frame cadence, with the first delta delivered immediately and one trailing flush per burst, while structural events such as tool calls, tool results, and completion update immediately. A user stop aborts the child turn, preserves a changed worktree as `pending`, and does not start a new parent turn.

A subagent never resumes. On restart a running subagent job is reported `lost` with `PROCESS_LOST_ON_RESTART`, its record stays inspectable, and a changed worktree is preserved with its patch. No model turn or tool side effect is replayed.

`wait` uses `timeoutMs` as its wait budget and defaults to `30000`; this is caller patience and does not change the job's own lifecycle. At most ten shell and produced jobs run at once by default (`subagents.maxConcurrent`); starting one above the cap returns `COMMAND_FAILED` without invoking the producer. Internal tracking jobs (Code Mode foreground waits, goal review) are not counted. Cancelling a shell job escalates to `SIGKILL` if the process ignores `SIGTERM`. Task records are stored per workspace and survive a restart, so `task status/output/list` still work. Shell jobs store the child PID, output file, and exit-status file. On restart a still-running child is reattached and waited on; its original exit code and output are reported when it ends. On Linux the stored token is checked against `/proc/<pid>/cmdline` before reattach or kill; on other platforms only PID liveness is checked, so a recycled PID cannot be ruled out. Jobs of kind `image` and `codemode` carry a recovery descriptor; a host that registers a recoverer for that kind resumes the work from the stored descriptor on restart instead. Unregistered kinds fall back to `PROCESS_LOST_ON_RESTART`. Subagent jobs are always lost on restart and are never replayed. Recovered jobs are not re-announced until they settle again. Finished records are retained for later inspection, with the oldest pruned first.

## Plan mode

`plan` allows built-in read-only tools, `bash`, and any tool that declares `readOnlyHint`, including MCP and extension tools. `write` and `edit` are blocked. `bash` can change the workspace, so plan mode no longer guarantees no mutation; it still goes through the approval gate described in [Safety](./safety.md#approvals) whenever approvals are present and the mode is not `yolo`, and non-interactive runs deny it. The `goal` and `question` tools stay available because they change session state or ask for input without touching the workspace. The `task` actions `start`, `cancel`, `apply`, and `discard` are blocked in plan mode. Toggle with Tab or set `runtime.mode`.

## Bash-only mode

Bash-only mode restricts the model to the `bash` tool. It is an orthogonal runtime flag: it composes with `plan` and `yolo` mode and with approvals, and it is controlled by `/bash-only [on|off|toggle|status]` in the terminal UI or the user-config field `runtime.bashOnly` at startup. A session toggle never writes config. `/new` and resumed sessions start from `runtime.bashOnly`.

While bash-only mode is on:

- The model is offered exactly the registered shell tool (`bash`), in every Code Mode surface (`direct`, `hybrid`, and `execute`), regardless of tool exposure or tools loaded by `tool_search`. The Code Mode catalog is suppressed.
- Every other tool call is refused by the tool executor with the error result `Bash-only mode is active. The "<tool>" tool is disabled in bash-only mode. Use the "bash" tool for all work.` This applies to direct calls, alias-resolved calls, MCP and extension tools, `task`, session tools (`goal`, `question`), and Code Mode inner calls.
- Every model request carries this instruction in the dynamic tail context (never stored in session history): `Bash-only mode is active. The only tool available is "bash"; every other tool is blocked. Do all work through bash: read with cat, search with grep/rg, edit with sed/heredocs/python, fetch with curl, and verify by running build/test commands. Pass cwd explicitly; cd does not persist between calls.`

`bash` itself keeps its approval gate in `plan` mode and its persona permissions. Background shell jobs (`background: true`) still start and notify the session on completion. User-side slash commands (`/goal`, `/btw`, `/undo`, and others) are unaffected.

Like plan mode, bash-only mode deliberately admits the shell: the workspace can still be changed through `bash`, and approvals and persona rules remain the guardrails outside `yolo`. Edits made through the shell are not tracked by the file-tool diff and undo machinery.

## Write and edit output

`write` replaces a file's whole contents, creating it if needed, and `edit` makes a precise find-and-replace. Neither needs a prior read or a hash argument, so `write` can replace an existing file directly.

`write` and `edit` results carry a display diff capped at 400 lines: a change region longer than that shows the first 200 removed and first 200 added lines with a truncation count, and a file over 200,000 characters shows `(diff too large to display)` instead of a diff. In the interactive TUI, the diff block streams lines while the tool is running; the final box and saved session contain the complete capped diff.

### Edit matching

`edit` looks for `old_string` in three tiers, stopping at the first tier with a match:

1. Exact match.
2. Unicode-normalized match: curly single/double quotes, Unicode dashes/minus, and special spaces (NBSP, thin/en/em/ideographic) match their ASCII equivalents, and CRLF/LF differences match either way.
3. Line-wise match ignoring trailing whitespace and CRLF. When `old_string` ends with a newline, the last matched line must include a newline.

Matching on a normalized view never changes untouched bytes: the replacement is applied to the original text, preserving the file's existing line endings (including mixed-ending files) and every line outside the replaced region. The exact tier is tried first, so exact matches skip normalization; inserted replacement lines still adopt the file's line ending style. If the winning tier has more than one match and `replaceAll` is not `true`, the call returns `EDIT_AMBIGUOUS_MATCH` with the match count and original line numbers instead of guessing. On success the result text stays `Edited <path>.` (or `Edited <path>, <n> occurrences` for `replaceAll`); fuzzy-match details are reported in the structured `details` field.

When no tier matches, the `EDIT_NOT_FOUND` diagnostic is returned. If `new_string` (trimmed, at least 20 characters) already appears in the normalized file, the diagnostic appends `new_string is already in the file, so this edit may already be applied.`

## Formatting after edits

When [`formatter`](./config.md#formatter) is configured, `write` and `edit` run the matching formatter after the file is committed (inside the workspace, with the workspace as cwd and `$FILE` replaced by the absolute path as one argument, no shell). This is off by default. The first matching formatter that exits 0 wins; failures are logged to stderr and never fail or roll back the tool call.

The tool's diff and reported file content reflect the post-format file on disk, and `write`'s byte count does too. The result notes when a formatter ran (`Formatted with <name>.`) or when every attempted formatter failed (`Formatter <name> failed; ...`). Formatting applies only to `write` and `edit`, not to files changed through `bash`. See [Config](./config.md#formatter) for the built-in formatter list, detection, and custom entries.

## Tool input repair

Before a tool runs, the runtime repairs the model's arguments against the tool's declared JSON Schema. Repair applies uniformly to direct calls, Code Mode inner calls, extension tools, and MCP tools, and never mutates the recorded model call (only the arguments delivered to the tool):

- stringified numbers and booleans are coerced (`"20"` -> `20`, `"true"` -> `true`);
- stringified JSON objects and arrays are parsed, recursively;
- optional `null` and `{}` placeholders are dropped only for properties with an explicit non-null, non-object type (nullable, union, composed, enum, constant, referenced, and untyped schemas keep them);
- undeclared keys are dropped only when the schema sets `additionalProperties: false`;
- local `$ref`s, type arrays, single-candidate `anyOf`/`oneOf`, tuples, arrays, and dictionaries are repaired recursively, up to depth 6.

Already-valid inputs are returned untouched (same object identity), and repair never throws. Extension tools still run their own coercion and validation after repair.

Tool-name aliases repair `bash`/`Bash` to `shell` only when no tool named `bash` exists and a tool named `shell` does. The call then runs as `shell`, and the result starts with a `<tool-repair>` note telling the model which tool actually ran (`There is no "bash" tool, so this ran as "shell". Call "shell" next time.`, or the Code Mode wording when the alias is resolved inside `execute`).

## Questions

`question` asks you to pick between labeled options or type an answer while a turn is running. Use it when the model needs a preference, a clarification, or a decision before continuing.

```jsonc title="tool call"
{
  "questions": [
    {
      "header": "Environment",
      "question": "Which environment should I target?",
      "options": [
        { "label": "Dev", "description": "Local development" },
        { "label": "Prod", "description": "Production" },
      ],
    },
  ],
}
```

- Every question needs a short `header` (about 30 characters) and a complete `question`. An empty `options` list asks for free text.
- Set `multiple: true` to allow more than one selection.
- A "Type your own answer" row is added automatically. Do not add an "Other" option.
- In the terminal, one option question answers as soon as you pick. Several questions get tabs and a review before submit. Number keys and arrows move the selection, `Enter` confirms, `Space` toggles a multi-select, `Tab` and `Shift+Tab` move between questions, and `Escape` dismisses.
- In the browser, the questions appear as one stacked form: radio-style options for a single answer, checkboxes for `multiple`, and a "Type your own answer" field for each question. **Submit answers** returns them; **Dismiss**, the close button, or `Escape` dismisses.
- Only the controlling browser tab can answer. If control moves, the pending form follows the new controller.
- Dismissing stops the turn. The model does not receive a fabricated answer.
- Without an interactive terminal or browser, the tool returns an error and the model continues without asking.

## `/tools` command

`/tools` lists every tool the runtime knows about: built-in, extension, and MCP. It also toggles individual tools off and on. [Commands](./commands.md#tools) lists the command forms. This section describes the behavior.

In the TUI, `/tools` with no arguments opens a searchable picker. Rows are ordered by origin: `Built-in` first (including the synthetic `execute` when Code Mode is enabled and `tool_search` when enabled), then each `Extension <id>`, then each `MCP <server>`. Tools within one origin sort by final model-visible name. Extension collision renames are already applied. Every row's description starts with its origin and includes the first line of the tool description. Non-direct tools also show a bracketed exposure tag such as `[deferred]`, `[codemode]`, `[model-only]`, or `[hidden]`.

Type to filter. Use Up/Down or Page Up/Page Down to scroll. Press **Space** to toggle the highlighted tool. The picker stays open so you can change several tools. Press Enter to close it, or Escape to cancel. The status line shows the disabled count and `applies from next turn`. Locked rows cannot be toggled. Pressing Space on one shows the lock reason in the status line.

Text forms work without the picker:

| Form                                      | Result                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `/tools list [query]`                     | Grouped listing, filtered case-insensitively on name and description. No matches → `no tools match "<query>"`. |
| `/tools off <name>`                       | `<name>: off (applies from next turn)`                                                                         |
| `/tools on <name>`                        | `<name>: on (applies from next turn)`                                                                          |
| `/tools toggle <name>` or `/tools <name>` | Flips the tool. Same confirmation.                                                                             |
| `/tools reset`                            | `tools reset: all tools enabled`, or `no tools are disabled`.                                                  |
| unknown name                              | `unknown tool: <name>`. Nothing changes.                                                                       |
| locked name                               | `tool <name> is locked: <reason>`. Nothing changes.                                                            |

The text listing and the Web UI group rows under `Built-in:`, `Extension <id>:`, and `MCP <server>:` headings. Inventory rows show `[on]`, `[off]`, or `[locked: <reason>]`.

A tool is locked when it is absent for a reason other than your toggle. Locked reasons use this precedence order:

1. `not in --tools allowlist`
2. Source unavailable: `MCP server disabled`, `MCP server failed: <first line of error>`, `MCP server <state>`, or `extension not loaded (<status>)`
3. `hidden exposure`
4. `inactive (setActiveTools)`
5. `bash-only mode`
6. `unavailable in this client`, for example an interactive-only tool without a client
7. `no available tools`, for the synthetic `execute` tool when every non-execute tool is unavailable or disabled

With `--no-tools`, `/tools list` and the Web UI show `tools are disabled (--no-tools)`, and the TUI picker does not open. While an MCP server is not ready its tools are not discovered. Its group shows one locked server-level row `mcp__<server>` instead of stale tool names. Locked rows cannot be toggled.

### Enforcement and model hint

A disabled tool is removed from the model-visible tool set on the next request. It is absent from the direct surface, from the Code Mode script catalog and script search, and from `tool_search` candidates. The runtime also keeps the live disabled set. A stale, scripted, or aliased call (`bash` or `Bash` → `shell`) returns an error tool result that starts with `TOOL_DISABLED_BY_USER: <name>`. The tool does not run. Subagent child runtimes and the goal reviewer inherit the disabled set and the model-facing hint.

When the disabled set is non-empty, every model request carries one system message:

```text
User-disabled tools (unavailable, do not call): <names>.
```

Names are sorted and deduplicated. The line is rebuilt from live state on every request, so compaction cannot lose it. It is never written to session history and never shown in the TUI or Web UI transcript.

When you re-enable a tool, the first model request after the change carries one system message:

```text
User-enabled tools (available again): <names>.
```

The enabled hint lasts for one request. It is cleared after that request, while the tool stays available for the rest of the session. If you disable the tool again before the next request, its name leaves the enabled hint. It is never written to session history or shown in the transcript.

Toggles are session-scoped by default. `/new` keeps them and process exit clears them. The user config is never written. Add `runtime.disabledTools` to the user config to opt into persistence. See [`runtime.disabledTools`](./config.md#runtimedisabledtools).

## Tool search

`tool_search` discovers tools that are not currently declared to the model and activates them for the next call. It is `model-only` and declared in every surface mode: Code Mode scripts cannot call it, while `wrapTool` middleware can wrap it like any other tool. Subagent child runtimes do not receive it. It is registered at startup even when no deferred or codemode tool exists, and its definition is constant regardless of the registered tool inventory, so connecting or disconnecting MCP servers does not change it. `runtime.toolSearch.enabled` (default `true`) registers it; `--tools tool_search` can name it in an allowlist and `--no-tools` removes it.

The input is `{ query, limit? }`. `query` must be a string that is non-empty after trimming and `limit` must be a positive integer, otherwise the tool fails with `TOOL_ARGUMENT_INVALID: query must not be empty` or `TOOL_ARGUMENT_INVALID: limit must be a positive integer`. `limit` defaults to 8.

The searchable pool is every registered tool that is not currently declared to the model and whose exposure is `deferred` or `codemode`. `direct` tools are never searchable (they are already visible or catalogued), `model-only` tools are never searchable, and `hidden` tools are never reachable; a tool an extension marked inactive with `setActiveTools` stays excluded until activated explicitly. In the catalog modes (`hybrid` and `execute`) a `deferred` or `codemode` tool is catalogued and searchable until it is loaded, then leaves the catalog and is declared directly. See [Exposure](./extensions.md#exposure) for the exposure table.

Matching uses Okapi BM25 over the tool name, description, parameter names and parameter descriptions, and namespace text, including the MCP server description. The ranker is the same one used by the script `search()` function (see [Code Mode](#code-mode)): an exact local or full tool name ranks that tool first (for example `thread_read` finds `mcp__app__thread_read`), tools matching more distinct query terms rank above tools matching fewer, and tokenization splits camelCase, stems plurals, and segments non-ASCII text. Ordering is deterministic for a given query and tool inventory.

A search with no matches returns `No matching tools found.` with details `{ loaded: [] }`. Otherwise the result is:

```text
Loaded 2 tool(s). They are available from your next call:
- mcp__app__thread_read: Read one thread.
- take_screenshot: Capture the screen.
```

The header is `Loaded N tool(s). They are available from your next call:` followed by `- <name>: <first line of description>` for each loaded tool. Structured details are `{ loaded: string[] }`. Activation is recorded as a `tool_loaded` event on the current session branch, not as a conversation message, and the loaded tools are declared on the next model call. The loaded set survives session resume, follows `/tree` branch navigation, and is inherited by forks that include the activation event; loading an already-loaded name is a no-op with no duplicate event.

A match whose parameter name is not a valid provider parameter name (letters, digits, `_`, `.`, `-` only) is skipped instead of loaded, so activating it cannot break the next request. The result adds `Warning: skipped <name>: parameter "<parameter>" is not a valid provider parameter name.` and the skipped tool does not consume the `limit`. When every match is skipped, the result still reports `Loaded 0 tool(s). They are available from your next call:` followed by the warning.

Activation changes the provider tool list, so the next request is a prompt-cache boundary: prompt-cache diagnostics report a `tools-changed` cache miss with detail `tool_search`.

## Extension tools

MCP and Pi-compatible extension tools join the same registry. Their names appear as `mcp__<server>__<tool>` for MCP. Tools from untrusted project extensions are not loaded. See [Extensions](./extensions.md) and [Safety](./safety.md).

In the `direct` surface, MCP servers with at least one `deferred` or `codemode` tool are listed at the tail of the request as a system message, so changes do not rewrite the leading system prompt. Each line has the form `- mcp__<server> (tool_search): <description>.`: the mechanism is `tool_search` for deferred tools and `codemode` for codemode tools, and a server with both lists `tool_search, codemode`. The description is the server's configured `description` or the first line of its MCP `initialize` instructions, falling back to `MCP server <server>`. All-direct, hidden-only, and direct-plus-hidden servers are omitted (hidden tools have no reach mechanism), and `hybrid` and `execute` omit the list because the catalog covers script-only tools.
