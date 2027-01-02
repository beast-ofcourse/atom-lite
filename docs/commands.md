# Commands

Type `/help` in the prompt to list every command grouped by category. `ctrl+p` opens the fuzzy command palette.

```text
/goal set Ship the login fix
/sessions all
/compact focus on the auth refactor
```

## General

| Command                         | Behavior                                                         |
| ------------------------------- | ---------------------------------------------------------------- |
| `/help`                         | Show the grouped command list.                                   |
| `/init [focus]`                 | Guided `AGENTS.md` setup.                                        |
| `/review [target]`              | Review changes (`commit`, `branch`, `PR`, or uncommitted).       |
| `/attach <path>`                | Attach a workspace file to the next prompt.                      |
| `/doctor`                       | Run diagnostics.                                                 |
| `/update [--check]`             | Update Atom-lite to the latest release (`--check` only reports). |
| `/keybindings`                  | Open the keybindings config file.                                |
| `/shortcuts`                    | Show the keyboard shortcuts table.                               |
| `/exit` (aliases `/quit`, `/q`) | Exit the TUI.                                                    |

`/init` creates or improves `AGENTS.md` in the workspace. The agent inspects the repository's manifests, build/test/lint/CI configuration, and existing instruction files, preserves verified useful guidance, and removes stale claims. An optional argument (`/init security`) focuses the result without dropping the basics.

`/review` reviews code changes with a read-only rubric covering bugs, structure, performance, and behavior changes. With no argument it reviews uncommitted changes (`git diff`, `git diff --cached`, `git status --short`, including untracked files); a commit hash uses `git show`; a branch name uses `git diff <branch>...HEAD`; a PR URL or number uses `gh pr view` and `gh pr diff`. Extra text after the target (for example `/review focus on error handling`) is appended as extra focus.

Both are built-in commands, not prompt files. They run through the same turn runner as any prompt (streaming, tools, session persistence, undo, approvals); when a turn is already active, the prompt is steered/queued into it instead of starting an overlapping turn. They are invocable only with a leading slash (`/init`, `/review`), and they are registered before extension commands, skills, and prompt templates so they win name collisions: a skill or template named `init` or `review` is shadowed, and a shadowed prompt template logs a warning at startup.

## Model

| Command               | Behavior                                     |
| --------------------- | -------------------------------------------- |
| `/model [model]`      | Fuzzy picker, or switch directly to `model`. |
| `/provider [profile]` | Add or select a provider profile.            |
| `/variants [id]`      | Select a variant, or open a picker.          |
| `/thinking [id]`      | Alias for `/variants`.                       |
| `/effort [id]`        | Alias for `/variants`.                       |

`/model <provider>/<model>` selects a model from a specific provider. Selections persist to user config. See [Providers](./providers.md).

