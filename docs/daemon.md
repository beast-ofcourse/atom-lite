# Daemon service

Atom-lite runs a per-user background HTTP service (`atom-lite serve --service`) that hosts sessions, workspaces, tools, MCP servers, LSP clients, and optional persistent terminals. Interactive TUI runs, browser tabs, and headless scripts connect to this daemon over HTTP JSON and Server-Sent Events (SSE) as equal clients.

```bash
atom-lite service start
atom-lite service status
atom-lite service pair
```

## Architecture

- **Per-user background process**: started on demand by `atom-lite` or explicitly via `atom-lite service start`, listening on `127.0.0.1:7317` by default.
- **Discovery via registration file**: the running daemon writes an owner-only (`0600`) JSON file at `<state>/service.json` containing its `id`, `version`, `protocol` (`1`), `url`, `pid`, `password`, and `startedAt`. Clients validate the registration by probing `GET /api/info` and checking that `pid`, `version`, and `protocol` match. The daemon checks `<state>/service.json` every 5 seconds and exits cleanly if another instance replaces it.
- **HTTP JSON + SSE transport**: mutations and queries use JSON endpoints under `/api/*`; live session, turn, approval, question, subagent, tool, and terminal updates stream over `GET /api/event` (SSE with 15-second `: heartbeat` comments and a 4096-frame per-subscriber queue that disconnects stalled subscribers without slowing healthy ones).
- **Multi-session and multi-workspace hosting**: the daemon holds up to 32 open sessions concurrently across workspaces. Each open session owns its `.jsonl.lock` while active, and idle sessions (no running turn, pending prompts, live terminals, or SSE subscribers) are swept every 60 seconds and released after 30 minutes (or evicted least-recently-used at capacity). Per-workspace config, trust state, personas, skills, and prompt templates are cached per root, and each workspace root is registered with the daemon's multi-root LSP manager. User-level MCP servers, the usage ledger, and telemetry are shared daemon-wide.
- **Equal clients**: TUI windows, browser tabs, and CLI/SDK clients share live sessions without a single-controller lock. Any connected client can send prompts, steer a running turn, answer approvals or questions, and switch models or modes.

### Server modes

| Mode                       | Command                                                            | Lifecycle and behavior                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Managed background service | `atom-lite service start` (spawns `atom-lite serve --service`)     | Runs detached in the background; writes `<state>/service.json`; enables persistent terminals (`pty-daemon`) and turn-journal auto-resume; logs to `<state>/logs/service.log`.                                                        |
| Foreground server          | `atom-lite serve [port]` (legacy alias `atom-lite --serve [port]`) | Runs in the foreground until Ctrl-C; scans up to 20 fallback ports if the requested port is busy; prints a tokenized URL (and optional LAN QR code with `--share`); uses in-process terminals and disables turn-journal auto-resume. |
| Standalone stdio server    | `atom-lite serve --stdio`                                          | Ephemeral private server bound to one client's stdin pipe; requires `ATOM_LITE_PASSWORD`, prints `{"url":"..."}` on stdout, uses in-process terminals, disables turn-journal auto-resume, and exits on stdin EOF or signal.          |

## `atom-lite service` reference

`atom-lite daemon` is an alias for `atom-lite service`.

```text
atom-lite service <subcommand> [options]
atom-lite daemon  <subcommand> [options]
```

