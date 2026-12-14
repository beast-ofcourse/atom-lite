# Commands

Type `/help` in the prompt to list every command grouped by category. `ctrl+p` opens the fuzzy command palette.

```text
/goal set Ship the login fix
/sessions all
/compact focus on the auth refactor
```

## General

| Command                         | Behavior                           |
| ------------------------------- | ---------------------------------- |
| `/help` (alias `/?`)            | Show the grouped command list.     |
| `/doctor`                       | Run diagnostics.                   |
| `/keybindings`                  | Open the keybindings config file.  |
| `/shortcuts`                    | Show the keyboard shortcuts table. |
| `/exit` (aliases `/quit`, `/q`) | Exit the TUI.                      |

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
| `/agents`            | List primary agent personas.        |
| `/agent [name]`      | Open a picker, or switch to `name`. |
| `/goal [subcommand]` | Read or control the session goal.   |

Bare `/goal` prints the statement, criteria, status, and open-todo count.

| Subcommand            | Example                                      |
| --------------------- | -------------------------------------------- |
| `set`                 | `/goal set Ship the login fix`               |
| `criteria`            | `/goal criteria tests pass; docs updated`    |
| `constraints`         | `/goal constraints no new dependencies`      |
| `pause` / `resume`    | `/goal pause`                                |
| `clear`               | `/goal clear`                                |
| `complete [--force] [evidence]` | `/goal complete tests pass and docs updated` |
| `status`              | `/goal status`                               |

Criteria may span multiple lines. `/goal set` starts a turn with the statement when no turn is running. Statement and criteria are user-owned; the model can only read them and request completion with evidence — an independent review approves model-requested completion. Your own `/goal complete` skips the review, and `--force` also skips the criteria gate. See [Goals](./goals.md).

## Session

| Command                                                      | Behavior                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| `/rename [rename <title>]` (alias `/session`)                | Show session info or set the title.                              |
| `/sessions [all]`                                            | Resume a session from this workspace, or from all workspaces.    |
| `/cd <directory>` (alias `/chdir`)                           | Change the working directory for tools and status.               |
| `/search <query>`                                            | Print matching sessions with snippets.                           |
| `/new` (alias `/clear`)                                      | Start a new session.                                             |
| `/compact [focus]`                                           | Compact older context now.                                       |
| `/diff [--stat] [path]`                                      | Show workspace changes against git `HEAD`.                       |
| `/undo`                                                      | Revert the last turn's file changes and conversation pointer.    |
| `/redo`                                                      | Restore what `/undo` removed.                                    |
| `/btw <question>`                                            | Ask a side question from session context (no tools, no history). |
| `/export [path] [--format md\|json] [--force] [--no-redact]` | Export the transcript.                                           |
| `/usage`                                                     | Show token and cost totals per model used in the session.        |
| `/steer <message>`                                           | Inject a message into the active turn.                           |

`/steer` queues the message if a turn is running; otherwise it starts a new turn. Press `alt+x` to pull the newest undelivered queued message back into the input for editing; in the web UI, each queued message row also has a revert icon that pulls back that message.

`/cd` expands `~` and `~/...`, then requires an existing directory. It is rejected while a turn is active. The new directory becomes the workspace for tools and the status line, and a `session_directory_changed` event restores it on resume.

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

| Command                            | Behavior                                    |
| ---------------------------------- | ------------------------------------------- |
| `/theme [auto\|dark\|light\|ansi]` | Open a live-preview picker, or set a theme. |

## Safety

| Command     | Behavior                                 |
| ----------- | ---------------------------------------- |
| `/approval` | Show the approval mode (legacy surface). |

## Arguments

Commands parse the text after the name as one argument string. Quotes are not required for multi-word values:

```text
/goal set Ship the login fix
```

Unknown names consume the input and print usage; they never fall through to the agent as a prompt. Skills are also invokable by bare name, so `review this diff` runs the `review` skill when one exists.

## Prompt templates

Markdown files in `<agent-dir>/prompts/*.md`, `.atom-lite/prompts/*.md`, and
`.pi/prompts/*.md` become slash commands named after the file. Project templates load only after the
project is trusted. The command expands `$@` and `$ARGUMENTS` to the argument
text and runs the result as a prompt.

```md title="~/.pi/agent/prompts/review.md"
---
description: Review staged changes
---

Review the staged changes. Focus on $@.
```

`/review security` runs "Review the staged changes. Focus on security." The
[subagent example](../examples/extensions/subagent/README.md) ships templates
for its single, parallel, and chain workflows.

See [CLI](./cli.md) for keybindings and [Config](./config.md) for config fields.
