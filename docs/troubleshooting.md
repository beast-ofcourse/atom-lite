# Troubleshooting

## The provider is unreachable

Check the selected profile and endpoint:

```bash
atom-lite --help
atom-lite --provider NAME --model MODEL "say hello"
```

For local servers, confirm `baseUrl` and that the model is loaded. Ollama uses `http://127.0.0.1:11434`; OpenAI-compatible servers usually expose a `/v1` path. See [Providers](./providers.md).

## Unknown model or empty model list

Set `contextWindow` for local models without metadata, and verify the model id:

```jsonc title="~/.config/atom-lite/config.json"
{
  "providers": {
    "ollama": {
      "type": "ollama",
      "model": "qwen2.5-coder:7b",
      "contextWindow": 131072,
    },
  },
}
```

Live model lists are fetched in the background. `/model` includes providers whose key is present in the environment.

## A session is locked

Another process owns the session. The refusal names the holder. Close that terminal or process, or resume a different session with `/sessions`. When TUI windows and browser tabs both connect to the managed background daemon, the daemon holds one lock and shares the session across every connected client; `--standalone` runs still acquire the lock exclusively. A lock left by a killed process is reclaimed automatically.

## A media read is refused

`MEDIA_TOO_LARGE` means the image or PDF exceeds the 20 MiB ingestion limit. Point the agent at a smaller copy or a text export. `UNSUPPORTED_MEDIA` means the active model is explicitly marked as not accepting attachments; set `supportsVision` for the profile or switch to a vision-capable model. See [Tools](./tools.md#reading-large-files).

## A tool needs approval

In the terminal, press `y`, `n`, or `t`, or use arrows and Enter; Escape denies. In the browser, use the dialog buttons. If the tab dropped, reconnect; an unanswered approval is denied after the grace period. Non-interactive runs always deny. See [Safety](./safety.md).

## The agent stops while a goal is paused

`/goal pause` freezes new iterations after in-flight work finishes. Run `/goal resume` to continue, or `/goal clear` to remove the goal and the gate. See [Goals](./goals.md).

## The transcript looks empty

The goal panel and transcript share the terminal width. `ctrl+j` hides the panel. If a long answer is off-screen, `ctrl+b` jumps to the bottom. `/thinking` toggles the thinking block.

Some terminals send the same byte sequence for `ctrl+j` and Enter. If `ctrl+j` submits the prompt instead of toggling the goal panel, set `keybindings.toggleGoalPanel` to another key in user config.

## A transcript link does not open

Click a markdown link in the TUI to open it in the default browser. Mouse must be enabled (`ui.mouse`, default `true`). Only `http`, `https`, and `mailto` links are opened.

If the link renders as `text (url)` instead of underlined text, the terminal did not advertise OSC 8 hyperlink support. Set `PI_HYPERLINKS=1` when the terminal supports it:

```bash
PI_HYPERLINKS=1 atom-lite
```

In tmux, enable passthrough with `set -g allow-passthrough on` and check that `tmux display-message -p '#{client_termfeatures}'` lists `hyperlinks`. See [Config](./config.md#ui).

## Colours look wrong

`NO_COLOR` and `--no-color` force the no-colour theme. `/theme auto` follows the terminal colour-scheme report, then `COLORFGBG`. See [Config](./config.md#ui).

## Config problems at startup

Atom-lite starts with invalid config. Malformed JSON, invalid values, unknown keys, and bad provider profiles are reported as warnings; the affected setting falls back to its default. In the TUI the first warning appears in a small panel at the top right. In non-interactive mode warnings go to stderr. `/doctor` lists the current warnings.

Project config cannot set `mode`, token budgets, `agent`, `ui`, `mcpServers`, or `extensions`. See [Config](./config.md#precedence).

## MCP server does not connect

Check the `mcpServers` entry in user config; project entries are ignored. Set `disable` to `false` or remove it, keep `enabled` true, then run `/mcp reconnect <server>`. In the TUI, press Space on the server in `/mcp` and watch the connection spinner. See [`mcpServers`](./config.md#mcpservers).

## Background service

### Port already in use

The managed background service binds `127.0.0.1:7317` by default. If another process already listens on that port, startup fails and identifies the occupying process (`PID <pid> (<cmd>)` via `lsof` or `ss` on Unix). Configure a free port and start again:

```bash
atom-lite service set port 7318
atom-lite service start
```

### Stale or damaged registration file

Clients discover the daemon through `<state>/service.json` and verify its `pid`, `version`, and `protocol` against `GET /api/info`. Dead PIDs are cleaned up automatically on `atom-lite service start` or `stop`. If the registration file is corrupted or stuck pointing at an unreachable process, stop and restart the service:

```bash
atom-lite service stop
atom-lite service start
```

If `service stop` cannot clear it, delete `<state>/service.json` (`~/.local/state/atom-lite/service.json` on Linux, `~/Library/Application Support/atom-lite/state/service.json` on macOS, `%LOCALAPPDATA%\atom-lite\state\service.json` on Windows) and run `atom-lite service start`.

### 401 Unauthorized or expired pairing link

Pairing links (`/auth/connect/<code>`) are single-use and expire after 5 minutes. Reusing or opening an expired link returns `401`. Mint a fresh link:

```bash
atom-lite service pair
```

If `--server URL` or an API request returns `401`, check that `ATOM_LITE_PASSWORD` matches the daemon's current password (`atom-lite service get password`). Changing or unsetting the password with `atom-lite service set password` also invalidates all previously issued 30-day browser session cookies; pair browsers again after rotating the password.

If a browser request returns `403`, confirm the `Host` and `Origin` match the daemon's listen address or configured CORS origins (`atom-lite service get cors`). Cookie authentication is rejected across ports on localhost by design.

### Remote tunnel timeout or HTTP proxy

`atom-lite service pair --remote` waits up to 180 seconds for the tunnel URL and requires the optional `@opentunnel/client` package. Behind a corporate HTTP proxy, give the background service the proxy environment variables (and `NODE_USE_ENV_PROXY=1` on Node 22), then retry:

```bash
atom-lite service set env HTTPS_PROXY http://proxy.example:8080
atom-lite service set env NODE_USE_ENV_PROXY 1
atom-lite service set env NO_PROXY localhost,127.0.0.1
atom-lite service pair --remote
```

Check `atom-lite service logs` if the tunnel still fails to connect; fatal tunnel errors (missing `@opentunnel/client`, invalid proxy URL, or certificate issuance failure) stop the tunnel without crashing the local daemon.

### Unresponsive service and auto-recovery

When ensuring the daemon, three consecutive `GET /api/info` timeouts (2 seconds each) against the same daemon `pid` and `id` trigger automatic recovery: Atom-lite sends `SIGKILL`, removes `<state>/service.json`, clears any PTY handoff sidecar (persistent terminals cannot be preserved during forced recovery), and spawns a fresh daemon. To recover manually while preserving healthy terminals, run `atom-lite service restart`; to reset everything cleanly, run `atom-lite service stop && atom-lite service start`.

### Reading service logs

The managed daemon writes stdout and stderr to `<state>/logs/service.log` (rotating to `service.log.1` at 10 MiB). Print the recent tail without locating the file manually:

```bash
atom-lite service logs            # last 50 lines
atom-lite service logs --lines 200
```

See [Daemon service](./daemon.md) for the full command and path reference.

## Tests or typecheck fail after a docs change

```bash
npm run typecheck
npm test
npm run docs:check
```

`docs:check` verifies internal links, config fields, and that private ADRs are not referenced from published docs.