| Subcommand                                     | Behavior                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `start`                                        | Start or ensure a compatible background service matching the current CLI version and print its URL. If an older or different version is running, replaces it with terminal handoff when ready.                                                               |
| `stop`                                         | Stop the running background service (`POST /api/server/shutdown`, then `SIGTERM`, then `SIGKILL`), terminate persistent terminals, and remove `<state>/service.json` if owned.                                                                               |
| `restart`                                      | Prepare a PTY ownership handoff ticket (`POST /api/server/pty/handoff`), stop the service, start a fresh instance that reclaims running terminals, and print its URL.                                                                                        |
| `status [--json]`                              | Probe the registered service without starting it. Prints the URL or `stopped`; with `--json`, prints full `ServerInfo` JSON or `{"status":"stopped"}`.                                                                                                       |
| `health`                                       | Fetch and print full `ServerInfo` JSON from `GET /api/info`. Exits with status 1 (`atom-lite: stopped`) if no service is running.                                                                                                                            |
| `sessions [--json]`                            | List sessions from `GET /api/sessions` as human-readable rows (`id`, `title`, `workspace`, `[running]`) or JSON. Exits with status 1 if stopped.                                                                                                             |
| `logs [--lines N]`                             | Print the last `N` lines of service logs (default `50`; short flag `-n N`, `--lines=N`, `-n=N`). Automatically prepends tail lines from `service.log.1` when the current log has fewer than `N` lines.                                                       |
| `get [key] [name]`                             | Read `<config>/service.json`. With no key, prints sanitized JSON (`password` omitted, `remote` redacted to `{}`). Supported keys: `disabled`, `hostname`, `port`, `password` (generates and saves one if unset), `cors`, `env [name]`, `remote`.             |
| `set <key> <value>` / `set env <name> <value>` | Validate the value, stop the running service so changes take effect on next start, and write `<config>/service.json`. Setting `disabled true` also clears persistent terminals.                                                                              |
| `unset <key>` / `unset env <name>`             | Remove a key from `<config>/service.json` and stop the service (except `unset disabled`, which clears the flag without stopping).                                                                                                                            |
| `pair [--remote] [--url URL] [--yes]`          | Ensure the service is running, mint a single-use 5-minute pairing link (`<base>/auth/connect/<code>`), and print it. Prints a terminal QR code for non-loopback URLs, or an SSH port-forwarding hint when loopback-only. Refused while `disabled` is `true`. |

Examples:

```bash
# Inspect health and live sessions
atom-lite service health
atom-lite service sessions --json

# Change listen port and restart
atom-lite service set port 7318
atom-lite service start

# Pass proxy settings to the background service
atom-lite service set env HTTPS_PROXY http://proxy.example:8080
atom-lite service set env NODE_USE_ENV_PROXY 1
atom-lite service start

# Pair a browser locally, behind a reverse proxy, or over the remote tunnel
atom-lite service pair
atom-lite service pair --url https://atom.example.com
atom-lite service pair --remote --yes

# Inspect recent logs
atom-lite service logs --lines 100
```

## `atom-lite serve` reference

```text
atom-lite serve [port] [options]
```

A positional `port` and `--port` cannot both be given. `--service`, `--stdio`, and `--share` are mutually exclusive.

| Option                    | Behavior                                                                                                                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[port]`, `--port <port>` | Port to listen on (`1`–`65535` with `--service`; `0`–`65535` in foreground or `--stdio`, where `0` selects an ephemeral port). Defaults to `7317` in foreground/service mode and `0` in `--stdio`. |
| `--hostname <host>`       | Bind address. Defaults to `127.0.0.1` (or `0.0.0.0` with `--share`).                                                                                                                               |
| `--cors <origin>`         | Allow an HTTP(S) CORS origin without a path or trailing slash. Repeatable and comma-separated.                                                                                                     |
| `--service`               | Run as the managed background service daemon, reading `<config>/service.json` and publishing `<state>/service.json`. Exits `0` if an incumbent service already owns the configured URL.            |
| `--stdio`                 | Run as an ephemeral standalone server for one client. Requires `ATOM_LITE_PASSWORD`, prints `{"url":"..."}` on stdout, and exits on stdin EOF or signal.                                           |
| `--no-browser`            | In foreground mode, print the URL without opening the default browser.                                                                                                                             |
| `--share`                 | Foreground mode only. Bind `0.0.0.0`, detect the machine's LAN IPv4 address, and print a shared URL with a terminal QR code.                                                                       |
| `--no-qr`                 | With `--share`, print the shared URL without drawing a QR code.                                                                                                                                    |
| `--workspace <path>`      | Default workspace directory (`process.cwd()` in foreground/`--stdio`, home directory in `--service`).                                                                                              |
| `--theme <name>`          | Initial Web UI theme (`light`, `dark`, or a named theme).                                                                                                                                          |
| `-h`, `--help`            | Print `serve` usage and exit.                                                                                                                                                                      |

## Service configuration

Daemon settings live in `<config>/service.json` (written atomically with `0600` permissions), separate from the strict `<config>/config.json` schema. Manage them with `atom-lite service get`, `set`, and `unset`.

| Key              | Type                     | Default        | Description                                                                                                                                               |
| ---------------- | ------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`       | boolean                  | `false`        | When `true`, clients never start or reuse the managed daemon and instead spawn ephemeral standalone servers.                                              |
| `hostname`       | string                   | `"127.0.0.1"`  | Bind address for `serve --service`. Set to `0.0.0.0` to listen on all IPv4 interfaces.                                                                    |
| `port`           | integer (`1`–`65535`)    | `7317`         | TCP port for `serve --service`.                                                                                                                           |
| `password`       | string                   | auto-generated | Service secret (32 random bytes, `base64url`). Generated automatically on first start or `service get password`.                                          |
| `cors`           | string[]                 | `[]`           | Extra allowed HTTP(S) origins (`scheme://host[:port]`, no path, query, fragment, credentials, or trailing slash).                                         |
| `env`            | `Record<string, string>` | `{}`           | Extra environment variables applied when `serve --service` starts (for example `HTTPS_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY`, or provider keys).        |
| `remote`         | `{ route: string }`      | unset          | Enables the remote access tunnel using a generated 16-character hex route token. Managed via `service set remote true\|false` or `service pair --remote`. |
| `remoteAccepted` | boolean                  | `false`        | Records that the one-time remote-exposure confirmation has been accepted.                                                                                 |

