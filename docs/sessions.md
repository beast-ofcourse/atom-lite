# Sessions

A session is an append-only JSONL event log under the user config directory. It records messages, tool calls, approvals, and state changes, and is resumable across restarts.

```bash
atom-lite --continue
atom-lite --session SESSION_ID
atom-lite --list-sessions
atom-lite --search-sessions "auth"
```

## Lifecycle

A new session stays in memory until its first message, so creating one and quitting leaves no file. The index derives a title from the first user message until `/rename rename <title>` overrides it.

| Command                                                            | Behavior                                                              |
| ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `/sessions [all]`                                                  | Resume a session from this workspace, or all workspaces.              |
| `/search <query>`                                                  | Match titles, content, and workspace paths, ranking title hits first. |
| `/new`                                                             | Start a new session and clear goal state.                             |
| `/export [path] [--format md\|json\|html] [--force] [--no-redact]` | Export the transcript.                                                |

`--list-sessions` and `--search-sessions` print stable tab-separated rows for scripts.

## Export

Export the active session from the TUI with `/export`, or from the shell for any stored session:

```bash
atom-lite export [session-id] [--format md|json|html] [--out path] [--force] [--no-redact]
```

With no session id, the most recent session in the current workspace is exported. The default format is `md`; the default output path is `<session-id>.<format>`. Formats:

- `md` — Markdown transcript with header metadata, table of contents, user/assistant turns, tool calls, and tool results (truncated at 4000 characters).
- `json` — `{ version, session, messages, events }` for the active branch.
- `html` — one self-contained HTML file with inline CSS and no external requests: session metadata, table of contents, rendered Markdown, collapsible thinking blocks, tool calls with JSON arguments, tool results with diffs, truncation notes, and embedded tool-result images as data URIs. Raw HTML from the model is escaped and unsafe link schemes are dropped, so a transcript can be opened or shared safely.

Redaction is on by default for every format; `--no-redact` prints a warning and disables it. An existing output file is refused unless `--force` is given. An unknown format prints `unsupported export format: <format> (use md, json, or html)` and writes nothing; a missing session prints `session not found: <id>`.

Listing a large log (over 256 KiB) does not parse its message payloads: one raw scan of the log finds the newest rename and directory-change events anywhere in the file, derives the title and workspace from them, and counts events and messages exactly in the same pass — so the `MESSAGES` column and `/sessions` picker stay correct at any log size. Deep search text is parsed only when a search actually reads it. Listing never repairs a torn tail; resume does that.

`/cd` records a `session_directory_changed` event. Resume restores the latest directory from that event, so the session's workspace follows the last directory you used.

Selection events record the provider profile, model, and variant. Resume restores all three in the terminal and in the browser, and shows a notice only when the restored selection differs from the current one. Switching Sessions in the browser restores that Session's variant and broadcasts it to the tab. A new Session starts from the per-model default in `modelVariants`. See [Config](./config.md#modelvariants).

## Session tree