`/variants` accepts the ids the selected model publishes: the implicit `default`, an effort id (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `none` or `thinking` for toggle models, and `high` or `max` for budget models. The picker and completion list only those ids; an unsupported id is clamped to a supported one. A model with no variants reports that none are available instead of showing an empty control. The chosen variant applies from the next turn and persists as that model's default in `modelVariants`. See [Config](./config.md#modelvariants).

## Agent

| Command              | Behavior                            |
| -------------------- | ----------------------------------- |
| `/agent [name]`      | Open a picker, or switch to `name`. |
| `/goal [subcommand]` | Read or control the session goal.   |

Bare `/goal` prints the statement, criteria, status, and constraints.

| Subcommand                      | Example                                      |
| ------------------------------- | -------------------------------------------- |
| `set`                           | `/goal set Ship the login fix`               |
| `criteria`                      | `/goal criteria tests pass; docs updated`    |
| `constraints`                   | `/goal constraints no new dependencies`      |
| `pause` / `resume`              | `/goal pause`                                |
| `clear`                         | `/goal clear`                                |
| `complete [--force] [evidence]` | `/goal complete tests pass and docs updated` |
| `status`                        | `/goal status`                               |

Criteria may span multiple lines. `/goal set` starts a turn with the statement when no turn is running. Statement and criteria are user-owned; the model can only read them and request completion with evidence — an independent review approves model-requested completion. Your own `/goal complete` skips the review, and `--force` also skips the criteria gate. See [Goals](./goals.md).

## Session

| Command                                                            | Behavior                                                                                                  |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `/rename [rename <title>]`                                         | Show session info or set the title.                                                                       |
| `/sessions [all]`                                                  | Resume a session from this workspace, or from all workspaces.                                             |
| `/tree [entry-id] [--summarize\|--no-summary]`                     | Browse the session tree, or navigate directly to an entry.                                                |
| `/fork`                                                            | Fork the session before a chosen user message.                                                            |
| `/clone`                                                           | Clone the current branch into a new session.                                                              |
| `/cd <directory>` (alias `/chdir`)                                 | Change the working directory for tools and status.                                                        |
| `/search <query>`                                                  | Print matching sessions with snippets.                                                                    |
| `/new` (alias `/clear`)                                            | Start a new session.                                                                                      |
| `/compact [focus]`                                                 | Compact older context now.                                                                                |
| `/diff [--stat] [path]`                                            | Show workspace changes against git `HEAD`.                                                                |
| `/undo`                                                            | Revert the last turn's file changes (git workspaces) and conversation pointer, on the active branch only. |
| `/redo`                                                            | Restore what `/undo` removed.                                                                             |
| `/btw <question>`                                                  | Ask a side question from session context (no tools, no history).                                          |
| `/export [path] [--format md\|json\|html] [--force] [--no-redact]` | Export the transcript.                                                                                    |
| `/usage`                                                           | Show session token and cost totals, cache hit rate, per-model rows, and provider quota when available.    |
| `/steer <message>`                                                 | Inject a message into the active turn.                                                                    |

`/undo` also removes the last turn's rows from the TUI transcript and puts its prompt back in the input. `/redo` re-inserts those rows and clears the input if it still holds that prompt. Outside a git workspace, and in broad folders such as the home directory, `/undo` and `/redo` rewind the conversation only; file changes are not restored. Clicking any of your messages in the transcript opens the same choices for that point instead: undo to before it, with or without reverting files, or fork a new session from there. For messages restored from a previous run, only the fork is available.

`/btw` is available in the terminal and in the web UI; its answer stays out of the transcript and session history.

`/steer` queues the message if a turn is running; otherwise it starts a new turn. Press `alt+x` to pull the newest undelivered queued message back into the input for editing; in the web UI, each queued message row also has a revert icon that pulls back that message.

`/cd` expands `~` and `~/...`, then requires an existing directory. It is rejected while a turn is active. The new directory becomes the workspace for tools and the status line, and a `session_directory_changed` event restores it on resume.

## Session tree

`/tree` opens a selector for the whole session log as a tree. Branches keep their abandoned entries on disk, so you can return to any point. See [Sessions](./sessions.md#session-tree) for the log format and branch model.

```text
/tree
/tree <entry-id> --no-summary
/fork
/clone
```

With no argument, `/tree` opens the selector at the current leaf. The selector marks the active path, the current leaf, and any `[label]` on an entry. An empty session reports `No entries in session`.

With an entry id, `/tree <entry-id>` navigates directly, without the selector. The first token that does not start with `--` is the entry id. `--summarize` summarizes the abandoned branch, and `--no-summary` skips the summary. If you give both flags, `--no-summary` wins. The flags apply only with an entry id. An unknown id reports `unknown session entry: <id>` and does not move the leaf.

Select an entry to navigate:

- A user or custom message moves the leaf to just before that message and puts its text in the editor. The editor text is set only when the editor is empty, so a draft you are typing is never overwritten. Selecting the current leaf when it is a user message follows the same rule, so you can edit and resend your latest prompt.
- Any other entry moves the leaf to that entry.
- Selecting the point that is already the current leaf does nothing and reports `Already at this point`.
- A successful navigation reports `Navigated to selected point`, rerenders the transcript from the new active branch, and rebuilds the goal and provider and model selection from that branch. It also clears the undo and redo stacks.

Before the leaf moves, navigation stops a running turn and restores queued messages to the editor. While a compaction is running, navigation is refused with a message that tells you to wait for the compaction or tree navigation to finish.

Unless `sessions.branchSummarySkipPrompt` is `true`, navigation asks what to do with the abandoned branch: `No summary`, `Summarize`, or `Summarize with custom prompt`. Escape in that prompt returns to the selector at the same selection. `Summarize with custom prompt` opens a text prompt for extra instructions; cancelling it returns to the choice prompt. The summary is generated with the active model before the leaf moves. If generation is cancelled with Escape, the selector reopens at the same selection. If generation fails, or no model is available, the error is shown and the leaf does not move. Set `sessions.branchSummarySkipPrompt` to `true` to skip the prompt and navigate with no summary. See [Config](./config.md#sessions).

### Tree selector controls

The selector shows this help row: `↑↓ move · ←/→ page · ctrl/alt+←/→ branch · ctrl+x copy · shift+l label · shift+t label time · filters ctrl+d/t/u/l/a · ctrl+o/ctrl+shift+o cycle · type to search · enter select · esc close`.

| Key                                                  | Action                                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `↑` / `↓`                                            | Move the selection.                                                                                                                              |
| `←` / `→`, `PageUp` / `PageDown`                     | Page through the visible rows.                                                                                                                   |
| `ctrl+←` / `alt+←`                                   | Fold the selected branch, or move to the start of the branch segment above.                                                                      |
| `ctrl+→` / `alt+→`                                   | Unfold the selected branch, or move to the start of the branch segment below.                                                                    |
| `ctrl+x`                                             | Copy the selected entry's text. Reports `Copied selected message to clipboard`, `Selected entry has no text to copy`, or `Copy failed: <error>`. |
| `shift+l`                                            | Edit the selected entry's label. `Enter` saves, `Escape` cancels, and an empty value removes the label.                                          |
| `shift+t`                                            | Toggle label timestamps.                                                                                                                         |
| `ctrl+d` / `ctrl+t` / `ctrl+u` / `ctrl+l` / `ctrl+a` | Set the default, no-tools, user-only, labeled-only, or all filter. Pressing the active filter key again returns to the default view.             |
| `ctrl+o` / `ctrl+shift+o`                            | Cycle to the next or previous filter mode. Changing the filter saves it to `sessions.treeFilterMode`.                                            |
| Type                                                 | Search by message text or label. Every word must match. `Backspace` edits the search.                                                            |
| `Enter`                                              | Select the entry and navigate.                                                                                                                   |
| `Escape`                                             | Clear an active search first; press again to close the selector. `ctrl+c` also closes it.                                                        |

Filter modes:

- `default` hides bookkeeping and settings entries (labels, custom entries, provider, model, and variant selection, goal updates, session info and renames, and context edits) and usage records. It also hides assistant messages with no text that contain only tool calls, unless that message is the current leaf. The current leaf is always shown in this view. Error and aborted assistant replies stay visible.
- `no-tools` is the default view without tool results.
- `user-only` shows user messages only.
- `labeled-only` shows entries that carry a label.
- `all` shows every entry, including usage records and tool-only assistant entries.

Filters apply before folding. When a filter or search hides the selected entry, the selection moves to the nearest visible ancestor.

### Fork and clone

`/fork` lists every user message in the session tree, including messages on abandoned branches, oldest first, with the newest preselected. Select a message to create a new session that contains the history before that message. The new session opens in the same workspace, the selected message text goes into the editor, and the status reads `Forked to new session`. Forking before the first user message creates an empty session and still puts that message in the editor. With no user messages, `/fork` reports `No messages to fork from`. The source session is unchanged. See [Sessions](./sessions.md#fork-and-clone).

`/clone` copies the current active branch, up to the current leaf, into a new session in the same workspace. It clears the editor and reports `Cloned to new session`. With no leaf to copy, it reports `Nothing to clone yet`. The source session is unchanged.

### Double-Escape

Press `Escape` twice in quick succession, within 500 ms, on an empty editor to open the session tree. Set `ui.doubleEscapeAction` to `fork` to open the fork picker instead, or to `none` to disable the gesture. The gesture does nothing when the editor has text, a modal is open, shell mode is active, or a turn is running. While a turn runs, the same double press cancels it (a single press only shows a hint); a single `Escape` exits shell mode. See [Config](./config.md#ui) and [CLI](./cli.md#terminal-interface).

## Tools

| Command                                  | Behavior                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `/tools`                                 | Open the tool picker (or print the inventory when no picker is available).      |
| `/tools list [query]`                    | Print every tool grouped by origin, optionally filtered by name or description. |
| `/tools off <name>`                      | Disable one tool.                                                               |
| `/tools on <name>`                       | Enable one tool.                                                                |
| `/tools toggle <name>` / `/tools <name>` | Flip one tool.                                                                  |
| `/tools reset`                           | Re-enable every user-disabled tool.                                             |
| `/lsp [on\|off\|toggle\|status]`         | Enable or disable LSP and save the choice to your user config.                  |
| `/subagents`                             | Pick a subagent and inspect its transcript.                                     |

`/tools` with no arguments opens a searchable picker. The picker lists every tool the runtime knows about: built-in, extension, and MCP. Rows are ordered by origin and each row names its origin. Type to filter. Up/Down and Page Up/Page Down scroll. **Space** toggles the highlighted tool and keeps the picker open. Enter closes the picker and Escape cancels.

Toggleable rows show `[on]` or `[off]`. Locked rows show `[locked]` and the reason. A tool is locked when another gate already hides it, for example a disabled or failed MCP server, the `--tools` allowlist, an inactive or unloaded extension, `hidden` exposure, bash-only mode, or a client capability. Space on a locked row changes nothing and shows the reason in the status line. The status line shows the disabled count and `applies from next turn`.

Disabling a tool takes effect from the next turn. The tool leaves the model-visible tool set, including Code Mode scripts and `tool_search`. A stale or scripted call returns `TOOL_DISABLED_BY_USER`. The model also receives one model-facing line naming the disabled tools, which is never shown in the transcript.

Toggles are session-only by default. `/new` keeps them, process exit clears them, and the user config is never written. Add `runtime.disabledTools` to your user config to opt into persistence. The list seeds the session and toggles write back to it. `/tools reset` writes `[]` and keeps the key. See [Config](./config.md#runtimedisabledtools) and [Tools](./tools.md#tools-command).

Text forms: `/tools off <name>` prints `<name>: off (applies from next turn)`. `/tools on <name>` prints `<name>: on (applies from next turn)`. `/tools toggle <name>` and `/tools <name>` flip the tool with the same confirmation. Unknown names print `unknown tool: <name>`. Locked names print `tool <name> is locked: <reason>`. Both change nothing. Missing names print `usage: /tools [list [query] | off <name> | on <name> | toggle <name> | reset]`.

`/lsp` with no arguments flips LSP on or off. `/lsp on`, `/lsp off`, `/lsp toggle`, and `/lsp status` are explicit forms. A change saves `lsp.enabled` in your user config and applies from the next turn: when LSP is off, `lsp_diagnostics`, `lsp_definition`, `lsp_references`, and `lsp_symbols` leave the model-visible tool set and running language servers are shut down; when it is on, those tools return and servers start lazily on the first matching file. The command refuses while a turn is running (`cannot change LSP while a turn is running`). Toggling prints `LSP: on — applies next turn` or `LSP: off — applies next turn`; an already-selected state prints `LSP: on (unchanged)` or `LSP: off (unchanged)`; `status` prints `LSP: on` or `LSP: off`; unknown arguments print `usage: /lsp [on|off|toggle|status]` and change nothing. `/LSP` is accepted as well.

`/subagents` opens a searchable picker in the interactive TUI. It lists running and finished subagents, with running workers first and recently finished ones below, capped at eight rows. Type to filter, use Up/Down (or `j`/`k`) to select a worker, Enter to open its full-screen live transcript, and Escape to return to the prompt. In the full-screen view, use Up/Down, Page Up/Page Down, or Home/End to scroll. Press `f` to toggle following. Press `ctrl+o` to expand tool output. Press Left/Right to switch workers. Press `s` or `x` to stop the selected running worker, or `a` to stop all running workers; stopping a worker does not start a new parent turn. Press Escape to close the transcript; when it was opened from the picker, this returns to the picker with the same worker selected. Outside the interactive TUI, `/subagents` prints `subagents picker is only available in the interactive TUI`.

## Extensions and skills

| Command                         | Behavior                                                |
| ------------------------------- | ------------------------------------------------------- |
| `/skills`                       | List discovered skills.                                 |
| `/skill <name> [prompt]`        | Load a skill and optionally give it a prompt.           |
| `/<template> [arguments]`       | Run a prompt template from `prompts/`.                  |
| `/extensions [doctor [--json]]` | List extension load status, or show diagnostics.        |
| `/reload`                       | Reload extensions, skills, and personas from disk.      |
| `/trust allow\|deny\|reset`     | Manage project trust for local extensions and personas. |
| `/mcp [reconnect [server]]`     | Open the MCP picker, or reconnect one or all servers.   |

`/mcp` with no arguments opens the MCP picker. Use Up/Down to select a server and Space to enable or disable it. The status line shows a `⠋ connecting…` or `⠋ disconnecting…` spinner until the change finishes, then shows the new state. The toggle is saved to your user config. Enter closes the picker and Escape cancels. `/mcp reconnect <server>` reconnects one server; `/mcp reconnect` reconnects all of them.

The skill index in the system prompt refreshes on every context build: editing, adding, or removing a `SKILL.md` changes the next build's index, with no reload needed. `/reload` still rescans extensions and personas from disk.

## Appearance

| Command                  | Behavior                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `/theme [auto\|<theme>]` | Open a live-preview picker, or set a built-in theme by name. The picker lists every built-in theme with its mode. |

See [Themes](./config.md#themes) for the built-in names.

## Safety

| Command                                | Behavior                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/approval`                            | Show the approval mode (legacy surface).                                                                                                                      |
| `/bash-only [on\|off\|toggle\|status]` | Restrict the model to the `bash` tool only for this session. Bare `/bash-only` toggles. See [Bash-only mode](./tools.md#bash-only-mode).                      |
| `/telemetry`                           | Inspect, preview, or change usage telemetry. Accepts `status`, `on`, `off`, `preview`, `reset-id`, or `delete-data confirm`. See [Telemetry](./telemetry.md). |

`/bash-only` reports `bash-only: on` or `bash-only: off`. A toggle prints `bash-only: on — applies next turn` (or `bash-only: off — applies next turn`) and updates the status line's `bash-only` indicator. An already-selected state prints `bash-only: on (unchanged)` or `bash-only: off (unchanged)`. The command refuses to change state while a turn is running (`cannot change bash-only while a turn is running`). `status` still works mid-turn. Unknown arguments print `usage: /bash-only [on|off|toggle|status]` and change nothing. The mode is session-only: toggling never writes config, and `/new` or a resumed session starts from `runtime.bashOnly`.

## Arguments

Commands parse the text after the name as one argument string. Quotes are not required for multi-word values:

```text
/goal set Ship the login fix
```

Unknown names consume the input and print usage; they never fall through to the agent as a prompt. Skills are also invokable by bare name, so `deploy this diff` runs the `deploy` skill when one exists.

Built-in commands register first and win name collisions: `/init` and `/review` are slash-only, so a bare `init` or `review` does not run the built-in, and a skill or prompt template with the same name is shadowed by the built-in.

## Prompt templates

Markdown files in `<agent-dir>/prompts/*.md`, `.atom-lite/prompts/*.md`, and
`.pi/prompts/*.md` become slash commands named after the file. Project templates load only after the
project is trusted. The command expands `$@` and `$ARGUMENTS` to the argument
text and runs the result as a prompt.

```md title="~/.pi/agent/prompts/audit.md"
---
description: Review staged changes
---

Review the staged changes. Focus on $@.
```

`/audit security` runs "Review the staged changes. Focus on security." A template whose name matches a built-in command (such as `init` or `review`) is ignored and logs a warning when the command registry refreshes, because built-ins are registered first and win name collisions. The
[subagent example](../examples/extensions/subagent/README.md) ships templates
for its single, parallel, and chain workflows.

See [CLI](./cli.md) for keybindings and [Config](./config.md) for config fields.