### Reserved environment variables

`service set env` rejects these internal variables, and the daemon ignores them if edited into `service.json` by hand:

- `XDG_STATE_HOME`
- `ATOM_LITE_PASSWORD`
- `ATOM_LITE_PTY_HANDOFF`
- `ATOM_LITE_SURFACE`

The daemon also strips `ATOM_LITE_PASSWORD`, `ATOM_LITE_PTY_HANDOFF`, and `ATOM_LITE_SURFACE` from `process.env` immediately at startup so tools, extensions, and MCP child processes never inherit them.

## Files and paths

Base directories by platform:

| Platform | `<config>`                                | `<state>`                                       |
| -------- | ----------------------------------------- | ----------------------------------------------- |
| Linux    | `${XDG_CONFIG_HOME:-~/.config}/atom-lite` | `${XDG_STATE_HOME:-~/.local/state}/atom-lite`   |
| macOS    | `~/Library/Application Support/atom-lite` | `~/Library/Application Support/atom-lite/state` |
| Windows  | `%APPDATA%\atom-lite`                     | `%LOCALAPPDATA%\atom-lite\state`                |

Daemon files:

| Path                                                                                        | Mode          | Purpose                                                                                                                 |
| ------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `<state>/service.json`                                                                      | `0600`        | Live service registration (`id`, `version`, `protocol`, `url`, `pid`, `password`, `startedAt`).                         |
| `<state>/logs/service.log`, `<state>/logs/service.log.1`                                    | `0600`        | Managed service stdout/stderr log; rotates to `.1` at `10 MiB` (`10,485,760` bytes).                                    |
| `<state>/turns/<sessionId>.json`                                                            | `0600`        | In-flight turn journal (`sessionId`, `turnId`, `workspace`, `startedAt`, `attempts`) for crash/restart auto-resume.     |
| `<state>/pty/service.json`                                                                  | `0600`        | Persistent PTY daemon registration (`instanceId`, `pid`, `protocol`, `socket`, `token`, `features`).                    |
| `<tmpdir>/atom-lite-pty/<hash12>.sock` (Unix) / `\\.\pipe\atom-lite-pty-<hash12>` (Windows) | `0600` (Unix) | IPC socket or named pipe for `pty-daemon`, where `<hash12>` is the first 12 hex characters of `sha256(<state>)`.        |
| `<state>/service.json.pty-handoff`                                                          | `0600`        | Temporary sidecar carrying a 120-second single-use PTY handoff descriptor during `service restart` or version upgrades. |
| `<config>/service.json`                                                                     | `0600`        | User-managed service configuration.                                                                                     |
| `<config>/sessions/*.jsonl`, `<config>/sessions/*.jsonl.lock`                               | user-private  | Append-only session event logs and per-session process ownership locks.                                                 |

