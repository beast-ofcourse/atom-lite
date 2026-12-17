# 0028: Opt-out usage telemetry

Status: Accepted
Date: 2026-12-17

## Context

Maintainers had no evidence of which versions, platforms, tools, or failure modes matter, so releases and support were guesswork. Atom-lite is local-first and users run it against private code, which rules out anything that could carry content off the machine.

## Decision

- **Default-on with opt-out**, reversed from the earlier "no telemetry" positioning on the safety page. Data quality needs the default; every opt-out path (user config, `/telemetry off`, `ATOM_LITE_TELEMETRY`, `DO_NOT_TRACK`) is one step, documented, and verifiable with `/telemetry preview`.
- **No content, ever.** The schema has no free-text field: enums, booleans, and buckets only. Tool and command names are allowlisted built-ins; anything user-defined collapses to `other`.
- **Active installs, not active users.** No accounts exist, so the metric is distinct hashed install ids over a window.
- **Pseudonymous, not anonymous.** The install id links events over time; docs say so, and reset plus server-side erasure are shipped.
- **D1-only on Cloudflare's free plan.** Analytics Engine was dropped: same 100k/day free order, double the retention work. Hitting a ceiling is a $5/mo upgrade, not a redesign.
- **User config only.** A repository cannot enable telemetry or redirect the endpoint.

## Consequences

The dataset is an unauthenticated, spam-pollutable sample: it informs prioritization only and never authorization or billing. Free-tier budgets make it lossy under load. The endpoint is unauthenticated, so validation, caps, and edge rate limiting carry the abuse story. The safety page, README, and docs now state the telemetry plainly; reverting the default remains a one-line config change.
