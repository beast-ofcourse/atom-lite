# Providers

A provider profile names an endpoint, a model, and a credential source.

```jsonc title="~/.config/atom-lite/config.json"
{
  "defaultProvider": "ollama",
  "providers": {
    "ollama": {
      "type": "ollama",
      "baseUrl": "http://127.0.0.1:11434",
      "model": "qwen2.5-coder:7b",
      "contextWindow": 131072,
      "keepAlive": "30m",
    },
  },
}
```

## Adapters

| `type`              | Adapter                   | Use with                                                                                                                                                                          |
| ------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai-compatible` | `OpenAICompatibleAdapter` | LM Studio, llama.cpp, Kilo, FreeAI, Freepi, Token Harbor, Requesty, AIHubMix, Pollinations, OpenAI, Anthropic, OpenRouter, Groq, Mistral, xAI, Z.ai, Cloudflare Workers AI, SubQ. |
| `ollama`            | `OllamaAdapter`           | Native Ollama chat API.                                                                                                                                                           |
| `gemini`            | `GeminiAdapter`           | Official Gemini API.                                                                                                                                                              |

Every profile requires `type` and `model`. `baseUrl` defaults per adapter. A profile can also set `headers`, `options`, `think`, `keepAlive`, `cache`, and `contextWindow`. See [Config](./config.md#providersname) for the full field table.

## models.dev catalog

Atom-lite loads the [models.dev](https://models.dev) catalog (`/api.json`) and derives a provider for every entry that publishes an OpenAI-compatible or Anthropic API shape and a valid HTTPS (or loopback HTTP) `api` URL. The curated presets in `src/providers/catalog.ts` take precedence for their slugs; catalog providers fill the rest, sorted by id. Each derived provider uses the catalog's `name`, `api`, `env` key variable, and chat models.

The catalog is cached in the user cache directory for 24 hours and falls back to the bundled `@opencode-ai/models` snapshot when offline. Model facts resolve per field with this priority: explicit config, live `/models` metadata, curated presets and pricing overrides, then models.dev, then defaults with no cost estimate.

Use any catalog provider by id:

```bash
export GROQ_API_KEY="..."
atom-lite --provider groq
```

Or pick it from `/provider`. Pricing for `/usage` resolves from `usage.prices` in config first, then curated overrides in `src/usage/pricing-overrides.json`, then the exact provider's models.dev rates; a model never borrows rates from another provider. Provider-reported per-response costs (for example OpenRouter's `usage.cost`) take precedence over table rates.

`/usage` shows the session total, cache hit rate, cost, per-provider/model rows, and live quota when the provider exposes an endpoint. Providers without a quota endpoint print `no usage endpoint`.

## Default provider

The built-in `kilo` profile points at `https://api.kilo.ai/api/gateway` with `kilo-auto/free`. It needs no key and is rate-limited for anonymous use. Override for one run:

```bash
atom-lite --provider ollama
atom-lite --model gemini-2.0-flash
atom-lite --provider openai --model gpt-4o-mini
```

## FreeAI