### Turn journal and auto-resume

In `--service` mode, starting a turn on a persisted (non-ephemeral) session writes `<state>/turns/<sessionId>.json` before execution begins. When the turn finishes normally, is aborted by the user, or ends in an error, the journal file is removed.

If the daemon restarts or crashes mid-turn, the journal stays on disk. When the next managed daemon boots, it runs an asynchronous boot sweep (without blocking `/api/info` readiness) that reopens each journaled session, increments `attempts`, and resumes the turn so interrupted work continues automatically. To prevent crash loops, auto-resume stops after `10` attempts (`RESUME_MAX_ATTEMPTS`), records a `turn_completed` error event in the session log, and deletes the journal file.

## Persistent terminals (`pty-daemon`)

When running in `--service` mode, the daemon launches or connects to a companion `atom-lite pty-daemon` process that owns interactive browser workbench shells (up to 4 concurrent shells, 60,000-character live output cap, 32,000-character replay buffer).

- **Handoff across restarts and upgrades**: `atom-lite service restart` (and automatic version-mismatch replacement of a ready daemon) calls `POST /api/server/pty/handoff` to obtain a single-use ticket (120-second TTL) and saves it to `<state>/service.json.pty-handoff`. The outgoing daemon disconnects without terminating `pty-daemon`, and the replacement daemon receives the ticket via `ATOM_LITE_PTY_HANDOFF` and claims ownership. Running shells and their retained screen buffers survive the restart intact.
- **Explicit teardown**: `atom-lite service stop`, `atom-lite service set disabled true`, and forced `SIGKILL` recovery of an unresponsive daemon clear the handoff and shut down persistent terminals.
- **Automatic fallback**: if `pty-daemon` cannot be started or its owner connection drops unexpectedly, the daemon falls back to in-process terminals (`LocalTerminalBackend`) and reports `"persistentTerminals": false` in `GET /api/info` under `capabilities`. Foreground `atom-lite serve` and `--stdio` always use in-process terminals.

## Authentication, pairing, CORS, and remote access

### Credentials

Every `/api/*` route and web surface asset (except `GET /auth/connect/:code`) requires authentication, verified in constant time against either the service password or a signed HMAC-SHA256 session token derived from that password:

1. `Authorization: Basic <base64("atom-lite:<secret>")>` (used by CLI clients and `curl -u atom-lite:<password>`)
2. `Authorization: Bearer <secret>` (used by browser `fetch` requests)
3. `?token=<secret>` query parameter (used by `EventSource` and tokenized workbench asset URLs)
4. `x-atom-lite-token: <secret>` request header
5. `atom_lite_token=<secret>` cookie (`SameSite=Strict`, set by `GET /`)
6. Port-scoped session cookie `atom_lite_session_<port>` (or `atom_lite_session` when the `Host` header omits a port)

### Pairing links and session cookies

Run `atom-lite service pair` to connect a browser without pasting the raw service password:

- `POST /api/server/pair` issues a random 16-byte pairing code valid for **5 minutes**, **single-use** (bounded to 1,000 live codes in memory).
- Opening `GET /auth/connect/<code>` in a browser consumes the code, sets an `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` (**30-day**) HMAC-signed session cookie scoped to the port (`atom_lite_session_<port>`), and responds with `302 /`. Non-HTML clients receive `200 {"token":"<session-token>"}`.
- Reopening a used or expired link returns `401`.
- `--url URL` formats the printed pairing link for a custom reverse-proxy origin (for example `https://atom.example.com`).

### Host, Origin, cookie hardening, and CORS

- **Host allowlist**: requests are rejected (`403`) unless the `Host` header matches loopback (`127.0.0.1`, `localhost`, `::1`), the bound listen address (or non-internal host interface addresses when bound to `0.0.0.0` or `::`), an allowed CORS origin host, or the active tunnel hostname.
- **Same-origin cookie hardening**: cookie credentials (`atom_lite_token`, `atom_lite_session*`) are accepted only when the `Origin` header is absent or strictly matches `Host` including the port. A page running on another localhost port can never authenticate with Atom-lite's cookies.
- **CORS**: add allowed browser origins with `atom-lite service set cors https://app.example.com` (comma-separated) or `--cors <origin>` on `atom-lite serve`. Origins must be exact `http://` or `https://` origins with no path, query, fragment, credentials, or trailing slash. Allowed origins receive `Access-Control-Allow-Headers: authorization, content-type, x-atom-lite-token` and `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS`.

