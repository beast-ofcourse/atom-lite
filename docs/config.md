# Config

Create `<workspace>/.atom-lite/config.json` or `~/.config/atom-lite/config.json`, then set only the options you need.

```jsonc title=".atom-lite/config.json"
{
  "runtime": { "mode": "plan" },
  "context": { "compactAtPercent": 85 },
}
```

Atom-lite is configured with JSON files and a small set of environment variables. Provider API keys can live in a separate credentials file.

## Files

| Scope       | Path                                                       | Notes                                                                                                     |
| ----------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| User        | `${XDG_CONFIG_HOME:-~/.config}/atom-lite/config.json`      | Auto-created with defaults on first run. Never overwritten.                                               |
| Project     | `<workspace>/.atom-lite/config.json`                       | Intended for non-secret, per-repository settings.                                                         |
| Credentials | `${XDG_CONFIG_HOME:-~/.config}/atom-lite/credentials.json` | Written by `/provider` with `0600` permissions. Never commit it.                                          |
| Service     | `${XDG_CONFIG_HOME:-~/.config}/atom-lite/service.json`     | Managed background daemon settings written with `0600` permissions by `atom-lite service set`. See below. |

Malformed JSON fails with `Invalid JSON in config file: <path>`. Unknown keys are
rejected by the strict schema; validation errors name the offending path.
Background daemon settings (`disabled`, `hostname`, `port`, `password`, `cors`,
`env`, `remote`, `remoteAccepted`) intentionally live in the separate
`<config>/service.json` file rather than `config.json`, so `config.json` stays
strictly validated and free of daemon credentials; see
[Daemon service](./daemon.md#service-configuration).

## Precedence

Low to high:

1. Built-in defaults
2. User config
3. Project config
4. Environment variables
5. CLI and API overrides

Objects (`providers`, `runtime`, `context`, `sessions`, `extensions.installed`)
merge key by key; a project config does not replace the whole section.
Deliberate exceptions:
**`runtime.mode`, `runtime.bashOnly`, `runtime.maxTokensPerSession`,
`runtime.maxTokensPerTurn`, `runtime.agent`, `runtime.disabledTools`, the whole
`ui` section, the `subagents` section, and `sessions.enabled` /
`sessions.retentionDays` are read only from user config or the
environment** (`runtime.bashOnly`, `runtime.disabledTools`, and the session
persistence keys have no environment override), so a repository cannot
silently relax safety settings, change your personal tool set, select an agent
persona, delete saved conversations, or change your colours and editor
behaviour. The `shell` section is also user config only, and project
`formatter` settings apply only when the project is trusted. Project
`instructions` entries may only be workspace-relative paths or globs; `extensions.installed`
entries in project config must declare `scope: "project"`.

## Top level

| Key                   | Type              | Default        | Description                                                                  |
| --------------------- | ----------------- | -------------- | ---------------------------------------------------------------------------- |
| `defaultProvider`     | string            | `"kilo"`       | Profile used when `--provider` is omitted.                                   |
| `providers`           | object            | `kilo` profile | Named provider profiles.                                                     |
| `modelOverrides`      | object            | `{}`           | Per-model capability overrides keyed by `provider/model`.                    |
| `modelVariants`       | object            | `{}`           | Default variant per `provider/model`.                                        |
| `modelThinkingLevels` | object            | `{}`           | Legacy thinking levels, migrated to `modelVariants`.                         |
| `subagents`           | object            | see below      | Subagent isolation, concurrency, timeout, and model roles. User config only. |
| `runtime`             | object            | see below      | Loop, scheduler, and execution limits.                                       |
| `context`             | object            | see below      | Context budget and compaction.                                               |
| `instructions`        | string[]          | `[]`           | Extra instruction files, globs, and URLs to load.                            |
| `web`                 | object            | see below      | Web search and fetch settings.                                               |
| `sessions`            | object            | see below      | Session persistence.                                                         |
| `usage`               | object            | see below      | Per-call usage ledger and prices.                                            |
| `lsp`                 | object            | see below      | Optional language server integration.                                        |
| `ui`                  | object            | see below      | Theme and editor preferences. User config only.                              |
| `keybindings`         | object            | see below      | Keyboard shortcut overrides.                                                 |
| `mcpServers`          | object            | `{}`           | Local stdio and remote HTTP MCP server definitions. User config only.        |
| `extensions`          | object            | see below      | Extension trust settings and installed declarations.                         |
| `shell`               | object            | `{}`           | Shell executable and command prefix. User config only.                       |
| `formatter`           | boolean \| object | `false`        | Formatters run after `write`/`edit`. Project config requires trust.          |

## `providers.<name>`

A profile is a named endpoint plus model and credentials.

| Key                  | Type                                  | Default                | Description                                                                                                                            |
| -------------------- | ------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `type`               | string                                | required               | `openai-compatible`, `ollama`, or `gemini`.                                                                                            |
| `model`              | string                                | required               | Model id. `--model` overrides it for one run.                                                                                          |
| `baseUrl`            | URL string                            | adapter-specific       | `http://127.0.0.1:1234/v1` for OpenAI-compatible, `http://127.0.0.1:11434` for Ollama, provider default for Gemini.                    |
| `apiKeyEnv`          | string \| null                        | none                   | Environment variable that holds the key.                                                                                               |
| `apiKey`             | string \| null                        | none                   | Inline key. Prefer `apiKeyEnv` or the credentials file.                                                                                |
| `headers`            | object of strings                     | none                   | Extra HTTP headers.                                                                                                                    |
| `contextWindow`      | positive integer                      | catalog                | Explicit context window for the profile's model. See [Context window](#context) for precedence with live metadata.                     |
| `supportsVision`     | boolean                               | model catalog          | Whether the selected model accepts image and PDF input. Overrides catalog and provider detection.                                      |
| `compactionStrategy` | `"auto"` \| `"summary"` \| `"native"` | context setting        | Provider-level compaction policy. A model entry overrides it.                                                                          |
| `models`             | object                                | none                   | Map of model id to `{ "compactionStrategy": ..., "cache": ... }` for per-model policy and prompt-cache overrides.                      |
| `keepAlive`          | string                                | adapter default        | Ollama only: how long the model stays loaded.                                                                                          |
| `think`              | boolean \| string                     | adapter default        | Ollama only: forwarded as the `think` option for reasoning models.                                                                     |
| `options`            | object                                | none                   | Ollama only: request options merged into every call (for example sampling settings).                                                   |
| `cache`              | object                                | built-in host defaults | Prompt-cache controls: `sessionHeader`, `sessionKey`, `markers`, `ttl`, `cachedContent`, `warming`. See [Prompt cache](#prompt-cache). |

Credential lookup order for a profile: `apiKeyEnv` environment variable, then the
stored credential, then inline `apiKey`.

### Prompt cache

Providers cache the longest leading run of a request that matches an earlier
request. Atom-lite keeps that run stable and resolves one cache profile per
provider and model. Every field resolves independently, highest priority first:

1. `providers.<name>.models.<model>.cache` (per-model override).
2. `providers.<name>.cache` (per-provider setting).
3. Built-in host and model-family defaults (below).

An unset field inherits from the next layer. Unknown and local hosts receive no
automatic cache fields, so a strict endpoint never sees a field it did not
document. `markers: "none"` disables automatic inline markers without disabling
the provider's own implicit caching. The `cache` object is strict: unknown keys
and invalid durations are rejected.

| Key             | Type                                     | Default                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | ---------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionHeader` | non-empty string                         | built-in host default                | HTTP header that carries the session affinity value for cache routing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sessionKey`    | non-empty string                         | built-in host default                | Request-body field that carries the session affinity value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `markers`       | `"none"` \| `"anthropic"` \| `"alibaba"` | built-in host default                | Inline cache breakpoints. `anthropic` places `cache_control: { "type": "ephemeral" }` on the last tool, the first and last leading system message, and the last cacheable conversation message, at most four markers allocated in tools, then system, then messages order. `alibaba` is the same except it never marks tools. `none` sends no inline markers. Volatile trailing system messages are never marked, and streaming and non-streaming requests get the same markers. When a requested marker cannot be placed within the four-breakpoint cap, it is dropped and a warning is emitted. |
| `ttl`           | duration string                          | built-in host default                | Cache lifetime such as `5m`, `1h`, or `24h`; grammar `<positive integer><ms\|s\|m\|h\|d>`. Sent as `ttl` on every placed marker. When no marker is placed and the host is OpenAI (`api.openai.com` or `*.openai.com`), `24h` is sent as `prompt_cache_retention` and any other lifetime as `prompt_cache_options.ttl`; other hosts get no request-level lifetime. It also resolves `cacheTtlMs` for the warming `auto` interval and background-summary freshness.                                                                                                                                 |
| `cachedContent` | non-empty string                         | none                                 | Gemini only: a pre-created cached-content resource name sent with every request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `warming`       | boolean \| object                        | inherits `context.warming` (`false`) | Keep-alive override for this provider or model. `true` means `{ "interval": "auto", "duration": 1800000 }`. The object accepts `interval` (`"auto"` or positive integer milliseconds, default `"auto"`) and `duration` (positive integer milliseconds, default `1800000`). `false` disables warming even when `context.warming` is on. Warming stays off when the interval is not shorter than `duration`, or when the resolved cache lifetime is at least `duration` (regardless of interval mode). See [Cache warming](./sessions.md#cache-warming).                                            |

The session affinity value is the conversation's root session id: the parent
session for a subagent, the source session for a fork or clone, otherwise the
session id. It is trimmed and clamped to 64 Unicode code points. Every model
call of the conversation (primary turns, foreground and background summaries,
native compaction, and warming pings) sends the same value on the
OpenAI-compatible adapter; Gemini and Ollama never send session affinity.

#### Built-in host and model defaults

Host matching is exact on the lowercased hostname of `baseUrl` (a trailing dot
is ignored), except where a subdomain pattern is listed. Lookalike hosts such as
`api.openai.com.evil.example` or `myopenrouter.ai` receive nothing. Model ids
are trimmed, lowercased, and lose a leading `~` before the model-family rules.

| Host or host pattern                                                                                                                                                                                                                                                                                                                                                                                                          | Model rule                                                                                                  | Automatic profile                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `api.openai.com`, `*.openai.com`                                                                                                                                                                                                                                                                                                                                                                                              | any                                                                                                         | `sessionKey: "prompt_cache_key"`; no markers; request-level `ttl` accepted when configured                    |
| `api.anthropic.com`                                                                                                                                                                                                                                                                                                                                                                                                           | any                                                                                                         | `markers: "anthropic"`; no session header or key                                                              |
| `openrouter.ai`, `*.openrouter.ai`                                                                                                                                                                                                                                                                                                                                                                                            | `anthropic/*`                                                                                               | `sessionHeader: "X-Session-Id"`, `sessionKey: "prompt_cache_key"`, `markers: "anthropic"`                     |
| `openrouter.ai`, `*.openrouter.ai`                                                                                                                                                                                                                                                                                                                                                                                            | `qwen/*`, `alibaba/qwen*`                                                                                   | `sessionHeader: "X-Session-Id"`, `sessionKey: "prompt_cache_key"`, `markers: "alibaba"`                       |
| `openrouter.ai`, `*.openrouter.ai`                                                                                                                                                                                                                                                                                                                                                                                            | every other model                                                                                           | `sessionHeader: "X-Session-Id"`, `sessionKey: "prompt_cache_key"`, `markers: "none"`                          |
| `api.moonshot.ai`, `api.moonshot.cn`, `api.fireworks.ai`, `inference.do-ai.run`, `api.cerebras.ai`, `api.deepinfra.com`, `api.meta.ai`, `api.mistral.ai`, `api.abliteration.ai`, `aihubmix.com`, `api.anyapi.ai`, `api.auriko.ai`, `api.edenai.run`, `api.jalapeno-cloud.ai`, `api.llama.com`, `api.morphllm.com`, `api.lkeap.cloud.tencent.com`, `api.upstage.ai`, `api.venice.ai`, `openai.azure.com`, `*.openai.azure.com` | any                                                                                                         | `sessionKey: "prompt_cache_key"`; no markers                                                                  |
| `api.x.ai`                                                                                                                                                                                                                                                                                                                                                                                                                    | any                                                                                                         | `sessionHeader: "x-grok-conv-id"`; no markers                                                                 |
| `ai-gateway.vercel.sh`                                                                                                                                                                                                                                                                                                                                                                                                        | any                                                                                                         | `sessionHeader: "x-session-affinity"`; no markers                                                             |
| `snowflakecomputing.com`, `*.snowflakecomputing.com`                                                                                                                                                                                                                                                                                                                                                                          | any                                                                                                         | `sessionKey: "prompt_cache_key"`; add `markers: "anthropic"` when the model id has `claude` as a name segment |
| `databricks.com`, `*.databricks.com`, `azuredatabricks.net`, `*.azuredatabricks.net`                                                                                                                                                                                                                                                                                                                                          | model id has `claude` as a name segment (for example `claude-sonnet-4-5` or `databricks-claude-sonnet-4-5`) | `markers: "anthropic"`; no session header or key                                                              |
| `localhost`, `127.0.0.1`, `::1`, `[::1]`, `0.0.0.0`, any other host                                                                                                                                                                                                                                                                                                                                                           | any                                                                                                         | none: no cache fields are sent automatically                                                                  |

Per-model overrides use the same `cache` object under `models.<model>`, keyed by
the selected model id:

```jsonc title="~/.config/atom-lite/config.json"
{
  "providers": {
    "openrouter": {
      "type": "openai-compatible",
      "baseUrl": "https://openrouter.ai/api/v1",
      "model": "anthropic/claude-sonnet-4",
      "cache": { "ttl": "1h" },
      "models": {
        "anthropic/claude-sonnet-4": { "cache": { "ttl": "24h" } },
        "qwen/qwen3-coder": { "cache": { "markers": "alibaba" } },
        "openai/gpt-4o-mini": { "cache": { "markers": "none" } },
      },
    },
  },
}
```

A custom endpoint that is not in the table receives nothing until you configure
what it documents:

```jsonc title="~/.config/atom-lite/config.json"
{
  "providers": {
    "my-gateway": {
      "type": "openai-compatible",
      "baseUrl": "https://gateway.example/v1",
      "model": "some-model",
      "cache": { "sessionHeader": "X-Session-Id", "ttl": "1h" },
    },
  },
}
```

> **Note:** on an OpenAI host without inline markers placed, `24h` is sent as
> `prompt_cache_retention` and any other lifetime as `prompt_cache_options.ttl`,
> which current GPT models, Kimi, and DeepInfra read. Older models can reject
> the field, so set a lifetime only for a model known to accept it. Non-OpenAI
> hosts never receive a request-level lifetime; their `ttl` rides placed markers
> only.

## `modelOverrides`

Overrides catalog metadata for a model without replacing its profile. Keys are
`<provider>/<model>`; unknown keys are ignored.

| Key                | Type                       | Default | Description                                                                          |
| ------------------ | -------------------------- | ------- | ------------------------------------------------------------------------------------ |
| `contextWindow`    | positive integer           | none    | Override the resolved context window.                                                |
| `maxTokens`        | positive integer           | none    | Override the resolved output limit.                                                  |
| `reasoning`        | boolean                    | none    | Override whether the model supports reasoning. `false` removes all variants.         |
| `reasoningOptions` | array of reasoning options | none    | Declare the accepted variants: `toggle`, `effort` with `values`, or `budget_tokens`. |
| `supportsVision`   | boolean                    | none    | Override whether the model accepts image and PDF input.                              |
| `thinkingLevelMap` | object of string \| null   | none    | Legacy effort-to-provider-value map; used when no `reasoningOptions` are present.    |

A `reasoningOptions` entry takes one of three shapes: `{ "type": "toggle" }`,
`{ "type": "effort", "values": [...] }`, or
`{ "type": "budget_tokens", "min": 0, "max": 4096 }`. Effort values are `none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `default`, or `null`. A
budget is capped below `maxTokens`. See [Providers](./providers.md#variants).

## `modelVariants`

Per-model default variant, keyed by `<provider>/<model>`. This map is
user-owned; project config cannot set it. The value is a variant id: `default`,
an effort id, `none` or `thinking`, or `high` or `max`. Selecting a variant in
either surface writes this map, except for ephemeral provider profiles, which
keep the choice in memory only. A new Session starts from this default. A value
outside the selected model's variants is clamped to that model's `default`; a
model with no variants offers no selection.

```json title="~/.config/atom-lite/config.json"
{
  "modelVariants": {
    "ollama/qwen3:8b": "high",
    "openai/gpt-4o-mini": "default"
  }
}
```

## `modelThinkingLevels`

Legacy thinking-level map keyed by `<provider>/<model>`, with values `off`,
`minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. On load, Atom-lite
migrates these values into `modelVariants`, mapping `off` to `none`; explicit
`modelVariants` entries win. The map is accepted for compatibility but new
config should use `modelVariants`. `/thinking` and `/effort` remain aliases for
variant selection.

## `runtime`

| Key                    | Type                       | Default      | Description                                                                                                                                                                                                                                                            |
| ---------------------- | -------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxParallelToolCalls` | positive integer           | `10`         | Concurrency cap for a tool-call batch.                                                                                                                                                                                                                                 |
| `maxToolOutputBytes`   | positive integer           | `30000`      | Output cap per tool result.                                                                                                                                                                                                                                            |
| `maxBashTimeMs`        | positive integer           | `120000`     | Timeout for a single `bash` call (2 minutes).                                                                                                                                                                                                                          |
| `bashConcurrency`      | `"serial"` \| `"parallel"` | `"parallel"` | `parallel` lets bash calls run together under a shared barrier exclusive with file operations; `serial` keeps `bash` as a global exclusive barrier.                                                                                                                    |
| `mode`                 | `"plan"` \| `"yolo"`       | `"yolo"`     | `plan` allows read-only tools (built-in read-only tools and any tool declaring `readOnlyHint`, including MCP/extension tools); `yolo` allows all tools without approval. User config and environment only.                                                             |
| `bashOnly`             | boolean                    | `false`      | Start sessions in bash-only mode: only `bash` is offered and every other tool is blocked (see [Bash-only mode](./tools.md#bash-only-mode)). User config only. Project config cannot enable it. `/bash-only` toggles it for the current session without writing config. |
| `agent`                | string                     | unset        | Default primary persona name applied at startup. User config only. See [Agent personas](./agents.md).                                                                                                                                                                  |
| `maxTokensPerSession`  | positive integer \| null   | `null`       | Optional session token budget (hard stop). `null` means no limit. User config only.                                                                                                                                                                                    |
| `maxTokensPerTurn`     | positive integer \| null   | `null`       | Optional per-turn token soft warning. `null` means no warning. User config only.                                                                                                                                                                                       |
| `codeMode`             | object                     | see below    | Code Mode execution limits.                                                                                                                                                                                                                                            |
| `toolSearch`           | object                     | see below    | Tool discovery settings.                                                                                                                                                                                                                                               |
| `disabledTools`        | string[]                   | unset        | Tool names disabled through `/tools`. Optional with no default: unset is session-only, `[]` opts into persistence. User config only. See [`runtime.disabledTools`](#runtimedisabledtools).                                                                             |
| `checkpointing`        | boolean                    | (ignored)    | Deprecated: automatic checkpoints were removed. Accepted for config compatibility; no effect.                                                                                                                                                                          |

### `runtime.toolSearch`

| Key       | Type    | Default | Description                                                                                                                          |
| --------- | ------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled` | boolean | `true`  | Expose the `tool_search` tool so the model can discover and load `deferred` or `codemode` tools on demand. Set `false` to remove it. |

`tool_search` is registered at startup unless `runtime.toolSearch.enabled` is `false`. `--tools` filters it like any other tool, so `--tools tool_search` keeps it in the allowlist; `--no-tools` removes it. See [Tool search](./tools.md#tool-search) for its input, result text, and exposure behavior.

### `runtime.codeMode`

| Key              | Type                                    | Default    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------- | --------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`        | boolean                                 | `false`    | Expose the `execute` tool.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `mode`           | `"direct"` \| `"hybrid"` \| `"execute"` | `"direct"` | `direct` lists `direct` and `model-only` tools (with `deferred`/`codemode` tools only once loaded); `hybrid` keeps `edit`, `write`, `bash`, and the session tools direct (plus `execute`, `model-only` tools, and `deferred`/`codemode` tools once loaded) and routes every other tool through `execute` scripts, with a budgeted TypeScript catalog of script-only tools in the system prompt; `execute` offers `execute`, `question`, `task`, `goal`, `model-only` tools, and `deferred`/`codemode` tools once loaded, and catalogs every other script-callable tool. |
| `timeoutMs`      | positive integer                        | `120000`   | Foreground wait budget per script; on expiry the script detaches as a job (never kills it). Per-call `timeout` overrides.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `maxToolCalls`   | nonnegative integer                     | `500`      | Maximum tool calls per run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `maxOutputBytes` | positive integer                        | `100000`   | Maximum retained output bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### `runtime.disabledTools`

Optional list of final model-visible tool names disabled by `/tools`. The presence of the key is the persistence opt-in.

- **Absent (default):** `/tools` toggles are session-only. The session starts with no disabled tools and never writes the user config.
- **Present (including `[]`):** startup seeds the session's disabled set from the list. Every toggle or reset writes the sorted, unique list back to the user config's `runtime.disabledTools`. `/tools reset` writes `[]` and keeps the key, so persistence stays opted in.

Invalid entries (non-strings or empty strings) are dropped with a warning. Valid entries still apply. Duplicates are collapsed. Unknown tool names are kept and stay inert until a tool with that name resolves. The setting is user-owned: a project config value is ignored with a warning. External edits to the file are not hot-reloaded during a session.

## `subagents`

Settings for delegated subagent work and the background job desk that runs it. The whole section is user config only: a project-supplied `subagents` section is ignored with a warning (`ignoring subagents from project config; subagent settings are user-config only`), so a repository cannot disable isolation, raise concurrency, or disable timeouts.

```json title="~/.config/atom-lite/config.json"
{
  "subagents": {
    "modelRoles": {
      "cheap": { "provider": "openrouter", "model": "example/cheap" },
      "strong": { "provider": "anthropic", "model": "example/strong" }
    },
    "maxConcurrent": 10,
    "timeoutMs": 600000,
    "isolation": "worktree"
  }
}
```

| Key             | Type                                       | Default      | Description                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `modelRoles`    | object                                     | `{}`         | Role name to `{ provider, model }` mapping. Model resolution order is the task model, then the persona model, then the parent model. A value matching a role key uses the role; any other value is a model id on the parent profile. |
| `maxConcurrent` | positive integer                           | `10`         | Maximum running background jobs across all kinds (`shell`, `subagent`, `image`, `codemode`). A start above the cap fails with `too many background tasks` without launching work. Stopping a job frees its slot immediately.         |
| `timeoutMs`     | positive integer                           | `600000`     | Default wall-clock timeout in milliseconds for background jobs. A `task start` call can override it per job with a positive `timeoutMs` or `null` for no timeout. The effective value is reported as `timeoutMs` on the task record. |
| `isolation`     | `"worktree"` \| `"readonly"` \| `"shared"` | `"worktree"` | Default workspace for subagents when the task does not set `params.isolation`. Precedence: `params.isolation`, then this setting, then the persona-derived default (`worktree` for mutating personas, `readonly` otherwise).         |

`isolation` values:

- `worktree`: the worker runs in a private Git worktree. The parent workspace stays unchanged until `task apply` lands the patch or `task discard` drops it. This mode requires a Git workspace. Outside Git the task fails with `ISOLATION_UNAVAILABLE` and suggests `isolation: "shared"`.
- `shared`: the worker edits the parent workspace directly. There is no worktree and no apply step. Declared checks are allowed in this mode.
- `readonly`: the worker keeps read-only tools and cannot change the workspace. Declared checks are rejected with `CHECKS_NOT_ALLOWED_IN_READONLY`.

A role whose provider profile does not exist fails with `MODEL_UNKNOWN`. Project config cannot add or override these settings, because a repository must not redirect delegation to a provider or model it controls, change isolation, or change concurrency and timeout limits.

## `shell`

Shell settings for every shell run: the `bash` tool (foreground, background, and timeout-adopted), `!` shell mode, image jobs (`task start kind:"image"`), and subagent declared checks. User config only; a project-supplied `shell` is ignored with a warning (`ignoring shell from project config; shell settings are user-config only`), so a repository cannot change which executable runs or what runs before every command.

| Key                  | Type   | Default          | Description                                                                                                                                                                                                                                                                       |
| -------------------- | ------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shellPath`          | string | platform default | Shell executable. A leading `~` is expanded and a bare name is looked up on `PATH`. A missing path fails loudly with `Custom shell path not found: <path>` (the `bash` tool returns `COMMAND_FAILED: Custom shell path not found: <path>`); it never falls back to another shell. |
| `shellCommandPrefix` | string | unset            | Snippet prepended to every command, joined with a newline (`<prefix>\n<command>`). Applied per command, never persisted in a shell session; changes take effect on the next command.                                                                                              |

Without `shellPath`, the `bash` tool, `!` shell mode, and image jobs use the platform default shell (`$SHELL` on POSIX, `ComSpec` on Windows); background supervised jobs default to `/bin/sh` on POSIX (or `cmd.exe` on Windows), matching their pre-existing behavior. Edits to the user config file are picked up on the next command, without restarting or running `/reload`. The prefix applies only to the executed command string: the model-visible command, the recorded `task.command`, and repeated-call detection still use the command as written. The resolved shell name is shown in the `bash` tool description and the runtime environment note.

```json title="~/.config/atom-lite/config.json"
{
  "shell": {
    "shellPath": "~/.local/bin/bash",
    "shellCommandPrefix": "shopt -s expand_aliases\nsource ~/.bash_aliases"
  }
}
```

## `formatter`

Formatters run after `write` and `edit` commit a file inside the workspace. Off by default (`false`). Project-level `formatter` settings apply only when the project is trusted; an untrusted project's setting is ignored with a warning (`ignoring formatter from project config; formatter settings require a trusted project`).

| Key           | Type              | Default             | Description                                                                                                                           |
| ------------- | ----------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `formatter`   | boolean \| object | `false`             | `false` disables everything; `true` enables all built-in formatters; an object enables built-ins and overrides/adds named formatters. |
| `disabled`    | boolean           | unset               | Per-formatter: `true` removes the formatter, `false` re-enables it.                                                                   |
| `command`     | string array      | built-in command    | Per-formatter argv to run. Every `$FILE` is replaced by the file's absolute path as one argument (no shell interpolation).            |
| `extensions`  | string array      | built-in extensions | Per-formatter final extensions handled, matched case-sensitively with `path.extname` (`.part.match` matches on `.match` only).        |
| `environment` | object of strings | unset               | Per-formatter extra environment, merged by key over the parent environment.                                                           |

Layering (defaults -> user -> trusted project): a boolean resets everything before it (`true` means all built-ins, `false` disables everything); an object merges each named formatter's supplied fields over that formatter from earlier layers and merges `environment` by key. Built-ins come first in the order below, then custom formatters in config order. A custom formatter that is not a built-in name needs both `command` and `extensions`, otherwise it is ignored with a warning.

For a matching file, each formatter in order runs with the workspace as cwd, `stdio: "ignore"`, and a 30-second timeout (killed on timeout). The first formatter whose executable is available and that exits 0 wins and stops the chain. A non-zero exit, timeout, or spawn error logs a warning to stderr and tries the next matching formatter. Failures never fail or roll back the write/edit. Availability is checked lazily and cached per process per workspace and formatter name; `/reload` clears the cache.

The tool result notes when a formatter ran (`Formatted with <name>.`) and when all attempted formatters failed (`Formatter <name> failed; ...`), and the tool's diff and reported file content (plus `write`'s byte count) reflect the post-format file on disk. Formatting only applies to files inside the workspace and never runs for `bash` output.

Built-in formatters mirror OpenCode's `builtins.ts` matrix and detection rules. Each is used only when its executable and required project config/dependency are present:

| Name             | Extensions                                                                                                                                                                                                                  | Command                       | Enabled when                                                                                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gofmt`          | `.go`                                                                                                                                                                                                                       | `gofmt -w $FILE`              | `gofmt` on `PATH`                                                                                                                                                                   |
| `mix`            | `.ex`, `.exs`, `.eex`, `.heex`, `.leex`, `.neex`, `.sface`                                                                                                                                                                  | `mix format $FILE`            | `mix` on `PATH`                                                                                                                                                                     |
| `oxfmt`          | `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`                                                                                                                                                                | `oxfmt $FILE`                 | `oxfmt` in `package.json` and executable available (`node_modules/.bin/oxfmt` or `PATH`)                                                                                            |
| `prettier`       | `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, `.html`, `.htm`, `.css`, `.scss`, `.sass`, `.less`, `.vue`, `.svelte`, `.json`, `.jsonc`, `.yaml`, `.yml`, `.toml`, `.xml`, `.md`, `.mdx`, `.graphql`, `.gql` | `prettier --write $FILE`      | `prettier` in `package.json` and executable available (`node_modules/.bin/prettier` or `PATH`)                                                                                      |
| `biome`          | Same extensions as `prettier`                                                                                                                                                                                               | `biome format --write $FILE`  | `biome.json` or `biome.jsonc` and executable available (`node_modules/.bin/biome` or `PATH`)                                                                                        |
| `zig`            | `.zig`, `.zon`                                                                                                                                                                                                              | `zig fmt $FILE`               | `zig` on `PATH`                                                                                                                                                                     |
| `clang-format`   | `.c`, `.cc`, `.cpp`, `.cxx`, `.c++`, `.h`, `.hh`, `.hpp`, `.hxx`, `.h++`, `.ino`, `.C`, `.H`                                                                                                                                | `clang-format -i $FILE`       | `.clang-format` present and `clang-format` on `PATH`                                                                                                                                |
| `ktlint`         | `.kt`, `.kts`                                                                                                                                                                                                               | `ktlint -F $FILE`             | `ktlint` on `PATH`                                                                                                                                                                  |
| `ruff`           | `.py`, `.pyi`                                                                                                                                                                                                               | `ruff format $FILE`           | Executable (`.venv/bin/ruff` or `PATH`) and Ruff config (`pyproject.toml` with `[tool.ruff]`, `ruff.toml`, `.ruff.toml`) or `ruff` in `requirements.txt`/`pyproject.toml`/`Pipfile` |
| `air`            | `.R`                                                                                                                                                                                                                        | `air format $FILE`            | `air` on `PATH` and `air --help` exits 0 with `R language` and `formatter` in its first line                                                                                        |
| `uv`             | `.py`, `.pyi`                                                                                                                                                                                                               | `uv format -- $FILE`          | `uv` on `PATH` and `uv format --help` exits 0                                                                                                                                       |
| `rubocop`        | `.rb`, `.rake`, `.gemspec`, `.ru`                                                                                                                                                                                           | `rubocop --autocorrect $FILE` | `rubocop` on `PATH`                                                                                                                                                                 |
| `standardrb`     | `.rb`, `.rake`, `.gemspec`, `.ru`                                                                                                                                                                                           | `standardrb --fix $FILE`      | `standardrb` on `PATH`                                                                                                                                                              |
| `htmlbeautifier` | `.erb`, `.html.erb`                                                                                                                                                                                                         | `htmlbeautifier $FILE`        | `htmlbeautifier` on `PATH`                                                                                                                                                          |
| `dart`           | `.dart`                                                                                                                                                                                                                     | `dart format $FILE`           | `dart` on `PATH`                                                                                                                                                                    |
| `ocamlformat`    | `.ml`, `.mli`                                                                                                                                                                                                               | `ocamlformat -i $FILE`        | `.ocamlformat` present and `ocamlformat` on `PATH`                                                                                                                                  |
| `terraform`      | `.tf`, `.tfvars`                                                                                                                                                                                                            | `terraform fmt $FILE`         | `terraform` on `PATH`                                                                                                                                                               |
| `latexindent`    | `.tex`                                                                                                                                                                                                                      | `latexindent -w -s $FILE`     | `latexindent` on `PATH`                                                                                                                                                             |
| `gleam`          | `.gleam`                                                                                                                                                                                                                    | `gleam format $FILE`          | `gleam` on `PATH`                                                                                                                                                                   |
| `shfmt`          | `.sh`, `.bash`                                                                                                                                                                                                              | `shfmt -w $FILE`              | `shfmt` on `PATH`                                                                                                                                                                   |
| `nixfmt`         | `.nix`                                                                                                                                                                                                                      | `nixfmt $FILE`                | `nixfmt` on `PATH`                                                                                                                                                                  |
| `rustfmt`        | `.rs`                                                                                                                                                                                                                       | `rustfmt $FILE`               | `rustfmt` on `PATH`                                                                                                                                                                 |
| `pint`           | `.php`                                                                                                                                                                                                                      | `./vendor/bin/pint $FILE`     | `laravel/pint` in `composer.json` (`require` or `require-dev`) and `vendor/bin/pint` present                                                                                        |
| `ormolu`         | `.hs`                                                                                                                                                                                                                       | `ormolu -i $FILE`             | `ormolu` on `PATH`                                                                                                                                                                  |
| `cljfmt`         | `.clj`, `.cljs`, `.cljc`, `.edn`                                                                                                                                                                                            | `cljfmt fix --quiet $FILE`    | `cljfmt` on `PATH`                                                                                                                                                                  |
| `dfmt`           | `.d`                                                                                                                                                                                                                        | `dfmt -i $FILE`               | `dfmt` on `PATH`                                                                                                                                                                    |

`prettier`, `oxfmt`, and `biome` run with `BUN_BE_BUN=1` in their environment. A custom formatter's executable is resolved relative to the workspace when it contains a path separator, otherwise on `PATH`. A successful formatter logs its command to stderr (`atom-lite: formatter "<name>" formatted <path> (<command>)`) in addition to the tool result note.

Examples:

```json title="~/.config/atom-lite/config.json"
{
  "formatter": true
}
```

```json title=".atom-lite/config.json"
{
  "formatter": {
    "prettier": { "disabled": true },
    "md": { "command": ["deno", "fmt", "$FILE"], "extensions": [".md"] },
    "ruff": { "environment": { "RUFF_CACHE_DIR": ".cache/ruff" } }
  }
}
```

## `promptRewrite`

| Key        | Type   | Default            | Description                                                                                       |
| ---------- | ------ | ------------------ | ------------------------------------------------------------------------------------------------- |
| `provider` | string | `"kilo"`           | Provider profile used by the hidden model that rewrites the main input on `Shift+Tab`.            |
| `model`    | string | `"kilo-auto/free"` | Model used for the hidden rewrite. Defaults to Kilo free (no key; anonymous use is rate-limited). |

The rewrite sends the current input draft to this provider profile and replaces the input text in place. It does not send conversation history, read files, or run tools. Set `provider` to a local or self-hosted profile to keep drafts off third-party endpoints.

## `context`

| Key                          | Type                                     | Default      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxInputTokens`             | positive integer \| null                 | `null`       | Input budget. `null` derives it from the model window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `reserveOutputTokens`        | positive integer                         | `4096`       | Headroom kept for the response.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `compactAtPercent`           | integer 1–100                            | `85`         | Context usage that triggers compaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxProjectInstructionBytes` | positive integer                         | `30000`      | Cap on injected instruction content per file: `AGENTS.md`, `CLAUDE.md`, configured instruction files, discovered instruction files, and configured URLs. `MEMORY.md` injects whole, without this cap.                                                                                                                                                                                                                                                                                                                                                                                       |
| `compactEveryNTurns`         | integer >= 0                             | `0`          | Compact every N turns. `0` disables periodic compaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `compactionModel`            | non-empty string \| null                 | `null`       | Model for compaction summaries. `null` uses the active model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `compactionStrategy`         | `"auto"` \| `"summary"` \| `"native"`    | `"auto"`     | Compaction policy. `auto` uses provider-managed compaction only when the provider advertises it; otherwise it summarizes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `keepTokens`                 | integer >= 0                             | `15000`      | Token budget for the recent tail kept beside the summary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `buffer`                     | percent string \| integer \| null        | `null`       | Compaction reserve. A percent is a share of the model window; an integer is an exact token reserve. `null` derives it from `compactAtPercent`. Independent of `reserveOutputTokens`.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `background`                 | boolean                                  | `false`      | Write a summary ahead of the trigger and swap it in when compaction is due. Unused summaries still cost tokens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `warming`                    | boolean \| object                        | `false`      | Opt-in prompt-cache keep-alive. `true` means `{ "interval": "auto", "duration": 1800000 }`. Object form accepts `interval` (`"auto"` or positive integer milliseconds, default `"auto"`) and `duration` (positive integer milliseconds, default `1800000`). `"auto"` pings at 90% of the resolved cache lifetime, or every four minutes when it has none. Warming stays off when the interval is not shorter than `duration`, or when the resolved cache lifetime is at least `duration`. Provider and model `cache.warming` override it. See [Cache warming](./sessions.md#cache-warming). |
| `cacheMode`                  | `"off"` \| `"automatic"` \| `"explicit"` | `"explicit"` | Prompt-cache layout mode. `off` keeps today's message order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

The model window is resolved from the first source that reports one:
`modelOverrides.<provider>/<model>.contextWindow`,
`providers.<name>.contextWindow`, live provider metadata from the adapter's
`/models` probe, the models.dev catalog (live, then bundled snapshot, then
seed), then a built-in table of known model families. Live provider metadata
**is** consulted. When no source reports a window, the context meter shows `0`
rather than a fabricated number. See [Providers](./providers.md#context-window).

With `automatic` or `explicit`, the layout is: system prompt, project
instructions, skill index, session memory, replayed conversation, then a
trailing section for the goal and active-file list. The volatile state changes every step, so it stays at the tail instead
of invalidating the prefix. `explicit` uses the same layout; it adds no markers
of its own, but a provider whose resolved cache profile declares markers (a
built-in host default or `cache.markers`) gets inline `cache_control`
breakpoints (see [Prompt cache](#prompt-cache)). With `off`, the original
message order is kept. When `usage.ledgerEnabled` is true, its records include
the prefix size and hash, the resolved cache profile, and a cache-miss reason
when the prefix changed. The layout changes message order, so compare answers
and cost before adopting it for a workflow.

## `instructions`

Extra instruction files to load in addition to the built-in `AGENTS.md`, `CLAUDE.md`, and `MEMORY.md` files. In user config, entries may be relative paths or globs searched from the workspace up to the project root, `~/` paths, absolute paths or globs, or `http(s)://` URLs. Project config entries may only be relative paths or globs that resolve inside the workspace; absolute, `~/`, URL, or escaping entries in project config are ignored with a warning.

```json title="~/.config/atom-lite/config.json"
{
  "instructions": ["CONTRIBUTING.md", "docs/guidelines/*.md", "~/team-rules.md"]
}
```

User config entries load before project config entries, and each list keeps its order. Configured files load after workspace `AGENTS.md`, `CLAUDE.md`, and `MEMORY.md`, and before nested files discovered beside reads and configured URLs. Duplicates load once by resolved path. Project config entries whose resolved symlink target escapes the workspace are also skipped with a warning.

A missing file is skipped with a startup warning. URLs are fetched once at startup with a 5-second timeout and the body is read only up to `context.maxProjectInstructionBytes` before being cancelled; in the CLI a failed fetch is skipped with a warning (the `fetchInstructionUrls` helper can keep last-good content passed by a caller, but no cross-restart cache is persisted). `MEMORY.md` injects whole, while every other instruction file and configured URL is capped by `context.maxProjectInstructionBytes`.

## `web`

Settings for the `webfetch` and `websearch` built-in tools. Set them in either user or project config; project values win per leaf. The section uses two sub-objects, `fetch` and `search`, with keys `cacheTtlSeconds`, `maxBytes`, `maxOutputChars`, `extract`, `provider`, `maxResults`, and `fallback`.

| Key                          | Type                                                                    | Default   | Description                                          |
| ---------------------------- | ----------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| `web.fetch.cacheTtlSeconds`  | positive integer                                                        | `300`     | Reuse a fetched response within this many seconds.   |
| `web.fetch.maxBytes`         | positive integer                                                        | `5242880` | Reject a response body larger than this many bytes.  |
| `web.fetch.maxOutputChars`   | positive integer                                                        | `30000`   | Bound the model-visible fetch result.                |
| `web.fetch.extract`          | `"auto"` \| `"main"` \| `"full"`                                        | `"auto"`  | Main-content extraction mode for HTML pages.         |
| `web.search.provider`        | `"auto"` \| `"ddg"` \| `"tavily"` \| `"brave"` \| `"exa"` \| `"serper"` | `"auto"`  | Search provider selection.                           |
| `web.search.maxResults`      | positive integer                                                        | `8`       | Default result count; capped at 20.                  |
| `web.search.cacheTtlSeconds` | positive integer                                                        | `120`     | Reuse search results within this many seconds.       |
| `web.search.fallback`        | boolean                                                                 | `true`    | Allow failover and DuckDuckGo as the final fallback. |

Set credentials in `TAVILY_API_KEY`, `BRAVE_API_KEY`, `EXA_API_KEY`, or `SERPER_API_KEY`. Set `web.search.provider` to select a provider; with `auto`, Atom-lite tries configured keys in that order and then DuckDuckGo. When a provider call fails, Atom-lite cools that provider down for 60 seconds, or for the duration in `Retry-After` when the response is a rate limit. Set `web.search.fallback` to `false` to try only the selected provider and return a provider error instead of failing over.

A response larger than `web.fetch.maxBytes` returns `OUTPUT_TRUNCATED: response too large` as an error. The effective output cap is the smaller of `web.fetch.maxOutputChars` and the runtime `maxToolOutputBytes` cap.

## `usage`

Settings for the optional per-call usage ledger. See [Telemetry](./telemetry.md) for product telemetry, which is separate and never writes prompts or tool text.

| Key             | Type                     | Default | Description                                                     |
| --------------- | ------------------------ | ------- | --------------------------------------------------------------- |
| `ledgerEnabled` | boolean                  | `false` | Append one JSONL usage record per model call. User config only. |
| `ledgerPath`    | non-empty string \| null | `null`  | Ledger file path. `null` uses the user config directory.        |
| `prices`        | object                   | `{}`    | Per-model prices in USD per million tokens.                     |

Each `prices` entry is keyed by `provider/model` (or a bare model id) and overrides curated and models.dev rates. Without a matching entry, rates come from curated overrides and then the exact provider's models.dev catalog row; a model never borrows rates from another provider. Each entry accepts these rates:

| Key          | Type        | Default | Description                            |
| ------------ | ----------- | ------- | -------------------------------------- |
| `input`      | number >= 0 | `0`     | Price per million input tokens.        |
| `output`     | number >= 0 | `0`     | Price per million output tokens.       |
| `cacheRead`  | number >= 0 | `0`     | Price per million cached input tokens. |
| `cacheWrite` | number >= 0 | `0`     | Price per million cache-write tokens.  |

Usage records contain counts and attribution, never prompt or tool text.
Each record includes the resolved prompt-cache profile summary (`cacheProfile`):
`markers`, `sessionHeader`, `sessionKey`, `ttl`, and `ttlMs`, omitting unset
fields. `cachedContent` and `warming` are not recorded in the ledger.
`sessionHeader` and `sessionKey` appear only when a non-empty session
affinity value was actually sent. Gemini's adapter profile applies only
`cachedContent`, `ttl`, and `warming`. Model-call records also
carry a `cacheMiss` reason with detail when the prefix changed: `first-request`,
`model-switch`, `options-changed`, `tools-changed`, `system-changed`,
`compaction`, `history-rewritten`, `idle-ttl`, or `provider-eviction`.
Attribution fingerprints the model, cache-relevant request options and variant,
tool definitions, system prompt, and provider-bound messages, and runs only
while the ledger is enabled and the provider reports cache counters; a response
without `cacheRead`/`cacheWrite` records `cacheProfile` but no `cacheMiss` and
does no fingerprint hashing. Summary records carry `cacheProfile` and
`compacted: true`. Monetary fields appear only for models with configured
prices.

## `telemetry`

Product usage telemetry. On by default; see [Telemetry](./telemetry.md) for the full field list and opt-outs. User config only: a project config `telemetry` key is ignored with a warning.

| Key        | Type               | Default | Description                                                                                                        |
| ---------- | ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `enabled`  | boolean            | `true`  | Send usage events. `DO_NOT_TRACK=1` and `ATOM_LITE_TELEMETRY=0` override it.                                       |
| `endpoint` | URL string \| null | `null`  | `null` uses the built-in endpoint. `ATOM_LITE_TELEMETRY_ENDPOINT` overrides it. HTTPS required except on loopback. |

## `sessions`

`enabled` and `retentionDays` are user config only: a project config value is ignored with a warning, so opening a repository can never disable persistence or delete saved conversations. `treeFilterMode` and `branchSummarySkipPrompt` remain readable from project config.

| Key                       | Type                                                                | Default     | Description                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                 | boolean                                                             | `true`      | Persist sessions as JSONL. User config only.                                                                                                                      |
| `retentionDays`           | positive integer \| null                                            | `null`      | Delete sessions older than this. `null` keeps everything. User config only.                                                                                       |
| `treeFilterMode`          | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter for the `/tree` selector. Changing the filter in the selector writes the new mode to your user config. See [Commands](./commands.md#session-tree). |
| `branchSummarySkipPrompt` | boolean                                                             | `false`     | Skip the branch-summary prompt when you navigate the session tree. `true` navigates with no summary; `false` asks on each navigation.                             |

A session is written on its first message. Creating a session and quitting
without sending one leaves no JSONL file behind.

While a session is open, a sibling `<sessionId>.jsonl.lock` file records the
owning process. The terminal and `atom-lite --serve` both take this lock, so
the same session cannot be driven from two places at once; the refusal names
the holder. A lock left behind by a killed process is reclaimed automatically.

## `ui`

`ui` is user-owned. Project config may include the section, but it is ignored.

| Key                  | Type                         | Default     | Description                                                                                                                                                                                                                                                |
| -------------------- | ---------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`              | string                       | `"nord"`    | A built-in theme name or `auto`. Persisted by `/theme`. See [Themes](#themes).                                                                                                                                                                             |
| `mouse`              | boolean                      | `true`      | Capture mouse events for wheel scrolling and click-to-focus in interactive TTY sessions.                                                                                                                                                                   |
| `vimMode`            | boolean                      | `false`     | Reserved for the optional modal editor.                                                                                                                                                                                                                    |
| `showThinking`       | boolean                      | `true`      | Initial thinking display; `/thinking` toggles it for the session.                                                                                                                                                                                          |
| `startupSummary`     | string                       | `"compact"` | Startup listing of loaded context files, skills, prompts, extensions, and MCP servers: `compact` (one-line sections), `expanded` (scope-grouped paths), or `off` (hidden; extension issues still shown). `Ctrl+O` expands/collapses alongside tool output. |
| `startupTips`        | boolean                      | `true`      | Show a random one-line feature tip beside the startup banner. Set to `false` to hide it.                                                                                                                                                                   |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"`    | Action for two `Escape` presses in quick succession on an empty editor: `tree` opens `/tree`, `fork` opens the `/fork` picker, and `none` disables the gesture. See [Commands](./commands.md#session-tree).                                                |
| `updateCheck`        | boolean                      | `true`      | Check npm once per day for a newer release and show a hint beside the startup banner. `/update` still works when off. `ATOM_LITE_NO_UPDATE_CHECK=1` disables it too.                                                                                       |
| `attention`          | object                       | see below   | Turn-completion alerts in the interactive terminal. User config only. See [Turn-completion alerts](#turn-completion-alerts).                                                                                                                               |

`auto` uses the terminal's colour-scheme report when available, then
`COLORFGBG`, then falls back to `dark`. `--no-color` and a non-empty `NO_COLOR`
environment variable force the `ansi` theme. The transcript, status line,
banner, and pickers read semantic tokens rather than hardcoded escapes.

### Turn-completion alerts

`ui.attention` controls desktop notifications and an audible chime when an
interactive turn finishes while the terminal is unfocused. `ui` is user-owned,
so project config cannot change these settings. Values are read once at startup.

| Key             | Type    | Default | Description                                                                                                            |
| --------------- | ------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `notifications` | boolean | `false` | Write a desktop notification through the terminal's OSC protocol when a turn finishes while the terminal is unfocused. |
| `sound`         | boolean | `false` | Play a short two-tone chime when a turn finishes while the terminal is unfocused.                                      |
| `volume`        | number  | `0.5`   | Chime volume, clamped to the range `0` to `1`. Values above `1` become `1` and negative values become `0`.             |

```json
{
  "ui": {
    "attention": {
      "notifications": true,
      "sound": true,
      "volume": 0.5
    }
  }
}
```

Both alerts fire only when the terminal reports that its window is blurred
(unfocused or minimized). The focus state starts as `unknown` and stays silent
until the terminal sends a focus report, so terminals that do not support
focus reporting receive no alerts. Focus reporting is enabled independently of
`ui.mouse` and disabled when Atom-lite exits. User-cancelled turns (Escape) do
not alert; completed turns, token-budget stops, paused goals, and failures do.
Failures use a short failed-state message. Notifications contain only the
session title (falling back to `Atom-lite`) and a short completion body, never
assistant output or workspace paths.

Notifications use OSC 777 (`\x1b]777;notify;title;body\x07`) by default and
OSC 9 for Apple Terminal and iTerm2. Sound is generated in memory and played
with a detached native player (`paplay` or `aplay` on Linux, `afplay` on macOS,
PowerShell `SoundPlayer` on Windows), falling back to the terminal bell when no
player is available. In tmux, enable focus reporting and OSC passthrough in your
tmux config, for example:

```tmux
set -g focus-events on
set -g allow-passthrough on
```

Manual verification: in a terminal with focus reporting, set
`ui.attention.notifications` and/or `ui.attention.sound` to `true`, start
`atom-lite`, submit a turn, switch to another window or minimize the terminal,
and wait for the turn to finish. Returning focus before the turn ends should
suppress both alerts.

### Themes

The default theme is `nord`. The built-in themes are:

| Mode      | Themes                                                                                                                                                                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dark      | `dark`, `dracula`, `monokai`, `nord`, `tokyo-night`, `catppuccin-mocha`, `gruvbox-dark`, `rose-pine`, `kanagawa`, `everforest-dark`, `one-dark`, `high-contrast-dark`, `ayu-dark`, `github-dark`, `night-owl`, `material-dark`, `zenburn`, `flexoki-dark`, `synthwave-84`, `solarized-dark` |
| Light     | `light`, `solarized`, `catppuccin-latte`, `gruvbox-light`, `github-light`, `rose-pine-dawn`, `one-light`, `high-contrast-light`, `ayu-light`, `material-light`, `flexoki-light`, `papercolor-light`, `min-light`, `nord-light`, `vitesse-light`                                             |
| No colour | `ansi`                                                                                                                                                                                                                                                                                      |

A theme definition is one file in `src/cli/themes/` registered in
`src/cli/themes/index.ts`. The registry drives the `/theme` picker, `/theme`
validation, the command palette, theme resolution, and the web theme mapping.
The picker, command list, and web mapping need no changes when you add a theme.

### Web surface

`atom-lite --serve [port]` uses the same configuration. The configured theme
seeds the browser: themes with a light mode, plus `ansi` and a forced no-colour
run, give the light web mode; dark themes give the dark web mode. The Settings
gear holds a System/Light/Dark mode control and a 23-family theme picker (each
theme has a light and dark appearance, covering all 36 TUI theme names). Both
choices are stored in browser `localStorage` without changing the config. The
web
server inherits the session settings above and takes the same per-session lock
as the terminal. Files attached from the composer are written under
`<workspace>/.atom-lite/attachments/<session>/` so the agent's tools can read
them; they are not uploaded anywhere.

## Recovery

Automatic pre-mutation checkpoints are not part of the product; use git for undo and review, and `/diff` for working-tree changes.

- `/diff [--stat] [path]` — show workspace changes against git `HEAD` (added,
  modified, and untracked files). Requires a git repository.

Legacy checkpoint data on disk is no longer used. Orphaned capture
directories (left by terminated workers) are purged automatically at every
startup; the rest can be removed with:

```sh
rm -rf ~/.config/atom-lite/checkpoints
```

## `keybindings`

Keyboard shortcut overrides. All fields are nullable; set a field to `null` to disable its shortcut.

| Key                | Type           | Default       | Description                                                  |
| ------------------ | -------------- | ------------- | ------------------------------------------------------------ |
| `jumpBottom`       | string or null | `"ctrl+b"`    | Jump to bottom.                                              |
| `newSession`       | string or null | `"ctrl+n"`    | Start a new session.                                         |
| `searchSessions`   | string or null | `"ctrl+f"`    | Search sessions.                                             |
| `scrollUp`         | string or null | `"ctrl+up"`   | Scroll up.                                                   |
| `scrollDown`       | string or null | `"ctrl+down"` | Scroll down.                                                 |
| `toggleThinking`   | string or null | `"ctrl+t"`    | Toggle thinking display.                                     |
| `cycleVariant`     | string or null | `null`        | Cycle to the next variant of the current model.              |
| `cycleThinking`    | string or null | `null`        | Legacy alias for `cycleVariant`.                             |
| `toggleGoalPanel`  | string or null | `"ctrl+j"`    | Toggle the goal panel.                                       |
| `pasteImage`       | string or null | `"ctrl+v"`    | Paste a clipboard image or file into the TUI composer.       |
| `backgroundShell`  | string or null | `"alt+b"`     | Move the running foreground shell command to the background. |
| `inputHistoryUp`   | string or null | `"up"`        | Previous input history.                                      |
| `inputHistoryDown` | string or null | `"down"`      | Next input history.                                          |

### Editor keybindings (fixed)

The prompt editor always supports: `ctrl+backspace` deletes the word left of
the cursor, `ctrl+shift+backspace` deletes to the start of the current line,
`alt+d` deletes the current line (a fast second `alt+d` clears the whole
prompt), and `alt+delete` deletes the word right of the cursor. Terminals
without Kitty keyboard-protocol support use the legacy defaults `ctrl+w` /
`alt+backspace` (word left) and `ctrl+u` (line start) instead.

## `mcpServers`

User-owned only. Project config entries are ignored with a warning
(`ignoring mcpServers from project config; MCP servers are user-config only`).
Each entry declares one MCP server: a local stdio server with `command`, or a
remote Streamable HTTP server with `url`. Exactly one of the two is required;
an entry with both or neither is rejected.

| Key                | Type                                                     | Default                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`          | string                                                   | one of `command`/`url` | Executable to launch (local stdio server).                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `args`             | string[]                                                 | `[]`                   | Arguments passed to the command.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `env`              | object                                                   | `{}`                   | Environment variables added to the minimal inherited set.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `cwd`              | string                                                   | process cwd            | Working directory for the server.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `url`              | string                                                   | one of `command`/`url` | Absolute `http(s)` URL of a remote Streamable HTTP MCP server. URLs with embedded credentials are rejected.                                                                                                                                                                                                                                                                                                                                                                |
| `headers`          | object                                                   | `{}`                   | HTTP headers sent to a remote server (for example `Authorization: Bearer …`). Never forwarded to a different origin on redirect.                                                                                                                                                                                                                                                                                                                                           |
| `oauth`            | object \| `false`                                        | enabled                | OAuth settings for a remote server; omit to use OAuth, set `false` for header-only auth. See [Remote servers and OAuth](#remote-servers-and-oauth).                                                                                                                                                                                                                                                                                                                        |
| `protocol`         | `"legacy"` \| `"auto"` \| `"2026-07-28"`                 | `"auto"`               | Protocol negotiation: `legacy` uses the initialize handshake through `2025-11-25` and never probes the modern revision; `auto` negotiates `2026-07-28` when offered and otherwise falls back to legacy; `"2026-07-28"` requires that revision and fails clearly otherwise.                                                                                                                                                                                                 |
| `enabled`          | boolean                                                  | `true`                 | Whether the server may be connected.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `disable`          | boolean                                                  | unset                  | Opt out. `true` disables the server and overrides `enabled`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `disabled`         | boolean                                                  | unset                  | Legacy spelling of `disable`; accepted for compatibility.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `requiresApproval` | boolean                                                  | `false`                | Route every tool call through approval.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `startupTimeoutMs` | number                                                   | `10000`                | Handshake timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `callTimeoutMs`    | number                                                   | `60000`                | Per-call timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `codemode`         | boolean                                                  | `true`                 | Legacy toggle used only when `exposure` is omitted: `true` is equivalent to `exposure: "codemode"` and `false` is equivalent to `exposure: "direct"`. When `exposure` is set it wins and this field has no effect.                                                                                                                                                                                                                                                         |
| `exposure`         | `"direct"` \| `"codemode"` \| `"deferred"` \| `"hidden"` | `"codemode"`           | Default exposure for the server's tools; see [Exposure](./extensions.md#exposure) for the full surface table. `direct` tools are declared in `direct` mode; `deferred` tools stay hidden until loaded by `tool_search` and are searchable and script-callable; `codemode` tools are callable from scripts and searchable; `hidden` tools are never reachable by the model. Explicit `exposure` wins over `codemode`; when both are set and disagree, a warning is emitted. |
| `toolExposure`     | object                                                   | `{}`                   | Per-tool exposure overrides keyed by remote tool name or a `*` wildcard pattern. Exact names win; otherwise the first matching wildcard pattern in declaration order wins (`*` matches any substring); unmatched tools use the server exposure.                                                                                                                                                                                                                            |
| `description`      | string                                                   | unset                  | Server description shown to the model and used for search. Falls back to the first line of the server's MCP `initialize` instructions when connected.                                                                                                                                                                                                                                                                                                                      |

`disable` and `disabled` are aliases. When present, either one overrides `enabled`; use one spelling only. `/mcp` writes `disable` and removes `disabled` from the entry when you toggle a server.

Exposure resolution: an explicit `exposure` on the server wins. When it is omitted,
`codemode: false` maps to `direct` and the default maps to `codemode`. If both
`exposure` and `codemode` are explicitly set and disagree, `exposure` wins and a
warning is emitted:
`mcpServers.<name>: both codemode and exposure are set; using exposure "<exposure>"`.
Each tool then resolves its own exposure: an exact `toolExposure` key wins, else the
first matching wildcard pattern in declaration order, else the server exposure.

Server processes inherit a minimal environment (`PATH`, `HOME`, `USER`, `LANG`,
`LC_*`, `TMPDIR`, and platform equivalents) plus declared `env`. Provider API
keys are not inherited unless declared. Tools appear as `mcp__<server>__<tool>`.

A local example:

```json
{
  "mcpServers": {
    "docs": { "command": "node", "args": ["docs-server.js"] }
  }
}
```

### Remote servers and OAuth

A remote example with header authentication:

```json
{
  "mcpServers": {
    "hosted": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "X-Api-Key": "…" },
      "oauth": false
    }
  }
}
```

When `oauth` is omitted, remote servers authenticate with OAuth: Atom-lite
discovers the authorization server from the protected-resource metadata, uses
PKCE, opens the sign-in URL in your browser, and accepts the callback on a
loopback listener. Over SSH or in a container you can instead run
`/mcp auth <server>` headlessly and paste the callback URL. Optional `oauth`
fields: `clientId`, `clientSecret`, `scope`, `callbackPort`, `redirectUri`, and
`authorizationServerMetadataUrl`. Without a configured `clientId`, Atom-lite
uses Client ID Metadata Documents when supported, then dynamic registration.

Tokens, refresh tokens, and client registration data live in
`credentials.json` (mode `0600`) under the `mcpOAuth` section, keyed by server
name — never in config, session files, or logs. Access tokens refresh
automatically before expiry. A server that needs sign-in shows the `needs auth`
state; run `/mcp auth <server>` to sign in and `/mcp logout <server>` to remove
its stored credentials. Disabling a server keeps its credentials; only logout
removes them.

When a remote server's effective exposure is `codemode` (the default) and its
URL has no `codemode` query parameter, Atom-lite appends `codemode=false` so
the server returns raw tools for Atom-lite's own Code Mode instead of nesting
two Code Modes. Loopback URLs are never rewritten. If the server rejects the
parameter with HTTP 400 or 404, Atom-lite retries the configured URL once. Set
`exposure: "direct"` or `codemode: false` to opt out entirely.

### Capabilities beyond tools

- **Instructions.** A server's full `initialize.instructions` are injected
  into the model context in an `<mcp_instructions>` block whenever the server
  has a reachable tool, with the `tools.mcp.<server>.<tool>` path hint for
  Code Mode servers. The configured `description` still wins for status and
  search; instructions are only its fallback.
- **Results.** Text is returned verbatim, `structuredContent` is preserved
  (and is the value a Code Mode inner call returns), images surface as image
  content, text resources inline, and binary or audio payloads are saved to
  files under the system temp directory and reported by path. `isError`
  results fail the call naming the server and tool. Oversized text is capped
  at `runtime.maxToolOutputBytes` with an explicit truncation notice.
- **Resources.** `list_mcp_resources({ server? })` and
  `read_mcp_resource({ server, uri })` expose servers that advertise the
  resources capability. They are read-only and follow the usual exposure,
  disabled-tool, persona, and plan-mode gates.
- **Prompts.** Each advertised prompt becomes a slash command
  `/<server>:<prompt>`. Arguments fill in declared order (quote values with
  spaces, for example `/docs:greet "Ada Lovelace" !`), and the prompt's text
  starts a normal turn. Names that collide with existing commands are skipped
  with a warning.
- **Elicitation and roots.** Form elicitation is mapped onto the interactive
  question UI (enum fields become choices, arrays of enums multi-select,
  anything else free text); dismissal declines, abort cancels, and
  non-interactive runs decline immediately. URL elicitation shows the URL and
  opens it only after confirmation. `roots/list` returns the active workspace
  directory. Sampling is never advertised and is rejected.

### Lifecycle and status

Server states are `disabled`, `idle`, `connecting`, `needs auth`, `ready`,
`failed`, and `closed`; `/mcp`, `/doctor`, and the startup summary report the
transport (`stdio` or `http`), negotiated protocol version, tool count, and
last error. Starting a turn waits at most two seconds for servers still
connecting, then proceeds without them. Transient failures (408, 429, 5xx
except 501, network errors) retry twice with a short backoff; an expired
legacy HTTP session reconnects and retries the call once. An unexpected server
exit clears its tools, resources, and prompts and is reported — the server is
not silently respawned, because replaying a process can repeat side effects.
Use `/mcp reconnect [server]` to retry. `tools/list_changed`,
`resources/list_changed`, and `prompts/list_changed` refresh only the affected
catalog.

## `extensions`

Extension trust settings and installed declarations.

| Key               | Type     | Default | Description                                                                      |
| ----------------- | -------- | ------- | -------------------------------------------------------------------------------- |
| `trustedProjects` | string[] | `[]`    | Absolute project paths whose local extensions may load. User config only.        |
| `deniedProjects`  | string[] | `[]`    | Absolute project paths whose local extensions must never load. User config only. |
| `installed`       | object   | `{}`    | Installed extension declarations, readable from user and project config.         |

Project-local extensions are discovered but disabled until their project is
listed here. User, global, and CLI extensions load without this setting.
Declarations read from project config must declare `scope: "project"`; a
project declaration claiming `scope: "user"` is ignored with a warning and is
never installed, discovered, or loaded as a user extension.

Each `installed` entry is keyed by extension id:

| Key           | Type    | Default  | Description                                            |
| ------------- | ------- | -------- | ------------------------------------------------------ |
| `id`          | string  | required | Extension id, also the installed directory name.       |
| `source`      | string  | required | Original source; the resolved path for local installs. |
| `scope`       | string  | required | `user` or `project`.                                   |
| `enabled`     | boolean | `true`   | Disabled declarations are discovered but never loaded. |
| `pin`         | string  | optional | Pinned version or ref for updateable sources.          |
| `installKind` | string  | required | `local`, `npm`, or `git`.                              |

The `installed` record is strict: an entry with an unknown key or a wrong type
is ignored with a warning. One bad declaration does not drop the trust arrays.
`trustedProjects` and `deniedProjects` are read only from user config.
`installed` merges from project config first and user config second, so a user
declaration with the same id wins. Manage these entries with
`atom-lite extension install`, `remove`, `enable`, and `disable`; see
[Extensions](./extensions.md#install).

## `goal`

Verification budgets and isolation defaults for `/goal` and headless `--goal` runs. See [Goals](./goals.md).

| Key                  | Type                 | Default | Description                                                                               |
| -------------------- | -------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `maxReviewRounds`    | integer (`1..5`)     | `2`     | Maximum independent Tier-2 LLM review rounds per verification episode.                    |
| `maxCheckFixRounds`  | integer (`0..10`)    | `3`     | Maximum deterministic Tier-1 check fix rounds per turn before escalating.                 |
| `reviewerTimeoutSec` | integer (`15..1800`) | `300`   | Timeout in seconds for one independent reviewer run.                                      |
| `reviewerAllowWeb`   | boolean              | `false` | Expose `websearch` and `webfetch` to the independent goal reviewer (disabled by default). |

## Environment variables

| Variable                | Effect                                                                                                                                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ATOM_LITE_PROVIDER`    | Selects the default provider profile.                                                                                                                                                                                         |
| `ATOM_LITE_PACKAGE_DIR` | Overrides the package directory holding shipped docs.                                                                                                                                                                         |
| `ATOM_LITE_MODE`        | Sets `runtime.mode`.                                                                                                                                                                                                          |
| `ATOM_LITE_PASSWORD`    | Password for `--server URL` connections, required for `atom-lite serve --stdio`, and optional override for foreground `atom-lite serve`. Stripped from the server environment before tools, extensions, or MCP servers spawn. |
| `ATOM_LITE_STANDALONE`  | When set to `1`, bypasses the managed background service and launches a private ephemeral `serve --stdio` server (equivalent to `--standalone`).                                                                              |
| `ATOM_LITE_SURFACE`     | Internal telemetry surface label (`cli` or `headless`) passed to `serve --stdio`; stripped from the server environment at startup and reserved against `atom-lite service set env`.                                           |
| `NO_COLOR`              | Forces the no-colour (`ansi`) theme when non-empty.                                                                                                                                                                           |
| `COLORFGBG`             | Falls back to this value to detect a light or dark background.                                                                                                                                                                |
| Any name in `apiKeyEnv` | Supplies that provider's API key.                                                                                                                                                                                             |

## `lsp`

Optional, off by default. When enabled, Atom-lite lazily spawns language servers
per workspace root and exposes `lsp_diagnostics`, `lsp_definition`,
`lsp_references`, and `lsp_symbols` tools. Built-in presets activate
automatically when their server binary is installed (TypeScript/JavaScript,
Python via pyright, Go, Rust).

| Key       | Type    | Default | Description                                                               |
| --------- | ------- | ------- | ------------------------------------------------------------------------- |
| `enabled` | boolean | `false` | Turn LSP on. `/lsp` toggles this value and writes it to your user config. |
| `servers` | object  | `{}`    | Custom or override server definitions (same fields as below).             |

Each entry in `servers`:

| Key              | Type     | Default  | Description                                                      |
| ---------------- | -------- | -------- | ---------------------------------------------------------------- |
| `command`        | string   | required | Executable to launch.                                            |
| `args`           | string[] | `[]`     | Arguments (for example `["--stdio"]`).                           |
| `extensions`     | string[] | `[]`     | File extensions handled by this server.                          |
| `rootMarkers`    | string[] | `[]`     | Files that identify a project root (for example `package.json`). |
| `initialization` | object   | `{}`     | LSP `initializationOptions`.                                     |
| `disabled`       | boolean  | `false`  | Disable a built-in preset by id (for example `typescript`).      |

To enable LSP, set in user config:

```json
{ "lsp": { "enabled": true } }
```

Then install at least one language server, for example:

```bash
npm install -g typescript-language-server typescript
```

LSP tools appear only when LSP is enabled (`lsp.enabled` or `/lsp`). No server is
started until a relevant file is touched. `/lsp` toggles LSP during a session,
saves `lsp.enabled` to your user config, and applies from the next turn; disabling
shuts down running language servers.

## Example

```json
{
  "defaultProvider": "kilo",
  "providers": {
    "kilo": {
      "type": "openai-compatible",
      "baseUrl": "https://api.kilo.ai/api/gateway",
      "model": "kilo-auto/free",
      "apiKeyEnv": null
    },
    "ollama": {
      "type": "ollama",
      "baseUrl": "http://127.0.0.1:11434",
      "model": "qwen2.5-coder:7b",
      "contextWindow": 131072,
      "keepAlive": "30m"
    },
    "gemini": {
      "type": "gemini",
      "model": "gemini-2.0-flash",
      "apiKeyEnv": "GEMINI_API_KEY"
    }
  },
  "runtime": {
    "mode": "plan",
    "bashConcurrency": "parallel",
    "maxParallelToolCalls": 10
  },
  "context": {
    "compactAtPercent": 85,
    "reserveOutputTokens": 4096
  },
  "sessions": {
    "enabled": true,
    "retentionDays": 30
  },
  "ui": {
    "theme": "auto"
  }
}
```

Project config can be a smaller subset; defaults fill the rest:

```json
{
  "runtime": {
    "maxToolOutputBytes": 50000
  },
  "context": {
    "maxProjectInstructionBytes": 60000
  }
}
```
