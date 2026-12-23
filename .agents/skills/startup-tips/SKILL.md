---
name: startup-tips
description: Add, update, or remove Atom-lite TUI startup tips when a feature, shortcut, command, toggle, config setting, tool, or CLI flag is new, changed, removed, or easy to miss. Covers the tip pool, banner rendering, ui.startupTips opt-out, tests, and verification.
---

# Startup tips

Atom-lite shows one random one-line tip beside the startup banner when the interactive TUI starts. Use this pool to make undiscoverable features visible.

## Where tips live

- `src/cli/tips.ts` holds `STARTUP_TIPS` and `pickStartupTip(random)`.
- `src/cli/banner.ts` renders `Tip: <text>` beside the logo on the last banner row. `setUpdateHint` still renders the update hint on the middle row.
- `src/cli/app.ts` calls `pickStartupTip()` when `config.ui.startupTips` is true.
- `src/config/defaults.ts` and `src/config/schema.ts` define `ui.startupTips` (boolean, default `true`). Setting it to `false` hides tips; project config cannot override `ui`.
- `docs/config.md` documents `ui.startupTips` under `## ui`.
- `tests/cli/tips.test.ts` and `tests/cli/banner.test.ts` pin the pool and rendering.

## When to add a tip

Add a tip when a user-facing capability in the terminal is easy to miss:

- A keyboard shortcut, gesture, or mouse action.
- A slash command, command argument, or alias.
- A mode, toggle, picker, panel, or status indicator.
- A config-only feature or a non-default config toggle that unlocks behavior.
- A built-in tool, agent persona, skill, prompt template, extension capability, or subagent workflow.
- A terminal-visible CLI flag or startup behavior.

Skip internal refactors, bug fixes with no new behavior, provider pricing or model ids, and browser-only controls that cannot be reached from the terminal. Update or remove an existing tip when the feature, key, command, or config key changes.

## Write the tip

Each tip must be a single line, at most 80 characters, with no trailing period and no `Tip:` prefix. The banner adds `Tip: `.

- Name the exact key, command, or config key and the result.
- Use concrete syntax such as `lsp.enabled: true` or `/goal set <statement>`.
- Prefer the terminal interaction over an indirect description.
- Do not use Markdown, backticks, or line breaks.

Good:

```text
Shift+Tab rewrites your draft prompt in place
Ask Atom to turn on built-in LSP, or set lsp.enabled: true
Add .md files to .atom-lite/prompts/ to create slash commands
```

Bad:

```text
Try the awesome new features in the docs
Shift+Tab might help you write better prompts
Use the LSP integration for better coding
```

## Steps

1. Verify the feature against the code and docs before writing the tip. Check `src/cli/app.ts`, `src/cli/commands.ts`, `src/cli/shortcuts.ts`, `src/config/defaults.ts`, `src/config/schema.ts`, and the matching page in `docs/`.
2. Find an existing tip that covers the same feature: `grep -n "keyword" src/cli/tips.ts`. Update that tip instead of adding a duplicate.
3. Add the tip to `STARTUP_TIPS` in `src/cli/tips.ts`. Keep the pool at 50-60 tips. When it is full, replace the weakest or most redundant tip and explain the removal in the change.
4. If the tip introduces a config key, add the default to `src/config/defaults.ts`, the schema field to `src/config/schema.ts`, and a row to `docs/config.md`.
5. Run the focused checks:

   ```bash
   npm run typecheck
   npm test
   npm run docs:check
   ```

6. Confirm the new tip with the focused tests: `node --test tests/cli/tips.test.ts tests/cli/banner.test.ts tests/config/schema.test.ts`.
7. If editing `src/cli/app.ts` shifts line numbers and `generated matrix is current` fails, run `npm run matrix:generate` and keep the updated `src/extensions/compatibility-matrix.ts`.

## Checklist before finishing

- The tip matches current code and default config.
- The tip is one line and 80 characters or fewer.
- No duplicate or conflicting tip exists.
- The pool still has 50-60 unique tips.
- `ui.startupTips: false` still hides tips.
- Typecheck, tests, and docs:check pass.
