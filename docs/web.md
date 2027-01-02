# Web UI

The browser surface is hosted by Atom-lite's HTTP JSON + SSE daemon (`web/transport.js`) with the same runtime, tools, sessions, workspaces, and approvals as the terminal.

Connect a browser to the managed background daemon with a one-time pairing link (recommended for persistent sessions and terminals):

```bash
atom-lite service start
atom-lite service pair
```

Or run a standalone foreground server (legacy alias `atom-lite --serve`):

```bash
atom-lite serve            # default port 7317, or the next free port
atom-lite serve 8765
```

`atom-lite service pair` prints a single-use 5-minute pairing URL (`/auth/connect/<code>`) that sets a 30-day `HttpOnly` HMAC-signed session cookie (`atom_lite_session_<port>`) and redirects to `/`. Foreground `atom-lite serve` prints a localhost URL carrying `?token=<secret>`; treat either URL as a secret. See [Daemon service](./daemon.md) for daemon configuration, CORS, and remote access.

## Boundaries

- By default the server binds `127.0.0.1`. Configure another bind address with `atom-lite serve --hostname <host>` or `atom-lite service set hostname <host>`, expose on the LAN with `atom-lite serve --share`, or enable an encrypted remote tunnel with `atom-lite service pair --remote`.
- Every API route and static/workbench asset requires authentication (pairing session cookie, `atom_lite_token` cookie, `Authorization: Bearer`/`Basic`, `x-atom-lite-token`, or `?token=`). Requests with a disallowed `Host` or `Origin` are rejected (`403`). Cookie authentication is further restricted to strictly same-origin requests matching `Host` including the port, so another page on localhost at a different port cannot authenticate with Atom-lite's cookies. Configure extra browser origins with `--cors` or `atom-lite service set cors`.
- **All connected browser tabs and TUI clients are equal peers.** The browser transport (`web/transport.js`) uses HTTP JSON requests and a multiplexed SSE stream (`GET /api/event?sessionId=…`), so every tab can view, prompt, steer, answer approvals and questions, switch models, edit files, and open terminals without a single-controller or read-only-viewer lock.
- When both the TUI and browser connect to the managed background daemon, the daemon holds the single per-session `.jsonl.lock` and shares the live session across every client. Separate `--standalone` processes still take the per-session lock directly so unrelated processes cannot write one log concurrently.
- The browser renders the active session-tree branch through the existing session projection. Tree navigation, fork, and clone remain terminal commands (`GET /api/sessions/:id/tree`, `/tree/navigate`, `/fork`, and `/clone` are available in the daemon API, while the browser UI has no tree controls). See [Sessions](./sessions.md#session-tree).
- Workbench file routes (`/tree`, `GET`/`PUT /file`, `/diff`, `/image`, `/media`, and `/download`) accept `?workspace=<path>` so multi-workspace daemon tabs stay scoped to their active session's workspace (defaulting to the daemon's default workspace when omitted). Lexical escapes and symlinks that leave the selected workspace are rejected (`403`). `PUT /file` requires a matching SHA-256 `revision` and rejects stale writes with `409`.
- Media plays through the authenticated `/media` read route with byte-range support and a 256 MB cap. Office and terminal engines load from the authenticated, same-origin `/engine` route, which serves only allowlisted package assets. File, image, media, download, and engine responses carry `no-store` and `x-content-type-options: nosniff`. Workspace HTML and SVG are served as text on `/file` and rendered sandboxed or as images.

## Use

The header model chip opens a searchable list built from the models.dev catalog and every configured provider (`GET /api/models?workspace=…`). It shows each model's resolved context window and whether it reasons. The composer's variant menu lists the exact variants of the selected model instead of a fixed three-level list; a non-reasoning model shows an explicit no-reasoning state. Mode switching stays `plan`/`yolo`.

