# Code Mode

`execute` runs JavaScript in a confined runtime to orchestrate multiple Atom Lite tools in one call. Tool results stay inside the runtime; only the final, relevant output is returned. Code Mode is off by default; set `runtime.codeMode.enabled` to `true` to expose `execute`.

```js
const r = await tools.read({ path: "a.txt" });
return r.split("\n")[1].trim().toUpperCase();
```

Use Code Mode for multi-step workflows, parallel calls, loops, and data processing. Use direct tool calls for simple single actions.

## When to use it

| Situation                                  | Choice                              |
| ------------------------------------------ | ----------------------------------- |
| One read, search, edit, or shell command   | Direct                              |
| Several reads feeding one answer           | `execute`                           |
| Filtering or aggregating grep/glob results | `execute`                           |
| Independent reads, searches, or fetches    | `execute` with `Promise.allSettled` |
| Loop over known targets                    | `execute`                           |
| API pagination or field extraction         | `execute` with `fetch`              |
| Next step depends on inspecting a result   | Direct                              |
| Destructive or approval-sensitive sequence | Direct, one call at a time          |

A script earns its startup cost only when it replaces several model turns or keeps bulky intermediate output out of context. Keep the final value small.

```js
const reads = await Promise.allSettled(
  ["a.txt", "b.txt"].map((path) => tools.read({ path })),
);
return reads.map((r) => (r.status === "fulfilled" ? r.value : r.reason));
```

## Surface modes

`runtime.codeMode.mode` selects the surface:

- `direct` (default) — `direct` and `model-only` tools are offered directly, plus `execute`; `hidden` tools are never offered, and `deferred`/`codemode` tools are declared only after `tool_search` loads them.
- `hybrid` — `execute`, `edit`, `write`, `bash`, and the session tools stay direct, plus `model-only` tools and any `tool_search`-loaded tools; every other script-callable tool is listed in the system prompt catalog.
- `execute` — catalog-first: the model is offered `execute`, `question`, `task`, `goal`, `model-only` tools, and `tool_search`-loaded tools; every other script-callable tool is listed in the system prompt catalog.

Switching is one configuration value, so the surfaces can be compared on the same tasks.

While [bash-only mode](./tools.md#bash-only-mode) is on, the model is offered only the registered shell tool and the system prompt catalog is suppressed regardless of the selected surface. Every inner call is still gated per tool, so a non-shell inner call fails with the bash-only reason.

## Catalog and `search`

In the catalog modes (`hybrid` and `execute`) the catalog lists each catalogued tool's TypeScript signature grouped by namespace, budgeted to roughly 2000 tokens and cached against the tool inventory. Dotted names and `__` separators form nested namespaces (`mcp__server__tool` and `mcp.server.tool` are both `tools.mcp.server.tool`).

`tool_search` complements the catalog in `hybrid` and `execute`: `deferred` and `codemode` tools are catalogued until `tool_search` loads them, then leave the catalog and are declared directly for the next call while remaining callable from scripts. `direct` tools stay catalogued unless they are in the surface's direct allowlist (the session tools, plus `edit`, `write`, and `bash` in `hybrid`).

An overflowing namespace reports how many tools are hidden and points at `search`. Use `search("query")` or `tools.search({ query })` to find an unlisted tool, then copy a returned path verbatim. Do not build a path from a computed value. An unknown path still suggests a real one from the current inventory.

Script `search()` and `tool_search` share the same Okapi BM25 ranker: an exact tool-name query ranks that tool first, tools matching more distinct query terms rank above tools matching fewer, and tokenization splits camelCase, stems plurals, and segments non-ASCII text with `Intl.Segmenter`. Ordering is deterministic for a given query and catalog. `model-only` and `hidden` tools are not script-callable and are absent from the script `tools` object and `search()`, so `tool_search` itself cannot be called from a script.

## `fetch` versus `webfetch`

- `fetch(url, init?)` — raw HTTP request. Returns a streaming `Response` with `text()`, `json()`, `bytes()`, `arrayBuffer()`, and a readable `body`. Follows redirects manually, with URL validation, persona checks, cross-origin header stripping, a 30-second cap, and a 20-redirect limit. `file:` URLs and URLs with credentials are refused.
- `webfetch` — turns a page into readable text or markdown with extraction, freshness, and caching. Stays callable from a script in every surface mode; in `hybrid` and `execute` modes it is not a direct tool.

Use `fetch` for requests and `webfetch` for readable pages.

## Limits and foreground wait

Limits live under `runtime.codeMode`: `enabled`, `timeoutMs`, `maxToolCalls` (default 500), and `maxOutputBytes`. `timeoutMs` is a foreground wait, not a kill: a script that outlives it detaches as a `codemode` job and returns a task id, while the script keeps running. The wait never interrupts an inner tool call. A per-call `timeout` overrides the configured wait. `background: true` returns a task id immediately.

## Job lifetime and restart loss

A job runs until the script ends, is cancelled, or the process stops. Cancelling a job stops the script and records the cancellation. A job running when the process stopped is reported as `lost` on the next start, with its task record intact; it is never replayed and no Code Mode work is re-executed. The `task` tool can still inspect it and read captured output.

## Plan mode

`execute` is admitted in plan mode, but every inner call is gated per tool: read-only tools and `bash` run, while a mutating call other than `bash` is refused with the plan-mode explanation, which fails the script. A read-only script succeeds. Inner `bash` keeps the approval gate it has outside yolo mode. Yolo mode is unchanged.

## Security posture

The confined runtime has no timers, no imports, and no filesystem access. Network access is only through `fetch` and tools. Inner calls honour extension blocks, persona rules, and plan-mode gating. Images produced by inner tools are returned with the `execute` result.