The built-in `freeai` preset points at `https://www.freeai.com/api/v1` with `auto/coding:free`. The model costs nothing, but the API requires a token: create one at [https://www.freeai.com/settings/api](https://www.freeai.com/settings/api), then set `FREEAI_API_KEY` or pick FreeAI in `/provider` and paste the token when prompted.

```bash
export FREEAI_API_KEY="your-token"
atom-lite --provider freeai
```

FreeAI routes `auto/coding:free` among free models with capacity, so the answering model can change between requests. The context window comes from the live `/models` metadata when FreeAI reports one.

## Freepi

The built-in `freepi` preset points at `https://inference.freepi.ai/v1` with `deepseek-v4.1-flash`. Create an API key at [https://freepi.ai/dashboard/api](https://freepi.ai/dashboard/api) (sign up on the Freepi site first if you have no account), then pick Freepi in `/provider` and paste the key when prompted, or set the environment variable:

```bash
export FREEPI_API_KEY="your-key"
atom-lite --provider freepi
```

> **Note:** Freepi is ad-supported. On the first turn of a session it asks you to reply `I agree` to its Terms and Privacy Policy before it answers or runs tools. Freepi states it may store prompts, code, and tool outputs for advertising and training, and may sell or license that data. Reply in chat only when you accept those terms.

## Token Harbor

The built-in `tokenharbor` preset points at `https://tokenharbor.ai/v1` with `deepseek-v4.1-flash:free`. Create a Universal Key at [https://tokenharbor.ai/dashboard/api-keys](https://tokenharbor.ai/dashboard/api-keys), then set `TOKENHARBOR_API_KEY` or pick Token Harbor in `/provider` and paste the key when prompted:

```bash
export TOKENHARBOR_API_KEY="your-key"
atom-lite --provider tokenharbor
```

Token Harbor is a gateway over many model providers. Model IDs ending in `:free` use the free tier and never charge your balance; `/model` lists the rest of the catalog after live discovery.

## SubQ

The built-in `subq` preset points at `https://api.subq.ai/v1` with `subq-savant-1.4`, the long-context model that reads up to 4M tokens. Create an API key in the [SubQ console](https://console.subq.ai), then set `SUBQ_API_KEY` or pick SubQ in `/provider` and paste the key when prompted:

```bash
export SUBQ_API_KEY="your-key"
atom-lite --provider subq
```

SubQ also serves `subq-snap-1.3` for fast structured decisions. Savant always reasons: select `low`, `high`, or `max` effort with `/effort`.

## Z.ai

The built-in `zai` preset points at `https://api.z.ai/api/paas/v4` with `glm-4.7-flash`. Create an API key at [https://z.ai/manage-apikey/apikey-list](https://z.ai/manage-apikey/apikey-list), then set `ZAI_API_KEY` or pick Z.ai in `/provider` and paste the key when prompted:

```bash
export ZAI_API_KEY="your-key"
atom-lite --provider zai
```

`glm-4.7-flash`, `glm-4.5-flash`, and `glm-4.6v-flash` are free. Effort levels (`low`, `high`, `max`) apply to GLM-5.2 and newer; the free Flash models reason by default without an effort control.

## Cloudflare Workers AI

The built-in `cloudflare` preset points at the Workers AI OpenAI-compatible endpoint, whose URL contains your account id. Export both values before connecting:

```bash
export CLOUDFLARE_ACCOUNT_ID="your-account-id"
export CLOUDFLARE_API_TOKEN="your-token"
atom-lite --provider cloudflare
```

Create an API token with Workers AI access at [https://dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens). The default model is `@cf/openai/gpt-oss-120b`; the free allowance is 10,000 neurons per day. The `${CLOUDFLARE_ACCOUNT_ID}` placeholder in the preset base URL is expanded from the environment when the profile is created.

## Requesty

The built-in `requesty` preset points at `https://router.requesty.ai/v1` with `nvidia/nemotron-3-ultra-550b-a55b`. Create an API key at [https://app.requesty.ai/api-keys](https://app.requesty.ai/api-keys), then set `REQUESTY_API_KEY` or pick Requesty in `/provider`:

```bash
export REQUESTY_API_KEY="your-key"
atom-lite --provider requesty
```

Free models share a limit of 200 requests per day for new organizations.

## AIHubMix

The built-in `aihubmix` preset points at `https://aihubmix.com/v1` with `coding-glm-5.3-free`. Create an API key at [https://console.aihubmix.com/workspaces/default/keys](https://console.aihubmix.com/workspaces/default/keys), then set `AIHUBMIX_API_KEY` or pick AIHubMix in `/provider`:

```bash
export AIHUBMIX_API_KEY="your-key"
atom-lite --provider aihubmix
```

Free models start with 10 trial calls. A one-time $1 top-up switches the account to daily quotas: 100 requests and 1M tokens per day.

## Pollinations

The built-in `pollinations` preset points at `https://gen.pollinations.ai/v1` with `openai/gpt-5.4-nano`. It works without a key on the anonymous tier; set `POLLINATIONS_API_KEY` from [https://enter.pollinations.ai/keys](https://enter.pollinations.ai/keys) for higher limits:

```bash
export POLLINATIONS_API_KEY="your-key"
atom-lite --provider pollinations
```

## Interactive setup

`/provider` lists built-in providers. Selecting a hosted provider prompts for an API key with hidden input, validates it, and stores it in `~/.config/atom-lite/credentials.json` with `0600` permissions. `/model` opens a picker over every configured provider's models. The web UI offers the same flow from its `/provider` overlay.

```text
/provider openai
/model openai/gpt-4o-mini
```

The selected provider and model persist to user config.

## Model capabilities

Atom-lite resolves one capability object per provider profile and model. It
carries the context window, output limit, reasoning support, and the exact
variants the model accepts. The TUI, the web surface, and the web protocol read
the same result, so both surfaces show the same numbers and choices.

Atom-lite uses the `@opencode-ai/models` typed client for
[models.dev](https://models.dev): its bundled snapshot covers offline startup
and its client refreshes the catalog live, every five minutes with a
four-second timeout, cached in memory. A failed refresh keeps the last known
catalog, and startup never waits on the network.
When the catalog has no entry, Atom-lite probes the provider's own `/models`
metadata. A profile the catalog does not list, such as a named
`openai-compatible` proxy, still resolves a model id the catalog knows: Atom-lite
matches the id across providers, takes reasoning and limits from the canonical
model record, and takes effort options from the first provider that publishes
them. Explicit config overrides win over both. Image, video, embedding, and
transcription models are excluded from the chat model list.

## Credentials

Lookup order for a profile:

1. The environment variable named by `apiKeyEnv`.
2. The stored credential in `credentials.json`.
3. Inline `apiKey`.

Prefer `apiKeyEnv` or the credentials file over inline keys. Never put secrets in project config or commit them. See [Safety](./safety.md).

## Context window

The footer and compaction budget resolve the model window from the first source
that reports one:

1. `modelOverrides.<provider>/<model>.contextWindow`.
2. `providers.<name>.contextWindow`.
3. Live provider metadata from the adapter's `/models` probe, when the endpoint
   reports a positive window.
4. The models.dev catalog: the refreshed catalog, then the bundled offline
   snapshot, then a model id match under another provider, then the built-in
   seed.
5. A built-in table of known model families.

Live provider metadata **is** consulted for the window. For a local or custom
model the catalog does not know, the provider probe supplies the real number;
set `contextWindow` only when you need to correct it. When no source reports a
window, the context meter shows `0` instead of a fabricated number. The window
is fixed for the session; when a request exceeds it, compaction handles the
overflow instead of raising the window.

The footer shows context occupancy as a percentage of the window with an
auto-compaction indicator. The percentage turns yellow above 70% and red above
90%. After compaction the occupancy resets to `0` until the next model
response supplies real usage. Cumulative input, output, cache, and cost totals
appear on the same line. The web context meter uses the same resolved window and
the same `0` placeholder presentation. See [Web UI](./web.md).

## Prompt caching

Every request re-sends the conversation, so providers cache the longest leading
run of a request that matches an earlier one. Atom-lite keeps that run stable:
volatile state sits at the tail, the tool-result trim advances in batches, the
`goal` tool stays advertised for the session, and compaction and warming reuse
the conversation prefix. See [Sessions](./sessions.md#provider-context).

Cache settings resolve field by field: per-model
`providers.<name>.models.<model>.cache` over per-provider
`providers.<name>.cache` over built-in host and model-family defaults. Unknown
and local hosts get nothing automatically. What each adapter does:

| Adapter (`type`)                                | Automatic cache controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Configured cache controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenAICompatibleAdapter` (`openai-compatible`) | Per host and model from the built-in table: `prompt_cache_key` on OpenAI (`api.openai.com`, `*.openai.com`), Moonshot (`api.moonshot.ai`, `api.moonshot.cn`), Fireworks, Azure OpenAI (`*.openai.azure.com`), DigitalOcean, Cerebras, DeepInfra, Meta, Mistral, the audited catalog hosts (`api.abliteration.ai`, `aihubmix.com`, `api.anyapi.ai`, `api.auriko.ai`, `api.edenai.run`, `api.jalapeno-cloud.ai`, `api.llama.com`, `api.morphllm.com`, `api.lkeap.cloud.tencent.com`, `api.upstage.ai`, `api.venice.ai`), and Snowflake Cortex (`*.snowflakecomputing.com`, which also gets `anthropic` markers for Claude models); `X-Session-Id` and `prompt_cache_key` on OpenRouter, with `anthropic` markers for `anthropic/*`, `alibaba` for `qwen/*` and `alibaba/qwen*`, and none otherwise; `anthropic` markers on `api.anthropic.com` and on Claude models at Databricks; `x-grok-conv-id` on `api.x.ai`; `x-session-affinity` on `ai-gateway.vercel.sh`. Local and unknown hosts get nothing. | `sessionHeader`, `sessionKey`, `markers` (`"none"`, `"anthropic"`, `"alibaba"`), and `ttl` under provider or per-model `cache`. Markers mark the last tool, the first and last leading system message, and the last cacheable conversation message, capped at four; `"alibaba"` skips tool markers; markers dropped beyond the cap are warned. `ttl` rides placed markers; when none are placed, OpenAI hosts get `prompt_cache_retention` for `24h` or `prompt_cache_options.ttl` otherwise, and other hosts get no request-level field. `cache.warming` overrides `context.warming`. |
| `GeminiAdapter` (`gemini`)                      | Implicit caching of the stable prefix; no built-in host profile for `generativelanguage.googleapis.com`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `cachedContent` is sent as `body.cachedContent` on every request; `ttl` resolves the cache lifetime exposed to warming and background-summary freshness. Session affinity and inline markers are not applied, and the exposed `cacheProfile` contains only `cachedContent`, `ttl`, and `warming`.                                                                                                                                                                                                                                                                                      |
| `OllamaAdapter` (`ollama`)                      | Nothing: the local server manages its own cache.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | None: `cache` settings are not passed to this adapter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The session affinity value is the conversation's root session id: the parent
session for a subagent, the source session for a fork or clone, otherwise the
session id. It is trimmed, clamped to 64 Unicode code points, and sent on every
call of the conversation, including summaries, native compaction, and warming
pings. Session affinity is applied only by `OpenAICompatibleAdapter`; Gemini and
Ollama never send a session header or body key.

Configure per provider with `cache` under the profile, or per model with
`providers.<name>.models.<model>.cache`. See
[Config](./config.md#prompt-cache) for every field and the exact host table, and
[Sessions](./sessions.md#provider-context) for the prefix rules and warming
lifecycle. Two numbers are reported: `R`/`W` are cumulative cache read/write
tokens and `CH%` is the cumulative cache-read share,
`cacheRead / (input + cacheRead + cacheWrite)`. The per-turn line and the
last-step value use the same formula for their scope. A single uncached step
does not move `CH%` much, which is why it is a better health signal than one
step's rate.

## Variants

Reasoning models publish the exact variants they accept, and Atom-lite derives
the control from that declaration. The implicit `default` variant uses the
provider's own setting, or the preset's declared default effort when it has
one. Effort models expose their published effort ids;
toggle models expose `none` and `thinking`; token-budget models expose `high`
and `max`, capped below the output limit. A reasoning model that publishes no
option list falls back to the `low`, `medium`, and `high` effort ids. A
non-reasoning model has no variants, so no control or misleading `off` label is
shown.

Use `/variants [id]` to select one, with `/effort` and `/thinking` as aliases.
The status line shows the active variant only when the model has variants. You
can also set `keybindings.cycleThinking` to cycle through them. The choice
applies from the next turn and becomes that model's default. See
[Commands](./commands.md#model) and [Config](./config.md#modelvariants).

Built-in presets declare reasoning defaults for models the catalog does not
know, so every hosted preset offers variants: SubQ Savant exposes `low`,
`high`, and `max` effort with `low` as the default, and other hosted presets
fall back to effort variants. The models.dev catalog still wins for models it
lists, and `modelOverrides` wins over both.