The composer's bulb button, or `Shift+Tab` while the slash menu is closed, rewrites the current draft through the hidden prompt-engineer model configured under `promptRewrite` (`POST /api/sessions/:id/rewrite-prompt`). It uses that model, not the one selected in the header, and leaves the draft unchanged when the rewrite fails.

`/btw <question>` asks a side question from the current conversation context (`POST /api/sessions/:id/btw`) without using tools or adding anything to the transcript or session history. Bare `/btw` opens the same question input used by the terminal. The answer appears as Markdown in a `/btw` dialog, and Cancel or Escape aborts a pending request. It works while a turn is running.

`/export` downloads the active session transcript rendered by the server (`POST /api/sessions/:id/export`) through the same export module as `atom-lite export`; `/export html` downloads the self-contained HTML version. Web exports are always redacted and include thinking blocks, tool arguments, diffs, and tool-result images.

The mic button beside the send control dictates into the composer with the browser's speech recognition. Dictated text is inserted at the caret, interim results appear live, and typing in the composer stops recognition while keeping everything typed so far. Clicking the mic button again, sending, or switching sessions also stops it. In a browser without `SpeechRecognition` support the button stays visible but disabled, with a tooltip saying voice input is unavailable. Atom-lite sends no audio anywhere: recognition is handled by the browser's speech service (in Chromium-based browsers, typically the vendor's cloud service), so only dictate where that is acceptable to you.

Your most recent message carries an **Edit** button while no turn is running. **Save and rerun** (`POST /api/sessions/:id/edit-last-prompt`) rewinds that turn — its file changes are reverted and the turn leaves the conversation and the persisted session log — then sends the edited text as the new prompt. `Ctrl+Enter` saves and `Escape` cancels. Only the last prompt can be edited this way. If the last turn cannot be rewound (for example, it finished before this daemon process started), saving shows a notice and nothing changes. Goal changes made by the undone turn are not rewound, and the undone turn cannot be redone after an edit.

A variant change (`POST /api/sessions/:id/variant`) is validated against the current model and refused while a turn runs. Legacy effort mutations map onto the same variant path. The context meter uses the resolved window from [Providers](./providers.md#context-window), shows `0` for an unknown window or occupancy, and reads the same as the terminal. The composer attaches files (`POST /api/sessions/:id/attachments`) and turns into a Stop control while a turn runs. Escape and `/stop` also cancel the turn.

Open a chat's row menu to **Pin** or **Unpin** it. Pinned chats stay in a `Pinned` group above the dated history and the choice is stored in browser storage.

The agent chip beside the model shows the active primary profile (`default`, `architect`, `reviewer`, `ultracode`, or a trusted project persona). Choosing a profile (`POST /api/sessions/:id/agent`) updates role instructions, temperature, and tool permissions. Switching is refused while a turn is running.

When the agent calls the `question` tool, connected tabs viewing that session receive `question.requested` over SSE and display a **Questions** form. Single-answer questions use option rows or a custom field; `multiple` questions use checkboxes. Submit (`POST /api/sessions/:id/questions/:requestId`) returns every answer in order and broadcasts `question.resolved` to clear the dialog across every tab, while Dismiss, the close button, or Escape stops the turn without inventing an answer.

`/mcp` opens the MCP servers overlay (`GET /api/mcp`). Each server shows its state, tool count, exposed tools, and last error. **Refresh** re-reads the manager; **Connect** or **Disconnect** (`POST /api/mcp/:name/enabled`) enables or closes that server for the running daemon without changing the config file. Connection changes are refused while a turn is running.

`/tools` opens the Tools overlay. It uses the same shared tool state as the TUI `/tools` command and picker. The overlay lists every tool grouped by origin: built-in, extension, and MCP. Toggleable rows have a checkbox. Locked rows have a disabled checkbox and show the reason, for example a disabled or failed MCP server or a tool excluded by `--tools`. The modal footer shows the current disabled count. It also notes that changes apply from the next turn and are locked while a turn runs. Changes are refused while a turn is running.

The browser transport fetches tool state via `GET /api/tools?sessionId=<id>`, toggles a tool via `POST /api/tools/<name>/enabled` (`{ sessionId, enabled }`), and receives live `tools` SSE updates (`{ entries, disabledCount, noTools? }`) broadcast to every connected tab. Entries use the shared inventory shape: `name`, `description`, `origin`, `exposure`, `state`, `reason`, and `disabledByUser`. With `--no-tools`, the overlay shows `tools are disabled (--no-tools)`.

`/provider` opens the provider overlay (`GET /api/providers`). It lists every built-in preset with its key status. Picking a hosted provider opens a masked key field: the server (`POST /api/providers/connect`) validates the key, saves it with owner-only permissions, writes the provider profile, and switches the session to it, while an already-saved key can be kept by submitting the field empty. Keyless and local presets connect directly. Changes are refused while a turn is running.

Click the workspace path in the sidebar footer to open the host OS's native folder picker (`POST /api/workspace/pick`): Zenity or KDialog on Linux, Finder's chooser on macOS, and FolderBrowserDialog on Windows. On Android and Termux (`capabilities.nativePicker: false`) the same click opens the in-app directory explorer (`GET /api/directories`), because the native SAF folder picker is unreliable there. `ctrl/cmd+o` always opens the in-app directory explorer; `ctrl/cmd+k` opens the command palette; `ctrl/cmd+l` focuses the composer, with `alt+l` as a fallback where the browser reserves `ctrl/cmd+l`. Typing any printable character while focus is not in an input, text area, select, or editable region also focuses the composer and inserts that character, unless a modal is open or an approval is pending. Typing `/` offers `/new`, `/help`, `/stop`, `/btw`, `/model`, `/variants`, `/effort`, `/cwd`, `/rename`, `/delete`, `/search`, `/export`, `/mode`, `/goal`, `/skills`, `/mcp`, `/tools`, and `/provider`.

Drag the left sidebar's right edge to resize it between 220 and 420 pixels, or focus the separator and use the arrow keys; double-click resets the width. The sidebar width is stored in browser storage.

## Workbench

The right-hand dock opens with the checklist button in the header or `ctrl/cmd+shift+r`. Drag its left edge to resize it, focus the separator and use the arrow keys, or double-click it to reset. On screens up to 1024px the dock covers the conversation with a scrim; tap the scrim or press Escape to close it. Open state, width, and tab layout are stored in browser storage per workspace and restored on reload. The dock animates open and closed, and focus returns to the control that opened it.

### Tabs

The dock keeps several tools open as tabs. Each tab shows a type icon and a title, and has a close button; middle-click a tab to close it. `+` opens a new-tab page with Review, Terminal, and Open file actions plus a bounded Recently closed list. Drag tabs to reorder them, or focus the strip and use the arrow keys. Switching tabs cross-fades briefly and keeps focus on the tab strip. Closing the active tab selects its neighbour; closing the last tab returns to the new-tab page.

| Shortcut           | Behavior                                                     |
| ------------------ | ------------------------------------------------------------ |
| `ctrl/cmd+shift+r` | Toggle the dock                                              |
| `ctrl/cmd+j`       | Open the Goal tab                                            |
| `ctrl/cmd+g`       | Open the Subagents tab                                       |
| `ctrl/cmd+alt+p`   | Open a file tab and focus its filter                         |
| `ctrl/cmd+alt+t`   | Open a terminal tab                                          |
| `ctrl/cmd+alt+r`   | Open the Review tab                                          |
| `ctrl/cmd+shift+t` | Reopen the last closed tab                                   |
| `ctrl/cmd+\`       | Toggle the workspace tree in the file tab                    |
| `ctrl/cmd+shift+f` | Fullscreen the active image or video preview                 |
| Middle-click       | Close a tab                                                  |
| `Escape`           | Leave fullscreen, then close the dock when no dialog is open |

Tabs whose files no longer exist are skipped on restore; the existence probe uses the read route for that file kind, and tabs stay with the workspace where they were opened.

### Files and previews

A file tab shows the workspace tree beside a preview, separated by a resizable divider whose width is remembered per workspace. Folders come before files in natural case-insensitive order. The filter matches path segments, and Enter opens the first match. Large folders show a truncation notice, and each row's tooltip gives its full relative path. Selecting a file that is already open focuses its tab instead of adding a duplicate.

The tree header button collapses the tree and hides the divider so the preview takes the space; a button in the preview header reopens it at the same width. The collapsed state is remembered per workspace, and the button exposes its expanded state to screen readers. Drag a file or folder row onto the composer to add a reference, or onto the workbench to preview it; a cloned row follows the pointer, the drag uses copy semantics, and clicking a row still opens or expands it. Dropping several files previews the first and opens the rest as tabs; dropping a folder reveals it in the tree, opening a collapsed tree first. A drop on a closed dock opens the dock.

Text and code previews highlight by language. A text or code preview is read-only until you choose **Edit**; **Save** sends a revision-checked `PUT /file?path=…&workspace=…` write, rejects a stale revision (`409`), and is refused in plan mode. Images and SVG render as image elements through the authenticated `/image` path (scoped by `?workspace=`), never as page markup: they open fitted, then support zoom, pan, and fullscreen, and images above the 20 MiB workspace file cap are refused with `413`. Video and audio play with native controls through the authenticated `/media` path; metadata loads first and byte ranges let playback seek without downloading the whole file. Video also has a fullscreen control and responds to double-click. Markdown renders with HTML disabled and safe link targets, reusing the transcript's code highlighter, Mermaid renderer, and math renderer; `Source` shows the raw text and there is no edit control for Markdown. HTML renders in a sandboxed frame with scripts enabled and workspace-local stylesheets, images, and media rewritten to the authenticated workspace-scoped routes; external subresources and page navigation are blocked, `Source` shows the highlighted markup, and there is no edit control for HTML. PDFs render page by page with page navigation, zoom, fit, rotate, download, and print controls; text annotations are stored in browser storage per file revision. DOCX, XLSX, and PPTX files render as paged pages, a sheet grid, and slides with navigation and zoom. Their pinned engines load on first use from the same-origin `/engine` route, run in one worker per format, and stop when the tab closes. Corrupt, encrypted, and legacy Office files fall back to the no-preview card.

Files with no renderer, and media above the 256 MB streaming cap, show a no-preview card with the file name, kind, and size plus `Download` and `Copy path` actions. Every preview follows the selected theme, and switching files cancels the previous load so a stale response cannot replace the new selection. Controls carry labels and visible focus rings; zoom, fullscreen, and tree controls are reachable by keyboard. Switching out of fullscreen with Escape leaves the dock open.

### Review

The Review tab lists workspace changes from a token-guarded read-only endpoint. Each entry shows a path and change summary, expands to added and removed lines, and opens the file preview. Long diffs are bounded with a truncation notice. Review does not post comments.

### Terminals

A terminal tab runs a real shell with the workspace as its working directory. The pane uses the `ghostty-web` screen-buffer emulator, loaded once per page from the token-guarded, same-origin `/engine` route when you first open a terminal. No CDN or remote font request is involved; code, paths, and the `Atom-lite` wordmark use the bundled JetBrains Mono subset under `web/fonts/` (SIL OFL 1.1). A failed load is retried on the next open. Full-screen programs, cursor movement, alternate screens, and selection render as in a terminal instead of a scrolling ANSI log; scrollback keeps the last 10,000 lines. Ctrl+C interrupts the running command.

The emulator proposes columns and rows from the rendered cell size and the server owns that canonical size. The pane measures on open, on resize, after fonts settle, and when the workbench divider moves; measurements coalesce into one frame and later changes are debounced by 100 ms. Hidden panes report no size. Foreground and background come from the surface tokens, selection from the focus token, and the font from the mono token, so a pane matches the theme it opened under and picks up a changed theme on replay. The bar cursor blinks only while the pane has focus.

Opening a terminal uses the same approval dialog and persona permission checks as the agent's shell tool, in plan and yolo mode alike. Approval happens when the shell is created, not when another client takes over. Shells start in the session's workspace through a path guard at creation. When the native PTY binary is unavailable, Atom-lite falls back to a pipe-backed shell: commands and coloured output still work, but full-screen programs and resizing are unavailable. This keeps `atom-lite serve` and `atom-lite service` working when native install scripts are blocked.

Shells live in the daemon's terminal backend, not in the browser tab. Under the managed background service (`atom-lite service start`), shells run in the companion `pty-daemon` process (`capabilities.persistentTerminals: true`), so running processes and their retained output **survive `atom-lite service restart` and CLI version upgrades** via PTY ownership handoff. In foreground `atom-lite serve` (or if `pty-daemon` is unavailable and the daemon falls back to in-process terminals), shells run inside the server process and end when it stops. Closing a tab or losing the SSE stream detaches from the shell while the process keeps running. A reconnecting page reattaches (`POST /api/sessions/:id/terminals/:terminalId/attach`), replays retained output into a fresh emulator, and holds input until `terminal.replay_complete`. The terminal identity is stored with the workbench layout, so restored tabs reattach to surviving shells automatically. A shell whose process exited reports that state when you attach again. At most four shells can run at once.

Terminal operations use the daemon HTTP + SSE API (`/api/sessions/:id/terminals*` and `terminal.*` SSE events via `web/transport.js`). Each individual shell has one controlling attachment at a time: the first attachment controls the shell and later attachments observe. Observers receive output over SSE but cannot send input or resize until they take control. Clicking the pane sends `POST /api/sessions/:id/terminals/:terminalId/takeover` before focusing the emulator, revoking the previous controller so stale input is refused and broadcasting `terminal.controller_changed` to every attachment. Only the controller can resize (`POST .../resize`); the server applies the canonical size and broadcasts `terminal.resized`. Input (`POST .../input`) carries the attachment's canonical `cols` and `rows`, and input with a stale size is refused.

Closing a tab does not free a shell slot. Use **Close shell** in the tab menu (`DELETE /api/sessions/:id/terminals/:terminalId`) to kill the process deliberately. Running `atom-lite service stop` or stopping a foreground `atom-lite serve` process also ends every shell, whereas `atom-lite service restart` preserves persistent shells. Retained output is bounded (32,000-character replay buffer): a client attaching with an older cursor receives the retained tail, not a byte-exact screen, so a very long or graph-heavy program can age out of the ring. Live output is capped at 60,000 characters per shell and a visible notice reports when the cap is reached.

Select terminal text to raise a floating **Quote** action once the selection settles. It inserts the selection into the composer as `> ` lines at the caret. A selection over 20,000 characters shows a notice and disables the button. Modifier-click a terminal link to open it after confirmation; only `http`, `https`, and `mailto` targets are accepted, and the link opens without a referrer.

| Shortcut                   | Behavior                                                      |
| -------------------------- | ------------------------------------------------------------- |
| `ctrl/cmd+alt+t`           | Open a terminal tab                                           |
| `ctrl/cmd+\``              | Focus the active terminal, or open one when none is open      |
| Double-click the tab title | Rename the terminal; Enter saves, Escape cancels              |
| `ctrl+shift+c`             | Copy the terminal selection                                   |
| Paste                      | Send clipboard text through the emulator with bracketed paste |
| Middle-click or tab close  | Detach from the shell                                         |
| Tab menu → Close shell     | Kill the shell                                                |

Activating a terminal focuses the emulator's text area. Pointer-down in the pane takes control before focusing, and the cursor stops blinking when the pane loses focus. Closing a tab selects its neighbour and keeps focus on the tab strip when focus was there. With `prefers-reduced-motion: reduce`, tab cross-fades and the terminal overlays do not animate. Controls carry labels and visible focus rings, and failures are announced in the pane and as a toast.

### Goal

The goal renders in the Goal tab with phase badge (`draft`, `active`, `verifying`, `paused`, `needs_attention`, `complete`), per-criterion live verification states and `[cmd]` tags, open review findings (`P0`/`P1` with `file:line`), constraints, review provenance, completed history count, an inline **New / Edit** composer, and quick **Start**, **Verify**, **Pause / Resume**, **Complete**, and **Clear** actions. Goal state is restored on resume. `/goal` works in the browser (`POST /api/sessions/:id/goal`) with the same direct `/goal <statement>` syntax, inline flags, semicolon-only criteria, and clearable constraints as the terminal. `/goal pause` and `/goal resume` work while a turn runs; other goal mutators are refused while a turn runs.

### Subagents

The **Subagents** tab opens from the header button with a running-count badge, `/subagents`, `ctrl+g`, or `cmd+g`. It uses a master-detail layout backed by the daemon HTTP + SSE API (`GET /api/subagents?sessionId=<id>`, `GET /api/subagents/<taskId>/transcript`, `POST /api/subagents/<taskId>/stop`, `POST /api/subagents/stop`, plus live `subagents` and `subagents_transcript` SSE events). The roster on the left lists running workers first and recently finished ones below, capped at eight rows, with status, persona, model, title, and elapsed time. Select a row to show that worker's live transcript on the right: the prompt, assistant text, thinking, tool calls, tool output, diffs, and final result. The detail header shows the task id and child session id, a **Follow** toggle that scrolls to new output, and a **Stop** button for the selected running worker. Each running row also has a **Stop** button, and the roster header offers **Stop all**. All stop controls affect only subagents and leave the active turn running. Clicking a `task` tool card in the main chat opens the Subagents tab with that worker selected.

### File references

Typing `@` in the composer opens a picker backed by the workspace tree. Type to filter, then use the arrow keys and Enter to choose. Selection inserts a `@path` chip and attaches the file through the existing attachment flow, so the agent can read it in the next turn. Remove the chip to drop the reference. A missing file shows an error instead of being skipped.

Dragging a tree row into the composer uses the same contract. A file inserts a `@path` chip and attaches it; a folder inserts `@path/` without an attachment. Only paths from the loaded tree are accepted. Dropping files from your operating system inserts one `@name` reference at the caret per file and attaches each through the native attachment flow; files over the 20 MB cap are referenced only. The picker and both drop paths share the same reference helper. A striped overlay labelled `Drop files to add` marks the target while dragging, and Escape clears the drag. The composer regains focus after the drop. A file over the 20 MB attachment cap is referenced but not attached, with a notice; a missing workspace file reports an error.

Assistant text renders as Markdown with syntax-highlighted code, local images, Mermaid diagrams, and math rendered by KaTeX (inline `$...$` and `\(...\)`, display `$$...$$` and `\[...\]`, and `math`, `latex`, or `tex` fences). Fenced or block-level HTML and SVG render inline in a sandboxed frame. The frame cannot reach the network, the page, cookies, or the run token. Use the card's **Source** toggle to read or copy the markup. Fenced or block-level XML renders as a collapsible element tree with a **Source** toggle. Malformed XML falls back to highlighted source. A small set of formatting tags in prose (`details`, `kbd`, `mark`, and similar) renders inline with all attributes removed. File previews do not change: Markdown in the workbench still renders with HTML disabled. Tool edits show a unified inline diff. Long sessions load earlier messages on demand.

Files attached from the composer are written under `<workspace>/.atom-lite/attachments/<session>/` so the agent's tools can read them. Nothing is uploaded.

## Reconnects and approvals

When the SSE stream (`GET /api/event`) drops, `web/transport.js` reconnects automatically, re-fetches `GET /api/sessions/:id` and `/events`, replays any in-flight turn (`replay`), and restores pending approvals and questions. A pending approval stays active while any client is connected and fails safe as a denial only if no subscriber is connected when the grace period (120 seconds) ends.

A message typed during a turn joins the steering queue (`POST /api/sessions/:id/input`) and is delivered before the turn ends. `/steer <message>` sends explicitly to the running turn. Each queued message row has a revert icon; click it, or press `alt+x` in the composer, to pull a still-undelivered message back into the composer for editing (`POST /api/sessions/:id/recall`).

## Themes

The configured `ui.theme` seeds the browser mode and theme family. `light`, `solarized`, and `ansi` give the light mode; other themes are dark. The Settings gear switches **Mode** between System, Light, and Dark and picks a **Theme** from 23 families covering all 36 TUI theme names: Atom, Nord, Dracula, Monokai, Solarized, Tokyo Night, Catppuccin, Gruvbox, Rosé Pine, Kanagawa, Everforest, One, GitHub, Ayu, Flexoki, Material, Vitesse, Zenburn, Night Owl, Synthwave 84, Min, PaperColor, and High Contrast. Every theme has both a light and a dark appearance; mode and theme choices are stored in browser storage without changing config.

## Suppressed chat

The gear button in the sidebar footer opens **Settings** as a centered overlay. Turn on **Suppressed chat** to hide tool cards and thinking blocks behind a single animated activity line that starts as soon as you send and cycles through playful status words without repeating. Assistant text streams as it arrives; when a text segment starts, the preceding activity collapses into a **Worked for …** row aligned with the response. Turn the setting off and the full tool cards and thinking blocks return immediately, including for calls already in the transcript. The choice is stored in browser storage, defaults to off, and never changes the session or config. Approvals and questions still appear as dialogs.

> **Note:** Suppressed chat is a view preference for this browser only. The terminal surface is unchanged.

## Pairing, LAN share, and remote access

For the managed background daemon, pair local, LAN, or remote browsers with one-time links that set a 30-day `HttpOnly` session cookie:

```bash
atom-lite service pair                       # local (or LAN if hostname is 0.0.0.0)
atom-lite service pair --url https://atom.example.com
atom-lite service pair --remote              # end-to-end encrypted tunnel + QR code
```

For a one-off foreground LAN server without changing daemon settings, run:

```bash
atom-lite serve --share                      # legacy alias: atom-lite --serve --share
```

Share mode binds the foreground server on `0.0.0.0` and prints a URL plus QR code using the machine's private IPv4 address. Scan the code with a phone on the same network. The URL contains the run token.

Use `--no-qr` when the terminal cannot draw the code. Ctrl-C stops the foreground server. Default `atom-lite serve` stays on `127.0.0.1`.

Share mode uses plain HTTP on the local network and relies on the token for access. Do not use it on an untrusted network. For internet access, use `atom-lite service pair --remote` or put the daemon behind HTTPS; see [Daemon service](./daemon.md#authentication-pairing-cors-and-remote-access).

## Parity boundary

The browser is an observe + steer surface for daemon session state, not a pixel-parity TUI. State exposed by the daemon HTTP + SSE API is shared live across browser tabs and terminal clients: goal, compaction status, approvals, questions, tools, subagents, the context meter, and the selected variant. The daemon broadcasts the active variant; the browser does not keep a private copy. Resuming or switching sessions restores that session's provider profile, model, and variant, and a notice appears only when the restored selection differs.

Browser terminal tabs run a screen-buffer emulator with interactive programs and persistent shells under the managed daemon. Shell mode, extension widgets, tool-specific TUI chrome, and the visualizer remain terminal-only or deferred. The terminal remains the primary surface. See [Daemon service](./daemon.md), [CLI](./cli.md), and [Sessions](./sessions.md).

The visual system lives in [`web/DESIGN.md`](../web/DESIGN.md).
