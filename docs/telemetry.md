# Telemetry

Atom-lite sends a small, fixed set of usage events to a project-run endpoint so maintainers can decide what to support, fix, or drop. Telemetry is **on by default** and every part of it is opt-out. It never carries code, prompts, model output, file paths, workspace names, shell commands, model or provider names, API keys, hostnames, usernames, or IP addresses into the dataset.

This page lists every field that can leave your machine. `/telemetry preview` prints the exact payload shape on your machine, and `/telemetry status` shows the effective state and which setting decided it.

## What is sent

Each event is one JSON object with an envelope and a fixed property set:

| Envelope field  | Value                                                 |
| --------------- | ----------------------------------------------------- |
| `name`          | One of the eight event names below.                   |
| `ts`            | ISO timestamp of the event.                           |
| `installId`     | Random UUID created locally on first run; resettable. |
| `sessionId`     | Random UUID per process, never persisted.             |
| `app.version`   | Atom-lite version, semver.                            |
| `app.platform`  | `linux`, `darwin`, `win32`, or `other`.               |
| `app.arch`      | `x64`, `arm64`, or `other`.                           |
| `app.nodeMajor` | Node.js major version as an integer.                  |
| `app.surface`   | `cli`, `headless`, or `web`.                          |

Events and their properties (all properties are optional unless noted):

| Event           | When                                 | Properties                                                                                                  |
| --------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `install`       | Once, when the install id is created | —                                                                                                           |
| `heartbeat`     | At most once per install per UTC day | —                                                                                                           |
| `session_start` | Process start                        | `resumed` (boolean)                                                                                         |
| `session_end`   | Graceful exit                        | `durationBucket`, `endReason` (`exit`, `abort`, `error`)                                                    |
| `turn_end`      | Each completed agent turn            | `outcome` (`completed`, `aborted`, `error`), `durationBucket`, `errorClass` on error, `toolCallCountBucket` |
| `tool_run`      | Each tool execution                  | `tool`, `outcome` (`ok`, `error`), `durationBucket`, `via` (`direct`, `codemode`, `subagent`)               |
| `command_run`   | Each slash/bare/palette command      | `command`, `via` (`tui`, `web`, `palette`)                                                                  |
| `error`         | Classified failure                   | `errorClass`, `source` (`turn`, `tool`, `provider`, `config`, `startup`)                                    |

Buckets, never raw numbers:

- Duration: `<100ms`, `100ms-1s`, `1-5s`, `5-30s`, `30s-2m`, `2m-10m`, `>10m`.
- Session duration: `<1m`, `1-5m`, `5-30m`, `30m-2h`, `>2h`.
- Counts: `0`, `1`, `2-5`, `6-20`, `21-100`, `>100`.
- Error classes: `provider_auth`, `provider_rate_limit`, `provider_unavailable`, `network`, `tool_failed`, `config_invalid`, `other`. Classification uses only structured signals (HTTP status, error code, failure stage), never error message text.

Tool and command names are allowlisted and everything else collapses to the literal `other`. The built-in tools are `read`, `write`, `edit`, `bash`, `webfetch`, `websearch`, `grep`, `glob`, `task`, `goal`, `question`, `tool_search`, `lsp_diagnostics`, `lsp_definition`, `lsp_references`, `lsp_symbols`. The built-in commands are `help`, `init`, `review`, `model`, `provider`, `variants`, `effort`, `thinking`, `codemode`, `agents`, `agent`, `goal`, `rename`, `sessions`, `tree`, `fork`, `clone`, `cd`, `search`, `compact`, `usage`, `diff`, `undo`, `redo`, `btw`, `steer`, `new`, `approval`, `bash-only`, `doctor`, `update`, `mcp`, `tools`, `lsp`, `subagents`, `telemetry`, `export`, `theme`, `skills`, `skill`, `extensions`, `reload`, `trust`, `keybindings`, `shortcuts`, `exit`. Extension tools, MCP tools, prompt templates, skills, and extension commands are user-defined names and are always reported as `other`.