### Remote access tunnel

Atom-lite supports optional end-to-end encrypted remote access through `@opentunnel/client` (loaded lazily only when remote access is enabled; local-only runs never load it).

1. **Enable and pair**:
   ```bash
   atom-lite service pair --remote
   ```
   The first time you enable remote access, Atom-lite prints an internet-exposure notice and prompts for confirmation (pass `--yes` / `-y` for non-interactive scripts). Confirming saves `remote: { route }` and `remoteAccepted: true` in `<config>/service.json`, restarts the daemon with the tunnel supervisor, waits up to 180 seconds for the tunnel URL to appear in `/api/info`, and prints the pairing link plus a terminal QR code. You can also toggle it directly with `atom-lite service set remote true` / `false`.
2. **Behind an HTTP proxy**: configure the daemon environment before pairing:
   ```bash
   atom-lite service set env HTTPS_PROXY http://proxy.example:8080
   atom-lite service set env NODE_USE_ENV_PROXY 1
   atom-lite service set env NO_PROXY localhost,127.0.0.1
   atom-lite service pair --remote
   ```
   `HTTP_PROXY`, `https_proxy`, and `http_proxy` are also honored.
3. **Resilience**: transient tunnel disconnects reconnect with exponential backoff (1 second to 30 seconds). Fatal errors (such as a missing `@opentunnel/client` package, invalid proxy URL, or certificate issuance failure) stop the tunnel supervisor without crashing the local daemon.
4. **Revoking access**:
   - **Revoke all browser sessions** (local and remote): change or clear the service password and restart. Because session cookies are HMAC-signed with the password, rotating it immediately invalidates every issued cookie:
     ```bash
     atom-lite service set password "<new-strong-password>"
     atom-lite service start
     ```
     Or generate a fresh random password:
     ```bash
     atom-lite service unset password
     atom-lite service start
     ```
   - **Turn off the remote tunnel**:
     ```bash
     atom-lite service set remote false
     atom-lite service start
     ```

## HTTP JSON API and SSE overview

Quick probe with `curl`:

```bash
PASS="$(atom-lite service get password)"
URL="$(atom-lite service status)"
curl -s -u "atom-lite:${PASS}" "${URL}/api/info"
```

### Core server and event routes

