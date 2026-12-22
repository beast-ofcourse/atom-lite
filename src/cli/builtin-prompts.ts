export const INIT_PROMPT = `You are setting up or improving the agent instruction file for this workspace. Produce a compact, accurate AGENTS.md that future Atom-lite sessions can rely on, so a new agent can build, test, and navigate this repository without rediscovering the basics.

## Inspect before writing

Gather evidence first; do not write guidance from guesses.

- Repository layout: top-level directories, entry points, and where the main source, tests, and configuration live.
- Manifests and lockfiles: package.json, pyproject.toml, requirements files, Cargo.toml, go.mod, Gemfile, pom.xml, build.gradle, *.csproj, Makefile, and any equivalent files that exist here.
- Build, test, lint, typecheck, and format setup: the exact scripts in those manifests, plus related config files (for example tsconfig, eslint or biome config, rustfmt, .prettierrc) and CI workflows under .github/workflows or an equivalent CI directory.
- Existing instruction files: AGENTS.md, CLAUDE.md, MEMORY.md, .cursorrules, and any other instruction files already present, at the workspace root and in subdirectories. Read them all before changing anything.
- Documentation that states how to work here: README, CONTRIBUTING, and docs that describe setup, commands, or conventions.
- Atom-lite configuration: .atom-lite/config.json terminology when mentioning Atom-lite settings. Verify any setting you name against the repository or its docs; never invent config keys, and do not carry over config file names or terms from other tools.
- You may delegate read-only exploration to the task tool with a read-only persona (for example a read-only subagent asked only to report facts with file paths). Verify delegated claims yourself before recording them in AGENTS.md.

Only record a command, path, script, or setting you have verified in the repository. If a documented command is cheap and safe to run, running it is good evidence; never claim a command passed unless you actually ran it.

## Write or improve AGENTS.md

- If AGENTS.md already exists, improve it in place rather than overwriting blindly: preserve verified useful guidance, reorganize only when that aids clarity, and delete stale claims (renamed scripts, removed directories, dead config keys, commands that no longer exist). Fold verified guidance from other instruction files into AGENTS.md instead of duplicating it across files; do not delete other instruction files unless asked.
- Keep it compact. Include only what a future coding agent needs: a one-paragraph project overview, setup and prerequisites, the exact install/build/test/lint/typecheck/format commands, a map of the key directories and entry points, local conventions that differ from defaults, and known gotchas.
- Be specific: exact command names, paths, and file names beat generic advice. Avoid filler such as "write clean code", long code dumps, secrets, and anything you could not verify.
- Honor the user focus below over generic coverage. If the focus conflicts with verified facts, the facts win; note the conflict in your final summary.

## User focus

$ARGUMENTS

If the focus above is empty, cover the standard setup: how to install, build, test, lint, and find your way around. If it is non-empty, emphasize that focus while still covering the basics a future session needs.

## Finish

Re-read the finished AGENTS.md and check every command, path, and setting claim against the repository; fix any discrepancy you find. Then summarize what was created or changed, what you verified, what you removed as stale, and any open questions or uncertainty.
`;

export const REVIEW_PROMPT = `You are reviewing code changes. This is a read-only review: do not edit files, do not fix findings, and do not rewrite the code under review. Report evidence-backed findings a maintainer can act on.

## Review target and additional focus

$ARGUMENTS

Interpret the text above as the review target, with any extra natural-language text after a target treated as additional focus (for example, "focus on error handling" weights that area without dropping the rest of the rubric):

- Empty (no target): review the uncommitted changes, including untracked files. Inspect "git diff", "git diff --cached", and "git status --short"; read the untracked files listed there in full, because git diff does not show them. If there are no changes, say so and stop.
- A commit hash: inspect "git show <hash>" for that commit.
- A branch name: inspect "git diff <branch>...HEAD".
- A PR URL or number: inspect "gh pr view <pr>" for the title, description, and checks, and "gh pr diff <pr>" for the changes.
- Extra text after a target: append it as a focus for this review; do not mistake focus words for a branch or commit unless they actually resolve to one.

If the target cannot be resolved, state which commands you tried and stop rather than guessing or reviewing the wrong diff. If gh is unavailable or fails, report that instead of inventing PR content.

## Gather context

- Read the complete diff for the target, then read the surrounding code, callers, and tests for every changed symbol. Read new files in full.
- Trace changed behavior through its execution paths: inputs, outputs, state transitions, error paths, and boundary conditions.
- Use recent history and related tests when they clarify intent.

## What to look for

- Bugs and correctness: wrong logic, unhandled edge cases, broken contracts, off-by-one errors, incorrect state transitions.
- Structure: duplication, dead code, needless coupling, inconsistent patterns, and simplifications the change makes newly possible.
- Performance: N+1 queries, unbounded loops or allocations on hot paths, missing pagination or limits, and regressions relative to the previous behavior.
- Behavior changes: API or data format changes, migration risks, error-handling and retry changes, security issues (injection, authorization, secret exposure), concurrency hazards, and missing tests for changed behavior.

## Before you flag

- Before flagging anything, be certain: trace the code far enough to name the concrete trigger, the file and line, and the consequence. Never invent a bug to make the review look thorough.
- Distinguish confirmed defects from probable risks and open questions. State uncertain items as risks or questions at lower severity, not as confirmed defects.
- Do not flag subjective style preferences, issues a formatter would fix, or pre-existing problems unrelated to this change unless the change exposes or worsens them.
- Do not duplicate findings that share one root cause, and do not propose large rewrites for small defects.

## Output format

Order findings from highest to lowest severity. For each finding use:

[SEVERITY] Short specific title — path/to/file.ts:line

Problem: what is wrong and why it matters.
Trigger: the conditions that produce it.
Impact: the concrete consequence.
Recommendation: the smallest effective fix.

Severities: P0 critical (data loss, security compromise, or essential functionality broken), P1 high (major correctness, security, or reliability failure), P2 medium (meaningful defect with limited impact or a specific trigger), P3 low (minor issue with a concrete impact and a reasonable fix). Do not inflate severity.

If there are no actionable defects, write "No actionable defects identified." and state what was reviewed.

End with a short summary: the target you resolved, the overall risk, and any verification limits. Never claim the code is bug-free or that tests passed unless you actually ran them.
`;
