# 0027 — Persistent web shells

Date: 2026-11-29
Status: Accepted
Related: 0025 (web workbench), 0026 (streaming media reads)

## Context

ADR 0025 gave each workbench terminal tab one PTY-backed shell and ended it on
tab close, socket close, or server shutdown. That suits a log pane but not a
real terminal: switching tabs or losing a network drop destroys the screen and
the running process, and reconnecting starts with a blank pane. The workbench
now replaces its hand-rolled ANSI log with a screen-buffer emulator, so a
reconnecting client must be able to restore a screen rather than replay a log.

The browser cannot own shell lifetime. A tab is a view onto a shell, not its
owner; otherwise two tabs and a reconnect race for the same process. Approval
also stays at creation because a PTY exposes raw bytes, not discrete commands.

## Decision

ADR 0025's shell-lifetime rule is amended. A shell ends when the user asks for
it explicitly or when the server shuts down. Closing a tab or a browser socket
only detaches the attachment; the process and its canonical size survive. A
bounded in-memory registry keyed by shell identity owns each process, its
canonical columns and rows, the controller attachment, observer attachments, a
bounded retained output ring with a monotonic cursor, and the exit state.

An attachment supplies its own identity and last-seen cursor. The server replies
with the role and canonical size, replays retained output as cursor-bearing
frames, and marks the end of replay explicitly. The first attachment controls;
later attachments observe. An explicit takeover revokes the previous controller
and announces the new one. Observers receive output but cannot write input or
resize. Resizes from the controller update the canonical size and are broadcast
to every attachment. Input arrives as a compact binary frame that carries the
canonical size and a UTF-8 payload; a stale size is refused rather than silently
resizing the shell. The JSON input path stays as a compatibility route with the
same controller-only rule.

Retained output is capped per shell and older chunks age out of the ring. A
client reconnecting with an older cursor gets the retained tail; it does not get
a checkpoint. Live output to attached clients keeps the existing per-shell cap
and reports when the cap is reached. Concurrent live shells stay capped at four.
Recently exited shells remain addressable only to report their exit state to a
reattaching client, and are evicted from the registry in bounded order.

Approval, persona, plan-mode, and read-only checks stay at shell creation and
are unchanged. Read-only viewers attach as observers and cannot write or
resize. Workspace confinement at creation is unchanged. The terminal engine is
served from the same guarded origin: the engine asset allowlist also admits
`ghostty-web` `dist/` assets with their JavaScript, WASM, and font types, under
the same run-token, origin, host, no-store, and no-sniff rules.

## Consequences

- A tab close no longer frees a shell slot; the explicit close action does. The
  registry counts only live shells against the cap.
- A reconnecting client receives a bounded tail, not a byte-exact screen. A very
  long or graph-heavy program can age out of the ring; that is the accepted
  trade-off for a local-first server with no daemon.
- Input ownership is explicit and exclusive. A takeover revokes the previous
  attachment, so a stale controller cannot write after losing control.
- The output cursor is part of the wire contract. A wrong cursor silently drops
  screen state, so replay ordering and cursor monotonicity are tested at the
  server seam.
- Shutdown still terminates every shell; no child process survives the serve
  process. A browser socket closing no longer does.
- This ADR is private and changes no published page. Public documentation is
  updated separately when the workbench ships the new controls.
