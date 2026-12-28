# CLI

Run `atom-lite` in a project to open the full-screen terminal interface.

```text
atom-lite [task] [--provider NAME] [--model MODEL] [--continue] [--session ID]
          [--list-sessions] [--search-sessions QUERY] [--no-tools] [--json]
          [--mode json] [-p] [--no-session] [--thinking LEVEL]
          [--tools NAMES] [--append-system-prompt FILE]
          [--theme NAME] [--no-color] [-e SOURCE] [--serve [PORT]] [--no-browser] [--version] [--help]
atom-lite install <source> [flags]
atom-lite remove|uninstall <id|source>
atom-lite extension <install|link|new|remove|uninstall|list|update|enable|disable|doctor|test> [source|id] [flags]
```

## Flags

| Flag                              | Behavior                                                                                                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                            | One-shot task; the agent runs it and exits.                                                                                                                                                                                       |
| `--provider NAME`                 | Select a provider profile.                                                                                                                                                                                                        |
| `--model MODEL`                   | Override the model for this run.                                                                                                                                                                                                  |
| `--continue`                      | Resume the most recent session in this workspace.                                                                                                                                                                                 |
| `--session ID`                    | Resume a specific session.                                                                                                                                                                                                        |
| `--list-sessions`                 | Print the session index and exit.                                                                                                                                                                                                 |
| `--search-sessions QUERY`         | Print matching sessions with snippets and exit.                                                                                                                                                                                   |
| `--no-tools`                      | Disable all tools; model-only chat.                                                                                                                                                                                               |
| `--json`                          | Non-interactive JSON output as one object.                                                                                                                                                                                        |
| `--mode json`                     | Non-interactive NDJSON event stream, then a `result` record.                                                                                                                                                                      |
| `-p`                              | Print mode marker; forces non-interactive behavior.                                                                                                                                                                               |
| `--no-session`                    | Use an ephemeral session and write no session log.                                                                                                                                                                                |
| `--thinking LEVEL`                | Select a variant: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.                                                                                                                                                             |
| `--tools NAMES`                   | Comma-separated allowlist of model-visible tool names; `tool_search` is a valid name, `--no-tools` removes every tool, and the synthetic `execute` tool is included only when `execute` is named (or no `--tools` filter is set). |
| `--append-system-prompt FILE`     | Append a file to the base system prompt. Repeatable.                                                                                                                                                                              |
| `--time-budget SECONDS`           | Wall-clock budget; the agent is reminded of the time left each turn.                                                                                                                                                              |
| `--theme NAME`                    | A built-in theme name or `auto` for this run. See [Themes](./config.md#themes).                                                                                                                                                   |
| `--no-color`                      | Force the no-colour theme.                                                                                                                                                                                                        |
| `-e SOURCE`, `--extension SOURCE` | Load an extension path or npm/git source for one run. Repeatable.                                                                                                                                                                 |
| `--serve [PORT]`                  | Serve the browser UI on localhost.                                                                                                                                                                                                |
| `--share`                         | With `--serve`, bind the UI on the LAN and print a QR code.                                                                                                                                                                       |
| `--no-qr`                         | With `--share`, print the URL without a QR code.                                                                                                                                                                                  |
| `--no-browser`                    | With `--serve`, print the URL without opening a browser.                                                                                                                                                                          |
| `--version`                       | Print the version.                                                                                                                                                                                                                |
| `--help`                          | Print usage.                                                                                                                                                                                                                      |

> **Note:** The implicit `default` variant is available through `/variants`,
> not through `--thinking`. An unsupported level exits with an error.

## Extensions

`atom-lite extension` manages installed extensions. It dispatches before
provider, session, and TUI setup, so these commands need no provider config.
`atom-lite install <source>` is the short form of `atom-lite extension install`,
and `atom-lite remove` / `atom-lite uninstall` are short forms of
`atom-lite extension remove`.

| Command                       | Behavior                                                               |
| ----------------------------- | ---------------------------------------------------------------------- |
| `install <source>`            | Install a local, npm, or git source.                                   |
| `link <path>`                 | Link a local source into the install directory.                        |
| `new <name> --lang ts\|lua`   | Scaffold an entrypoint, manifest, and fixture.                         |
| `list [--json]`               | List declarations with id, source, scope, state, and pin.              |
| `update <id\|source>\|--all`  | Update npm/git installs.                                               |
| `enable <id>`, `disable <id>` | Toggle a declaration; the change takes effect on reload.               |
| `doctor [--json]`             | Print extension diagnostics.                                           |
| `remove <id\|source>`         | Remove a declaration and its installed files. `uninstall` is an alias. |
| `test <path\|id>`             | Run an extension fixture.                                              |

| Flag              | Behavior                                                                     |
| ----------------- | ---------------------------------------------------------------------------- |
| `-l`, `--local`   | Project scope instead of user scope.                                         |
| `--name ID`       | Override the derived id.                                                     |
| `--approve`       | Approve an untrusted project without a prompt.                               |
| `--yes`           | Accept the interactive project trust prompt.                                 |
| `--dry-run`       | Print id, source, target, entrypoints, manifest, and scopes without writing. |
| `--allow-scripts` | Allow npm install scripts and git dependency install scripts.                |
| `--all`           | Update every npm/git install.                                                |
| `--lang ts\|lua`  | Scaffold language for `new`; defaults to `ts`.                               |
| `--json`          | Machine-readable `list` and `doctor` output.                                 |
| `--help`          | Print extension usage.                                                       |

Source forms, pins, trust rules, the one-run cache, and install directories are
described in [Extensions](./extensions.md#install).

`atom-lite extension test <path|id>` runs a fixture with a fake provider, fake
TUI, and fake session. It reads no provider config and makes no network calls.
The fixture's `test` export asserts on `runTurn`, `tools`, `transcript`,
`events`, and the API's registered state.

The command prints `PASS` with the assertion count on success. A failed
assertion, a thrown fixture, or an extension error the fixture does not claim
with `ctx.diagnostic()` prints `FAIL`/`ERROR` and sets exit code 1. See
[Extensions](./extensions.md#testing-an-extension) for the fixture shape.

## Terminal interface

The prompt accepts plain tasks and slash commands. `/help` lists every command grouped by category; `ctrl+p` opens the fuzzy command palette. A random one-line tip appears beside the startup banner; set `ui.startupTips: false` in [Config](./config.md#ui) to hide it.

Type `@` in the prompt to fuzzy-complete workspace files and directories. When `fd` or `fdfind` is on `PATH` it is used; otherwise Atom-lite falls back to a bounded workspace walk, skipping `.git`, `node_modules`, `dist`, `build`, and `coverage`. Selecting a file attaches it to the next prompt (up to 10 files, 20 MB each) and the model receives an `[Attached local files]` section with workspace-relative paths. `/attach <path>` attaches a file without completion. The transcript hides the attachment section. `keybindings.pasteImage` (default `ctrl+v`) pastes a clipboard image or copied files; clipboard images are saved as PNG under `<workspace>/.atom-lite/attachments/<session-id>/` and inserted as an attachment path. On Linux, the native clipboard helper is tried first, then `wl-paste` (Wayland) or `xclip` (X11).

| Key                                                      | Action                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Tab`                                                    | Toggle `plan` / `yolo` mode.                                                                                                                                                                                                                           |
| `Shift+Left` / `Shift+Right` / `Shift+Up` / `Shift+Down` | Select text in the prompt (anchor + move). Typing or pasting replaces the selection; `Backspace`/`Delete` remove it; plain arrows collapse it; `ctrl+c` copies the selection. Selection is disabled while autocomplete is open.                        |
| `Shift+Tab`                                              | Rewrite the current draft prompt in place via a hidden prompt-engineer model (`promptRewrite` config). Shows a `rewriting prompt…` indicator while running; failures appear as a top-right transient notification and leave the draft unchanged.       |
| `Escape`                                                 | Exit shell mode. While a turn runs, press it twice quickly to cancel the turn; a single press only shows a hint.                                                                                                                                       |
| `Escape` twice (fast, empty editor)                      | Open the session tree, the fork picker, or nothing, per `ui.doubleEscapeAction` in [Config](./config.md#ui). Does nothing with text in the editor, a modal open, shell mode active, or a turn running. See [Session tree](./commands.md#session-tree). |
| `alt+x`                                                  | Pull the newest queued message back into the prompt for editing. Recalled text goes above any current draft.                                                                                                                                           |
| `alt+d`                                                  | Delete the current line of the prompt.                                                                                                                                                                                                                 |
| `alt+d` twice (fast)                                     | Delete the entire prompt.                                                                                                                                                                                                                              |
| `alt+b`                                                  | Move a running foreground shell command (TUI shell mode, main agent `bash`, or a foreground subagent's `bash`) to the background job system. Does nothing when no foreground shell is running. Override with `keybindings.backgroundShell`.            |
| `ctrl+p`                                                 | Command palette.                                                                                                                                                                                                                                       |
| `ctrl+o`                                                 | Toggle tool output expansion.                                                                                                                                                                                                                          |
| `ctrl+b`                                                 | Jump to the transcript bottom.                                                                                                                                                                                                                         |
| `Home` / `End`                                           | Jump to the transcript start / end while the prompt is empty; with text in the prompt they move the cursor as usual.                                                                                                                                   |
| `ctrl+n`                                                 | New session.                                                                                                                                                                                                                                           |
| `ctrl+f`                                                 | Search sessions.                                                                                                                                                                                                                                       |
| `ctrl+t`                                                 | Toggle thinking display.                                                                                                                                                                                                                               |
| `ctrl+j`                                                 | Toggle the goal panel.                                                                                                                                                                                                                                 |
| `ctrl+g`                                                 | Focus or hide the subagent panel.                                                                                                                                                                                                                      |
| unset                                                    | `cycleVariant` cycles model variants when configured.                                                                                                                                                                                                  |

Mouse wheel scrolling and click-to-focus work in interactive terminals. Set `ui.mouse` to `false` to disable them. All shortcuts are overridable in [Config](./config.md#keybindings). `/shortcuts` prints this table in the TUI, with your configured bindings applied.

While a question prompt is open, number keys and arrows select an option, `Space` toggles a multi-select, `Enter` confirms or submits, `Tab` and `Shift+Tab` move between questions, and `Escape` dismisses. Non-interactive runs cannot answer questions; the model receives an error and continues without asking.

### Turn-completion alerts

The interactive TUI can notify you when a turn finishes while you are away.
Alerts are off by default and configured under `ui.attention` in the user config
(see [Config](./config.md#turn-completion-alerts)):

| Key                          | Default | Behavior                                                                                |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------- |
| `ui.attention.notifications` | `false` | Send a desktop notification with OSC 777, or OSC 9 on Apple Terminal and iTerm2.        |
| `ui.attention.sound`         | `false` | Play a short two-tone chime through a native player, falling back to the terminal bell. |
| `ui.attention.volume`        | `0.5`   | Chime volume, clamped to `0` to `1`.                                                    |

Alerts fire only after a turn finishes while the terminal is unfocused or
minimized. The terminal must report focus; unsupported terminals stay in the
`unknown` focus state and receive no alerts. A turn cancelled with Escape does
not alert. One-shot, `--json`, server, and web runs never send terminal alerts;
browser behavior is unchanged. Project config cannot change `ui.attention`.

Notifications carry only the session title and a short completion or failure
body, with ANSI escapes, control characters, and line breaks stripped and
lengths capped. Manual verification: enable the settings, run a turn, blur or
minimize the terminal, and confirm the notification and/or chime; then refocus
before a turn finishes and confirm both stay silent. In tmux, set
`focus-events on` and `allow-passthrough on` in your tmux config.

## Modes

- `plan` allows built-in read-only tools, `bash`, and any tool that declares `readOnlyHint`, including MCP and extension tools. `bash` still goes through the approval prompt outside yolo mode. A call to a blocked mutating tool (`write`, `edit`) returns an error that names the tool and tells the agent to press Tab to switch to `yolo`.
- `yolo` allows every tool. `bash` calls run together under a shared barrier by default; set `runtime.bashConcurrency` to `serial` to make each `bash` call a global exclusive barrier.

Bash-only mode is an orthogonal flag, not a third mode. Toggle it with `/bash-only [on|off|toggle|status]` or start sessions in it with `runtime.bashOnly`. While it is on, only `bash` is offered and every other tool call is refused, in every Code Mode surface. See [Bash-only mode](./tools.md#bash-only-mode).

The status line shows the active mode, the `bash-only` indicator when bash-only mode is on, the persona, and a `subagents:<n>` count while subagents run. The footer shows the workspace path and the context meter with cumulative token and cost totals. For a model with variants it also shows the active variant next to the model name; for a non-reasoning model it shows none. A model with no catalog entry shows `0` for the window rather than a number. When a goal exists, the goal panel opens beside the transcript.

The subagent panel opens beside the transcript while subagents are running and hides automatically when none are running. It lists running workers first and recently finished ones below, capped at eight rows, with status, persona, model, and elapsed time. Press `ctrl+g` to toggle the panel, or `/subagents` to show and focus it. While focused, Up/Down (or `j`/`k`) moves the selection, `s` or `x` stops the selected running worker, `a` stops all running workers, and Escape returns focus to the prompt. Typing any other key also returns focus to the prompt. Stopping the main turn leaves subagents running; use `a` or `/subagents` to stop them.

Press Enter on a panel row to open that worker's full-screen transcript view. You can also open it by clicking a `task` tool box in the parent transcript. The view streams the child's prompt, assistant text, thinking, tool calls, tool output, diffs, and final result live. Press Up/Down (or `j`/`k`) to scroll one line. Press Page Up/Page Down to scroll a page. Press Home/End to jump to the start or end. Press `f` to toggle following new output. Press `ctrl+o` to expand or collapse tool output. Press Left/Right (or `[`/`]`) to switch between workers. Press `s` or `x` to stop the selected worker. Press `a` to stop all running workers. Press Escape or `ctrl+c` to return to the parent.

Set `keybindings.cycleVariant` in [Config](./config.md#keybindings) to cycle through the variants the current model accepts. `cycleThinking` remains a legacy alias. Use `/variants` to pick one directly; `/effort` and `/thinking` remain aliases. See [Commands](./commands.md#model).

## Shell mode

Type `!` as the first character to enter shell mode: `!git status` runs the command immediately, and bare `!` only switches modes. Every following line runs as a shell command until `Escape`. Shell-mode commands use the configured `shell.shellPath` and prepend `shell.shellCommandPrefix`, exactly like the `bash` tool (see [Config](./config.md#shell)). The prompt border turns red while shell mode is active and while the draft starts with `!`. Shell output appears in a tool box like agent `bash` calls, collapsed until expanded with `ctrl+o` or click; it never enters the agent's context. Press `alt+b` (or the configured `keybindings.backgroundShell`) while a command is running to move it to the background job system; its completion notice stays in the TUI and does not enter agent context.

## Non-interactive use

```bash
atom-lite --json "find unused exports" > result.json
```

Without a TTY, approval requests are denied rather than hanging. See [Safety](./safety.md).

### Child process events

`--mode json` writes one JSON object per line. Each completed message emits
`{"type":"message_end","message":...}`, each usage event emits
`{"type":"usage",...}`, each executed call emits `{"type":"tool_call",...}` and
`{"type":"tool_result",...}`, and the turn ends with
`{"type":"result","result":...,"sessionId":...}`. Errors go to stderr as
`{"error":"..."}`. Combine it with `--no-session` for isolated child turns that
write no session log, and with `--tools` and `--append-system-prompt` to bound
what the child can see and do. The shipped [subagent extension](./extensions.md#shipped-examples)
uses these flags to run agents in separate processes.

## Next

- [Commands](./commands.md) — slash command reference.
- [Web UI](./web.md) — browser surface and share mode.
- [Troubleshooting](./troubleshooting.md) — common failures.