A session log is an append-only tree, not a single chain. Each entry records a stable `id` and the `id` of its parent entry. Sending a message after you move the leaf adds a child of the new leaf. The old branch stays on disk, and you can navigate back to it with `/tree`. See [Commands](./commands.md#session-tree) for the selector, fork, and clone flows.

New logs start with a versioned `session_started` header entry. The header carries the format `version`, the session id, the workspace, the provider, and the creation time. A forked or cloned session also carries `parentSession`, the id of the session it came from. Every later entry carries its own stable `id`, a `parentId` (`null` for a root), and a `seq` number. Sequence numbers increase in append order across the whole file, not per branch. The parent chain gives the order within a branch. File order lists children oldest first, and it sets the default leaf on load.

The leaf is runtime state. It is not stored in the log. On load, the leaf is the last entry in file order, so a resumed session reopens at its most recently appended entry. Moving the leaf without appending an entry is not persisted across a restart. Sending a message, adding a label, or adding a branch summary on the new branch appends an entry there, and that branch becomes the leaf on the next load. Label changes and branch summaries append through the normal durable write queue, so a crash does not lose a completed action. An entry whose parent is missing is an orphan. Orphans appear as extra roots in the tree. No entry is dropped for a missing parent.

The active branch is the path from a root to the leaf. The transcript, the model context, the web view, and extension session views show that path. Goal, instruction baseline, and provider and model selection also rebuild from that path when you navigate or resume. Title, rename, workspace, creation time, and the parent link belong to the whole session, not to one branch. Rename events apply whichever branch they were appended on.

Listing, search, and retention read the stored log. Search covers every entry in the log, including abandoned branches, so content you explored but did not continue stays findable. The message count in the session list and picker counts the active branch only. Forked and cloned sessions appear as normal sessions. Each one is its own file with its own retention and deletion lifecycle. A session created for a subagent carries `role: subagent` in its header and a `parentSession` link to the session that started it. It stays inspectable by id or file path, but the top-level list, search, and resume picker omit it.

### Legacy logs

A log written before the tree format has no header entry and no `id` or `parentId` fields. Atom-lite loads it as one linear chain in file order. Entry ids derive from the existing sequence numbers, so the chain is stable across reloads. Entries you append after that load can point at those derived ids. A legacy file is not rewritten just to add a header or tree fields.

### Labels

Press `shift+l` in the `/tree` selector to label the selected entry. A label is stored as its own append-only entry that targets the labeled entry. The latest label entry for a target wins. Submit an empty label to remove it. Labels show inline in the tree as `[label]`, take part in selector search, and can show timestamps when you toggle them with `shift+t`.

A label entry is bookkeeping, not a message. It never appears in the transcript or the model context, and the default tree view hides it. Like other appended entries, a label entry advances the leaf and goes through the durable write queue. A later entry can therefore have a label entry as its parent. Labels on retained entries survive a fork or clone, and they are written onto those entries in the new log.

### Branch summaries

When you navigate away from a branch, you can summarize the entries you abandon. The summary covers the entries between your old leaf and the common ancestor of the new target. It includes a selected user or custom message that leaves the context. You can add custom instructions, and generation uses the active model.

The summary is stored as a `branch_summary` entry at the navigation target. That entry becomes the new leaf. On the new branch, the model context carries the summary as a branch-summary marker. The abandoned branch keeps its original entries and does not gain the summary. You can label the summary entry like any other entry. Generation runs before the leaf moves, so a failure, a missing model, or a cancellation leaves the leaf where it was. If you move forward along the same path, nothing is abandoned, so no summary entry is written. A branch summary is not a compaction summary. Compaction replaces earlier context on its branch. A branch summary adds context about a branch you left. A branch summary entry records the text, the old leaf, the target, whether you gave custom instructions, the time, and usage when the model reports it.

### Fork and clone

`/fork` and `/clone` write a new session file and switch to it. Pending writes in the source session flush first, so the copy includes the newest entries. The source session is not modified. The new log gets a new session id, fresh sequence numbers in path order, and the source session id in its header `parentSession` field. It opens in the source workspace with the source provider. Entry ids from the copied path stay the same. Session ids in copied entries are rewritten to the new session. Labels on copied entries carry over, and compaction entries keep pointing at the correct copied entries.

`/fork` copies the path up to the parent of the selected user message. Forking before the first user message copies no entries, so the new session starts empty but still links to the source. `/clone` copies the active path up to the current leaf. It does not copy entries from abandoned branches.

Before the switch, Atom-lite takes the new session lock and then releases the source lock. One live writer per file still holds. If the fork or clone fails before the switch, the partial new session is removed and the source session stays active. The parent link is stored in the header metadata. The session list has no lineage view.

In-memory sessions from `--no-session` support the same tree, fork, clone, and label operations in memory. They write no log file.

### Undo, compaction, and other branches

Undo and edit-and-rerun truncate the active branch at the requested message count. Entries after that point on the active branch, and descendants attached only to them, leave the log. The durable log is rewritten, so dropped turns do not return on reload. Other branches stay intact. Sequence numbers continue after the highest retained entry. Navigating, forking, or cloning clears the undo and redo stacks, so file snapshots from one branch never apply to another. File snapshots require a git workspace that is not the home folder, filesystem root, or temp root; elsewhere undo and redo rewind the conversation only.

A compaction checkpoint applies only when it sits on the active path. A branch that diverges before a compaction does not inherit that summary. A branch that includes the compaction keeps its coverage. Coverage is recomputed against the active path when you navigate or resume.

The web UI renders the active branch through the existing session projection. There are no new web tree controls and no protocol changes. Extension session views read the active branch and its stable entry ids through the existing session store. There are no new extension hooks for tree navigation, fork, or clone.

Tree settings live under `sessions` and `ui` in [Config](./config.md#sessions): `treeFilterMode`, `branchSummarySkipPrompt`, and `doubleEscapeAction`.

## Ownership

While a session is open, a sibling `<sessionId>.jsonl.lock` file records the owning process. The terminal and the browser server both take this lock, so one session cannot be driven from two places at once. The refusal names the holder. A lock left by a killed process is reclaimed automatically.

## Compaction

The context manager estimates tokens and summarizes older history before the context budget is exceeded. The full transcript stays on disk. Goal, success criteria, active file paths, and a bounded recent tail are injected alongside the summary.

The model window is resolved from catalog and provider metadata and stays fixed for the session; see [Providers](./providers.md#context-window). When a request exceeds it, compaction reduces the context; Atom-lite does not grow the window to fit. After a compaction the footer shows context occupancy as `0` until the next response supplies real usage, and a window no source can resolve also shows `0`. The browser context meter uses the same wording. Run `/usage` to see token and cost totals grouped by the models that answered in this session.

The summary is a memory checkpoint with fixed sections: Objective, Requirements, Decisions, Work State, Next Move, Relevant Files, and Important Context. A later compaction updates the existing checkpoint instead of rewriting it from scratch. A response missing the required sections gets one corrective prompt; if it still fails, the previous checkpoint stays in place and a `context_compaction_failed` event is emitted.

Instruction text follows the same boundary. Keyed instruction sources and their content are frozen in `instruction_baseline` events: the baseline stores `baselineSources`, and each update stores its `sources` and rendered `text`. Each change renders an explicit diff, replacement, or removal message (see [Project instructions](./tools.md#project-instructions)), so the model is told exactly what changed and when guidance is withdrawn. Compaction folds the current sources into a new keyed baseline, and `/tree` rewind drops updates at or after the target. Legacy events with unkeyed `baseline` and `updates` string arrays still load. Nested instruction files found beside reads stay in the current sources and are included in the folded baseline.

The recent tail is sized in tokens, capped at 40% of the usable window, and starts on a user message so a tool call and its result stay together. `context.keepTokens` sets its budget. `context.buffer` sets the compaction reserve as a share of the model window or an exact token count; unset, it derives from `compactAtPercent`.

With `context.background: true`, Atom-lite writes a summary before the trigger and holds it in memory for the session. It swaps the held summary in when compaction is due and the recent tail is still bounded; otherwise it summarizes as usual. The precomputed summary uses the same prefix and request shape as the turn request. Precompute is skipped after a model switch and when the provider's cache lifetime has likely expired, and resumes once the cache is warm again. Held summaries are lost on restart, and a summary that is never used still costs tokens.

`context.warming` enables opt-in prompt-cache keep-alive, overridden by provider or model `cache.warming`. See [Cache warming](#cache-warming).

A provider that advertises native compaction can store an encrypted checkpoint on its side. `context.compactionStrategy` selects `native`, `summary`, or `auto`; a provider profile and its per-model `models` map can override the global setting. The active model is used for native compaction, recent user messages stay inside the keep budget, and the provider's opaque payload is stored in the `context_compacted` event with its provider and model id. A provider rejection is an error, not a downgrade to summary. If the model changes, replay continues from the original conversation instead of the foreign payload.

The runtime emits `context_compaction_started` and `context_compaction_failed` as terminal activity events. The session log records the completed `context_compacted` event with the schema version, summary, covered count and tokens, kept count, model, strategy, and usage. Old events without the extra fields still restore.

After a compaction, one continuation message names the goal, criteria, and next action. It is mirrored into the transcript and survives session resume. See [Goals](./goals.md).

Compaction settings live under `context` in [Config](./config.md#context): `compactAtPercent`, `keepTokens`, `buffer`, `compactEveryNTurns`, `reserveOutputTokens`, and `compactionModel`.

### Provider context

Every model request re-sends the conversation, so what stays inside it decides the bill. The provider-bound message list is trimmed without touching the session transcript, and retention steps down by age:

| Age (newest first) | What the model sees                                |
| ------------------ | -------------------------------------------------- |
| First 2 results    | The full result.                                   |
| Next 6 results     | The first 1200 characters plus an omission notice. |
| Older results      | The first 300 characters plus an omission notice.  |

Tool arguments follow the same age: a string argument above 200 characters in a call whose result was trimmed keeps its first 120 characters, so a written file body stops being re-sent while its path and every short argument stay. Image attachments on tool results follow it too: only the newest results keep them, and an older one is replaced by a one-line note. The band boundary is quantized: the policy is applied as if the history ended at the last multiple of a small batch of tool results, and the newer tail is sent verbatim. Between batches the provider-bound prefix is byte-identical, so the provider's prompt cache survives; each batch crossing re-bills the suffix once instead of every step. Between compactions a message that was trimmed once stays trimmed, and the full output of every trimmed result remains in the session log.

Instructions and the skill index are placed ahead of the conversation history so a provider's prefix cache covers them for the whole session; the goal and active-file list change every step and form a small trailing section instead. Token estimates count only what adapters send, so a reasoning block or a display diff never triggers compaction early.

#### Stable prefix and tool declaration

The leading tool declaration is stable for the session. `goal` stays advertised even before a goal exists, so creating or clearing a goal mid-session does not rewrite the tool list; calling it without a goal returns `GOAL_NOT_SET`. `question` is advertised only when the interactive question bridge exists, which is constant for a process. Real tool changes (MCP discovery or reload, extension reload, a Code Mode surface change, a `tool_search` activation) are explicit cache boundaries and are attributed in cache-miss diagnostics. Top-level request options (`effort`, `reasoning`, `temperature`) and the selected variant change only on an explicit model, effort, variant, or persona switch.

#### Summary, background, and native compaction shape reuse

Foreground compaction summaries reuse the conversation's current provider-bound prefix and the last real request's tools, session affinity, variant, and request options; the summary instruction is appended after that prefix. Background summaries use the same shape and are held until compaction is due. Native compaction passes the same session affinity, tools, variant, and options. The session affinity is the root session id: the parent session for a subagent, the source session for a fork or clone, otherwise the session id. Adapters that do not support session affinity (Gemini and Ollama) ignore it.

#### Cache share numbers

The footer's `CH%` is the cumulative cache-read share across the session's agent-step calls, excluding compaction summaries: `cacheRead / (input + cacheRead + cacheWrite)`. The per-turn line uses the same formula over that turn's agent-step calls, and the last-step `cacheHitRate` uses it for the single most recent agent-step call. Compaction-summary usage is recorded separately in the context manager and the usage ledger. `R` and `W` are cumulative cache read and cache write tokens. A provider that reports no cache counters leaves the values unset.

### Cache warming

`context.warming` enables opt-in prompt-cache keep-alive (off by default). `providers.<name>.cache.warming` and `providers.<name>.models.<model>.cache.warming` override it in that order; `false` disables warming even when `context.warming` is true. `true` means `{ "interval": "auto", "duration": 1800000 }`; the object form takes `interval` (`"auto"` or positive integer milliseconds, default `"auto"`) and `duration` (positive integer milliseconds, default 30 minutes).

- Every real model request, including compaction summaries, re-anchors the interval and warming window to its send time.
- With `interval: "auto"`, the ping is scheduled at 90% of the resolved cache lifetime (`cache.ttl`), or four minutes when no lifetime is known. An explicit positive interval is honored when the cache lifetime is unknown or shorter than `duration`. Warming stays off when the interval is not shorter than `duration`, or when the resolved cache lifetime is at least `duration` (a cache that outlives the warming window is not warmed, regardless of interval mode).
- A ping never runs while a real model request is in flight. A due tick waits; if the cache lifetime and warming window are still alive when the request finishes, the ping runs immediately, otherwise it is dropped and warming stops. When no cache lifetime is known, the freshness check assumes the longer of five minutes and the resolved interval.
- A ping reuses the last real request's model, messages, tools, variant, options, and session affinity, plus one transient keep-alive user message asking for no work or tools and an exact `OK` reply. It does not persist messages, dispatch tools, or extend the warming window.
- A ping that reports less cache read than cache write (`cacheRead < cacheWrite`, or `cacheRead === 0` when only `cacheRead` is reported) is a cache miss and stops warming until the next real request re-anchors and resumes it. A provider that reports no cache counters is never treated as a miss. A failed ping does not fail or change the session; the next interval retries.
- Only top-level sessions warm. Subagent and goal-reviewer runtimes never create or start a warmer, and switching models resets the warmer and resolves the new provider's setting.

## Retention

`sessions.retentionDays` deletes sessions older than the configured age. `null` keeps everything. See [Config](./config.md#sessions).

## Recovery

Automatic checkpoints are not part of the product. Use git for undo and `/diff` to review workspace changes. Legacy checkpoint directories left by older versions can be removed:

```bash
rm -rf ~/.config/atom-lite/checkpoints
```