| Method and path                 | Purpose                                                                                                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/connect/:code`       | Unauthenticated single-use pairing exchange (sets `HttpOnly` session cookie + `302 /` for browsers, or returns `{ token }`).                                                                                     |
| `GET /api/info`                 | Server metadata (`version`, `protocol`, `pid`, `status`, `urls`, `workspace`, `capabilities`, `paths`). Returns `200` when `ready`, `503` with `Retry-After: 1` when `starting`/`stopping`, `500` when `failed`. |
| `GET /api/event`                | Multiplexed SSE stream (`?sessionId=&types=&subscriberId=`). Immediately emits `server.connected`, then `DaemonEvent` JSON frames (`{ id, type, sessionId?, data, timestamp }`) and 15-second heartbeats.        |
| `POST /api/server/pair`         | Issue a single-use 5-minute pairing code (`{ code, expires_in }`).                                                                                                                                               |
| `POST /api/server/shutdown`     | Request graceful daemon shutdown (`202 { stopping: true }`).                                                                                                                                                     |
| `POST /api/server/pty/handoff`  | Issue a PTY handoff descriptor (`{ handoff }`) for a restart.                                                                                                                                                    |
| `POST /api/server/pty/shutdown` | Shut down the companion `pty-daemon` (`204`).                                                                                                                                                                    |

### Session routes

| Method and path                                                                                                                                                                                                        | Purpose                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/sessions`                                                                                                                                                                                                    | List persisted sessions (`?workspace=&query=`).                                        |
| `POST /api/sessions`                                                                                                                                                                                                   | Create a new session or open/attach an existing one idempotently by `id`.              |
| `GET /api/sessions/:id`                                                                                                                                                                                                | Fetch `SessionState` (including pending approvals/questions) and active `TurnReplay`.  |
| `PATCH /api/sessions/:id`                                                                                                                                                                                              | Rename a session (`{ title }`).                                                        |
| `DELETE /api/sessions/:id`                                                                                                                                                                                             | Dispose, terminate session terminals, remove turn journal, and delete the session log. |
| `GET /api/sessions/:id/events`, `/tree`                                                                                                                                                                                | Read full session history events or the session tree (`entries`, `tree`, `leafId`).    |
| `POST /api/sessions/:id/input`                                                                                                                                                                                         | Send a prompt or mid-turn steering message (`{ text, steer? }`).                       |
| `POST /api/sessions/:id/edit-last-prompt`, `/recall`, `/stop`                                                                                                                                                          | Edit-and-rerun the last prompt, recall queued input, or abort a running turn.          |
| `POST /api/sessions/:id/approvals/:requestId`, `/questions/:requestId`, `/extension-ui/:requestId`                                                                                                                     | Submit interactive approval, question, or extension UI responses.                      |
| `POST /api/sessions/:id/{model,agent,mode,variant,codemode,bash-only,goal,compact,rewrite-prompt,btw,undo,redo,tree/navigate,tree/label,fork,clone,workspace,resume,attachments,attachments/remove,skill,diff,export}` | Session state controls, branching, attachments, diffs, and exports.                    |
| `POST /api/sessions/:id/commands/:name`                                                                                                                                                                                | Execute an extension or slash command on the session.                                  |

### Catalog, workspace, and terminal routes

| Method and path                                                                                                                                                                                    | Purpose                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /api/models`, `GET /api/providers`, `POST /api/providers/connect`                                                                                                                             | List models (`?workspace=&refresh=1`) and provider presets, or validate and save a provider key.     |
| `GET /api/agents`, `GET /api/skills`, `GET /api/commands`                                                                                                                                          | Workspace-scoped personas, skills, prompt templates, and extension commands (`?workspace=`).         |
| `GET /api/mcp`, `POST /api/mcp/:name/enabled`, `POST /api/mcp/:name/reconnect`                                                                                                                     | Inspect and control daemon-wide MCP servers.                                                         |
| `GET /api/tools`, `POST /api/tools/:name/enabled`                                                                                                                                                  | Inspect and toggle per-session tool availability (`?sessionId=`).                                    |
| `GET /api/lsp`, `POST /api/lsp`                                                                                                                                                                    | Inspect or toggle daemon-wide LSP support.                                                           |
| `GET /api/subagents`, `GET /api/subagents/:taskId/transcript`, `POST /api/subagents/stop`, `POST /api/subagents/:taskId/stop`                                                                      | Inspect live subagent rosters/transcripts and stop running workers (`?sessionId=`).                  |
| `GET /api/extensions`, `POST /api/extensions/reload`, `GET /api/doctor`, `GET /api/directories`, `POST /api/workspace/pick`, `POST /api/workspaces/trust`, `GET /api/usage`, `POST /api/telemetry` | Diagnostics, directory browsing, native picker, project trust, usage ledger, and telemetry controls. |
| `GET /api/sessions/:id/terminals`, `POST /api/sessions/:id/terminals`, `DELETE /api/sessions/:id/terminals/:terminalId`                                                                            | List, create, or terminate interactive workbench shells.                                             |
| `POST /api/sessions/:id/terminals/:terminalId/{attach,detach,input,resize,takeover}`                                                                                                               | Attach/replay, detach, write input, resize, or claim controller ownership of a shell.                |

Workbench file and asset routes (`/tree`, `GET`/`PUT /file`, `/diff`, `/image`, `/media`, `/download`, `/engine/*`) are served from the same HTTP listener and accept `?workspace=<path>`; see [Web UI](./web.md).

## Troubleshooting

See [Troubleshooting — Background service](./troubleshooting.md#background-service) for port conflicts, stale registration files, `401` / expired pairing links, remote tunnel proxies, unresponsive-service recovery, and reading logs with `atom-lite service logs`.
