# Goals

A goal is a durable completion contract for long work: one statement, structured success criteria (optionally backed by deterministic command checks), a single 6-phase lifecycle (`draft`, `active`, `verifying`, `paused`, `needs_attention`, `complete`), and optional constraints. It lives in session state, survives compaction and daemon restarts, archives completed goals into session history, and verifies work through a two-tier gate before closing.

```text
/goal Ship the login fix --criteria "docs updated" --check "npm test" --constraints "no new dependencies"
/goal
/goal pause
/goal resume
```

Bare `/goal` prints the statement, phase, per-criterion verification badges (`[✓]`, `[✗]`, `[…]`, `[ ]`), open findings, constraints, and completed history count.

## Fields

| Field       | Owner      | Behavior                                                                                                                                    |
| ----------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Statement   | User       | One line. Set directly with `/goal <statement>` (`/goal set <statement>` remains a backward-compatible alias).                              |
| Criteria    | User       | Structured items with stable IDs (`c1`, `c2`, …), optional `[cmd: <command>]` Tier-1 check, and live status.                                |
| Constraints | User       | Optional. Set or clear with `/goal constraints [text]`.                                                                                     |
| Phase       | FSM / User | `draft`, `active`, `verifying`, `paused`, `needs_attention`, or `complete` (legacy `status` derived from phase).                            |
| Review      | Runtime    | Attempts, round-by-round findings, commit-aware work fingerprint, and provenance (`reviewed`, `deterministic`, `user-completed`, `forced`). |

The model can read the goal (including criterion IDs, live statuses, and open review findings) through the `goal` tool and request completion with per-criterion evidence (`criteriaEvidence` or `evidence`), but cannot rewrite user-owned fields.

## Lifecycle