Error events are capped: one per error class and source per turn, and at most 20 per session.

## What is never sent

Prompt text, model output, file contents, file paths, workspace or repository names, the working directory, shell commands, model names, provider names or base URLs, API keys, environment values, hostname, username, or IP address. There is no free-text field anywhere in the schema: the client can only build allowlisted enums, booleans, and buckets, and the server rejects anything else.

## Controls

Precedence, highest first:

| Setting                            | Effect                                           |
| ---------------------------------- | ------------------------------------------------ |
| `DO_NOT_TRACK=1`                   | Disables telemetry. Any other value is ignored.  |
| `ATOM_LITE_TELEMETRY=0` or `1`     | Disables or enables. Any other value is ignored. |
| Automated run                      | Disables unless `ATOM_LITE_TELEMETRY=1` is set.  |
| `telemetry.enabled` in user config | Your stored choice.                              |
| Built-in default                   | On.                                              |

Automated runs are detected from `CI`, `CONTINUOUS_INTEGRATION`, `NODE_ENV=test`, `NODE_TEST_CONTEXT`, or `ATOM_LITE_EVAL=1`, so tests, evals, and CI stay silent and deterministic.

Commands:

| Command                             | Behavior                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------- |
| `/telemetry` or `/telemetry status` | Effective state, deciding source, endpoint host, install id present/absent.                     |
| `/telemetry preview`                | Print the exact payload shape; creates no files and sends nothing.                              |
| `/telemetry off` / `on`             | Persist the choice in user config; applies from the next start.                                 |
| `/telemetry reset-id`               | Rotate the install id and drop queued events.                                                   |
| `/telemetry delete-data confirm`    | Erase this install's server data, then rotate the local id. Without `confirm` it only explains. |

Only user config controls telemetry. A project's `.atom-lite/config.json` cannot enable it or redirect the endpoint, so opening a repository can never start tracking or send your install id elsewhere.

## Identity and local files

The install id is a random UUID stored in `telemetry-state.json` in the user config directory (`~/.config/atom-lite` on Linux, `Library/Application Support/atom-lite` on macOS, `%APPDATA%\atom-lite` on Windows) with owner-only permissions where the platform supports them. The pending-event queue is `telemetry-events.jsonl` in the user cache directory, capped at 500 events and 7 days. The install id is pseudonymous, not anonymous: it links your events over time until you reset it. Treat it as a delete credential too: `delete-data` uses it to prove control of the data, so do not share it.

The server never stores the raw id. It stores an HMAC-SHA256 hash keyed by a server secret.

## Retention and deletion

- Raw events: 90 days.
- Daily active rows: 400 days.
- Install rows: pruned after 24 months idle.
- Erasure: `/telemetry delete-data confirm` removes your rows immediately.

## Self-hosting

Set `telemetry.endpoint` in user config, or `ATOM_LITE_TELEMETRY_ENDPOINT` in the environment (the environment wins), to point at your own server implementing `POST /v1/events`, `POST /v1/delete`, and `GET /v1/stats`. HTTPS is required; plain HTTP is accepted only for `localhost`, `127.0.0.1`, and `[::1]`. An explicit endpoint that fails validation disables sending with a warning instead of silently falling back to the project endpoint.

## Limits and interpretation

The endpoint is unauthenticated by design (clients cannot prove identity), so the dataset is an untrusted sample: counts are estimates with unknown bias from opt-outs, automated-run exclusions, and queue caps. The service runs on a small free-tier deployment that is deliberately lossy under load: when budgets are exhausted the server refuses events and clients drop them by age and cap. Nothing here ever affects your install: telemetry failures are invisible, never block startup, never change an exit code, and never delay exit beyond a two-second budget.

The aggregate statistics endpoint is maintainer-only and not part of this package's public surface.
