# Telemetry Worker

Cloudflare Worker + D1 intake service for Atom-lite usage telemetry. It accepts allowlisted, content-free usage events, stores only HMAC-SHA256 hashes of install and session ids, and serves maintainer-only aggregates. Run `npm test` to exercise the handler against the real migration SQL in an in-memory SQLite database; no Cloudflare account or network is needed.

## Endpoints

| Route             | Behavior                                                                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/events` | Batch of at most 50 events and 32 KiB (`413` over). Whole batch rejected with generic `400 {"error":"invalid"}` on any unknown field or value. `204` on success, `503` when D1 fails.                    |
| `POST /v1/delete` | `{schema, installId}`. Hashes the id and deletes that install from every table. `204` whether or not the id existed.                                                                                     |
| `GET /v1/stats`   | Bearer-token aggregates (`Cache-Control: no-store`). `days` accepts `1`, `7`, `30`, or `90` (default `7`); other values return `400`. Distribution cells built from fewer than 5 installs return `"<5"`. |

Supported batch schemas: `[1]`. A daily cron (`0 4 * * *` UTC) prunes `events` older than 90 days, `daily_active` older than 400 days, and `installs` idle for over 24 months, in bounded chunks.

> **Warning:** `/v1/events` is unauthenticated by design, so anyone can post well-formed batches with invented install ids. Read stats as estimates with unknown bias. The dataset must never influence authorization, billing, or per-user decisions.

## Deploy

Run these steps in order. The live deployment (2026-12-17) is below; reproduce it exactly rather than substituting guessed ids or secrets.

```bash
cd infra/telemetry
npm install
npx wrangler login
npx wrangler d1 create atom-lite-telemetry
```

Copy the `database_id` printed by `d1 create` into `wrangler.toml`, replacing the all-zeroes placeholder. Then apply the schema, set secrets, and deploy:

```bash
npx wrangler d1 migrations apply atom-lite-telemetry --remote
npx wrangler secret put TELEMETRY_HASH_KEY
npx wrangler secret put TELEMETRY_STATS_TOKEN
npm run deploy
```

### Current deployment

| Item           | Value                                                                              |
| -------------- | ---------------------------------------------------------------------------------- |
| Worker         | `atom-lite-telemetry` at `https://atom-lite-telemetry.beastcreates46.workers.dev`  |
| D1 database    | `atom-lite-telemetry`, id `b916ee94-ae5f-4c51-9f08-969dc9d5b2f1`                   |
| Cron           | `0 4 * * *` UTC                                                                    |
| Client default | `DEFAULT_TELEMETRY_ENDPOINT` in `src/telemetry/config.ts` points at the Worker URL |

Secrets live only in the Worker (`TELEMETRY_HASH_KEY`, `TELEMETRY_STATS_TOKEN`), never in this repository.

Release check: before a release, confirm the deployed Worker's supported schema matches `src/schema.ts` (`SUPPORTED_SCHEMAS`), `DEFAULT_TELEMETRY_ENDPOINT` in `src/telemetry/config.ts` still points at the deployed Worker, and `docs/telemetry.md` matches the taxonomy.

Generate each secret value locally and enter it at the prompt; never commit a secret or paste one into a tracked file:

```bash
openssl rand -hex 32
```

`TELEMETRY_HASH_KEY` keys the HMAC applied to install and session ids. Rotating it changes every stored hash and breaks historical joins: treat rotation as a migration (rehash or accept a new corpus), never a routine change. `TELEMETRY_STATS_TOKEN` is the `GET /v1/stats` bearer token; the Worker compares token digests, not the raw strings.

Verify the deployment with a throwaway install id, then erase it:

```bash
curl -i -X POST https://<endpoint>/v1/events -H 'content-type: application/json' -d '{"schema":1,"events":[{"name":"install","ts":"2026-12-17T12:00:00.000Z","installId":"<throwaway-uuid>","sessionId":"<throwaway-session-uuid>","app":{"version":"1.0.6","platform":"linux","arch":"x64","nodeMajor":22,"surface":"cli"},"props":{}}]}'
curl -i -X POST https://<endpoint>/v1/delete -H 'content-type: application/json' -d '{"schema":1,"installId":"<throwaway-uuid>"}'
```

## Custom domain and WAF rule

`workers.dev` works for development, but zone WAF rules cannot front it. Before clients ship against the production endpoint, attach the Worker as a route on a custom domain in a zone the project controls, then add the zone rate-limiting rule for the endpoint route there. That step is deferred to deploying on the custom domain (ticket 09); the Worker code needs no change for it. The edge rule absorbs floods without storing anything; this Worker never reads edge request metadata and no table has an IP column, so Atom-lite stores no IP addresses. Cloudflare still processes request metadata transiently to route and secure requests, under Cloudflare's own policies.

## Free-plan budgets

Designed for Workers Free + D1 Free; verify the current limits at deploy time, as they change:

| Budget           | Free-plan limit                    |
| ---------------- | ---------------------------------- |
| Worker requests  | 100,000/day account-wide           |
| Worker CPU       | 10 ms per invocation               |
| Cron triggers    | 5 per account (this Worker uses 1) |
| D1 rows written  | 100,000/day                        |
| D1 rows read     | 5,000,000/day                      |
| D1 database size | 500 MB                             |

When a budget is exhausted the Worker returns `503`, clients queue-drop under their caps, and nobody is billed; those days are simply missing from the dataset. Review dashboard usage at release time. If usage approaches the ceilings, Workers Paid ($5/mo) runs this same code unchanged.

## Local development

```bash
npm install
npm test
npx wrangler d1 migrations apply atom-lite-telemetry --local
npm run dev
```

Tests import the handler directly and run the migration SQL on `node:sqlite`, so they need no network. `wrangler` is a devDependency of this package only; the main package gains no runtime dependency.