| Command                                                                          | Behavior                                                                                                                                                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/goal <statement> [--criteria ...] [--check ...] [--constraints ...] [--draft]` | Create or replace the goal (archiving any previously completed goal into session history), capture baseline git `HEAD`, and start a turn when idle unless `--draft` is given.              |
| `/goal draft <statement> [...]`                                                  | Save a draft goal without starting a turn or arming verification.                                                                                                                          |
| `/goal start`                                                                    | Activate a draft goal and start a turn.                                                                                                                                                    |
| `/goal new` / `/goal edit`                                                       | Open the interactive Goal Composer in TUI or Web UI.                                                                                                                                       |
| `/goal criteria <list>`                                                          | Replace success criteria (`;` or newline separated; inline `[cmd: <command>]` attaches a Tier-1 check). Creates a `draft` goal when no statement exists yet and rearms stale review state. |
| `/goal add-criterion <text> [--check <cmd>]`                                     | Append one structured criterion and rearm review.                                                                                                                                          |
| `/goal rm-criterion <id>`                                                        | Remove a criterion by ID (`c1`) or text and rearm review.                                                                                                                                  |
| `/goal constraints [text]`                                                       | Set constraints, or omit `text` to clear them on both TUI and Web.                                                                                                                         |
| `/goal pause`                                                                    | Freeze the run after in-flight tool calls finish and immediately cancel any in-flight verification so pause always wins.                                                                   |
| `/goal resume`                                                                   | Clear pause and continue from saved state, or rearm a `needs_attention` / exhausted goal and continue.                                                                                     |
| `/goal verify`                                                                   | Run Tier-1 deterministic checks and Tier-2 independent review immediately on the current workspace without running a worker turn.                                                          |
| `/goal complete [--force] [evidence]`                                            | Complete the goal yourself without the reviewer (`user-completed`, or `forced` with `--force`).                                                                                            |
| `/goal clear`                                                                    | Remove the active or draft goal (preserving completed goal history).                                                                                                                       |
| `/goal history`                                                                  | List previously completed goals archived in this session.                                                                                                                                  |
| `/goal` / `/goal status`                                                         | Show current contract, live per-criterion badges, open findings, and review provenance.                                                                                                    |

Single-word control verbs (`pause`, `resume`, `start`, `verify`, `clear`, `status`, `history`, `new`, `edit`) only trigger when passed alone — so `/goal pause the background poller` sets the goal statement `"pause the background poller"`.

## Pause and crash safety

Pause is an authoritative goal phase, not plan mode and not Escape-key abort. In-flight tools finish, then no new model iteration starts. If you run `/goal pause` or edit criteria while verification is in flight, the gate aborts verification and discards any stale verdict via `(goal.id, goal.revision)` checking — a late `PROMISE-DONE` can never overwrite `paused` or an updated contract. On daemon restart or session reload, an orphaned `verifying` phase automatically heals back to `active` (`armed`).

## Two-tier completion gate

When the agent finishes a turn on an `active` goal (or you run `/goal verify`), verification runs in two tiers:

### Tier 1: Deterministic command checks

Any criterion declaring a check (`--check "npm test"` or `tests pass [cmd: npm test]`) runs asynchronously first with bounded timeout and process-group abort cleanup. Each criterion updates live (`pending → running → passed | failed`) in the panel and over SSE.

- **Fast fail (zero LLM review cost):** If any deterministic check fails, the LLM reviewer is skipped and the exact failing command, exit code, and output tail are sent back to the agent as structured `goal_feedback` (bounded by `goal.maxCheckFixRounds`, default `3`).
- **Deterministic short-circuit:** When every declared criterion is a passing command check and no `constraints` are set, the goal completes immediately with `provenance: "deterministic"` — skipping Tier 2 entirely.

### Tier 2: Independent CodeMode reviewer

When semantic criteria, constraints, or an unconstrained statement remain, an independent reviewer runs in a fresh `InMemorySession` on the **session model** with **CodeMode enabled** (`hybrid`) and a system prompt instructing it to batch workspace exploration in CodeMode scripts.

- **Read-only by construction:** Only `read`, `grep`, `glob`, a wrapped `bash` tool enforcing a strict read-only git allowlist (`git [--no-pager] status|diff|log|show|rev-parse` rejecting `-c`, `-C`, `--output`, `--ext-diff`, `--textconv`, `--pager`, env prefixes, and shell operators — enforced identically for direct calls and CodeMode scripts), and `submit_verdict` are exposed. `websearch`/`webfetch` stay disabled unless `goal.reviewerAllowWeb` is `true`.
- **Async commit-aware evidence & fingerprint:** Git `HEAD` SHA, `baseHead..HEAD` commit log, porcelain status, bounded unified diff hunks, and untracked files are hashed asynchronously so committing between review rounds never triggers false "unchanged work" escalation and never blocks the daemon event loop.
- **Structured verdict tool:** The reviewer submits its verdict through the Zod-validated `submit_verdict` tool keyed by criterion ID (`c1`, `c2`, …), with JSON-text fallback. Round 2+ packets include prior-round findings so fixes are verified explicitly.
- **Bounded rounds & honest feedback:** At most `goal.maxReviewRounds` (default `2`) rounds run per episode, never re-running on an identical fingerprint. Feedback and nudges are recorded as typed `goal_feedback` context markers instead of synthetic `role: "user"` messages, keeping `/undo`, rewind, and transcript exports clean. When the budget runs out, the goal enters `needs_attention` with a clear warning and open findings until you run `/goal resume`, `/goal verify`, `/goal complete`, or `/goal clear`.

## Headless CLI

Run goal-verified automation from CI or scripts:

```bash
atom-lite --goal "Fix auth regression" --check "npm run typecheck" --check "npm test" --json
```

Headless `--goal` attaches the contract, executes the turn, and exits `0` when the goal reaches `complete` or `2` if verification did not pass (`needs_attention` / unverified). `--json` includes the final `goal` object.

## Configuration

Configure verification budgets under `goal` in `config.json` (see [Configuration](./config.md#goal)): `goal.maxReviewRounds` (default `2`), `goal.maxCheckFixRounds` (default `3`), `goal.reviewerTimeoutSec` (default `300`), and `goal.reviewerAllowWeb` (default `false`).

## Stop gate

Independent of goals, a final answer right after a failed `bash`, `write`, or `edit` call is nudged back to the model with the tool output as evidence (at most twice per turn, never repeating identical evidence, reset by a clean tool batch). A `stop_gate_nudge` event marks each round in the transcript.

## Interface

The goal panel opens beside the transcript in TUI (`ctrl+j`) and the right-hand dock in Web (`ctrl/cmd+j`). Both render the goal phase, live per-criterion badges (`[x]`/`[!]`/`[~]`/`[ ]`, `[cmd]`), open P0/P1 findings with `file:line`, constraints, review provenance, and completed history count. The Web panel also includes an inline **New / Edit** composer and one-click **Start**, **Verify**, **Pause / Resume**, **Complete**, and **Clear** actions.

After compaction, the static goal contract stays separated from volatile criterion/finding status to preserve prompt caching, and the post-compaction continuation targets the top open P0/P1 finding or first unmet criterion.
