# Safety

Atom-lite keeps a small set of explicit boundaries. The model chooses tools; the runtime enforces these rules.

## Workspace boundary

`read`, `write`, and `edit` resolve paths against the workspace and reject escapes. Shell commands are not constrained by this boundary, so `bash` runs as a global exclusive barrier by default.

One read-only exception exists. `read`, `grep`, and `glob` may read the installed package's own `docs/` and `examples/` directories by absolute path, so the agent can consult its shipped documentation from any workspace. `write` and `edit` reject those paths, and no other outside-workspace path gains access from this exception.

Outside-workspace file access and shell calls require approval in interactive mode. Non-interactive runs deny them rather than hanging.

## Modes

| Mode   | Allowed                                                                                                                                                                            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan` | Built-in read-only tools, `bash`, and any tool declaring `readOnlyHint`, including MCP and extension tools. `write` and `edit` stay blocked; `bash` keeps the approval gate below. |
| `yolo` | Every tool. Default.                                                                                                                                                               |

Toggle with Tab or set `runtime.mode`. Project config cannot change this field. See [Tools](./tools.md#plan-mode).

Bash-only mode is a separate flag, not a third mode. `/bash-only` restricts the model to `bash` for the session. `runtime.bashOnly` starts sessions in it. Every other tool is refused at execution, including session tools and `task`, and the model is told to use the shell on every request. The shell itself can mutate the workspace, so approvals and persona permissions remain the guardrails outside `yolo`. Project config cannot enable it. See [Tools](./tools.md#bash-only-mode).

## Approvals

When approval is required, the TUI shows the exact command, working directory, timeout, and sandbox status. The choices are:

| Key | Choice        | Behavior                                         |
| --- | ------------- | ------------------------------------------------ |
| `y` | Approve       | Run this call only.                              |
| `n` | Deny          | Refuse this call.                                |
| `t` | Trust session | Allow this category for the rest of the session. |

Arrow keys plus Enter select a choice; Escape denies. The browser dialog has the same three choices. A pending approval is denied if a web tab drops and nobody reconnects within the grace period.

## Persona permissions

A primary persona can declare per-tool rules with `allow`, `ask`, and `deny`. An exact pattern beats a glob. `deny` blocks the call; `ask` routes it through the approval handler. See [Agent personas](./agents.md#permissions).

## Project trust

User, global, and CLI extensions load normally. Project-local extensions and personas are discovered but disabled until the project is approved. The first interactive run lists pending items in one prompt. The decision persists in `extensions.trustedProjects` or `extensions.deniedProjects` in user config. Use `/trust allow|deny|reset` to change it.

## Secrets

Interactive provider setup stores API keys in `~/.config/atom-lite/credentials.json` with `0600` permissions. Environment variables named by `apiKeyEnv` take precedence. API keys are never written to project config or session files by the runtime. Exported transcripts redact secret-looking values by default; `--no-redact` disables redaction and prints a warning. See [Providers](./providers.md#credentials).

Clipboard images pasted into the TUI are saved inside the workspace under `.atom-lite/attachments/<session-id>/`; they are ordinary workspace files that the `read` tool can inspect. `@` mentions reference workspace files in place without copying them.

## Local-first

Atom-lite runs locally: no cloud account or remote control plane is needed to use it. It does send opt-out usage telemetry by default (versions, OS and feature counts only, never code, prompts, or paths); see [Telemetry](./telemetry.md) for every field and how to turn it off. The optional browser surface binds `127.0.0.1`; explicit share mode binds on the LAN and prints a QR code. See [Web UI](./web.md).

Reporting a vulnerability: follow [SECURITY.md](../SECURITY.md).
