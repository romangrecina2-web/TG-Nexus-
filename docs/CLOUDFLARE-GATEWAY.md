# Cloudflare Gateway (test environment)

Status: staged for validation; this is not yet the production traffic path.

## Resources

- Cloudflare Worker: `tg-nexus-test-gateway`
- Test Worker URL: `https://tg-nexus-test-gateway.tgnexus.workers.dev`
- Test origin: `https://tg-nexus-stars-test.onrender.com`
- Render service: `tg-nexus-stars-test` on branch `stars-test`

## Request flow

The Worker is configured to proxy only the backend paths required by the test bot:
- `/health` and `/health/ready`
- `/telegram/webhook`
- `/api/*`
- `/github/callback`
- the four sandbox asset paths

It applies per-IP route-group rate limits, rejects unsupported methods and paths, adds the server-to-server `X-TG-Nexus-Gateway` header, and does not cache API responses.

The Worker secret binding is named `ORIGIN_GATEWAY_SECRET`. The Render secret variable is named `TG_NEXUS_GATEWAY_SECRET`. They contain the same private value. Never put this value in source control, logs, screenshots, issue reports, or this document.

## Backend guard

The test backend reads:
- `TG_NEXUS_GATEWAY_SECRET`
- `TG_NEXUS_GATEWAY_AUTH_REQUIRED`

When the latter is `true`, the server rejects requests without the matching `X-TG-Nexus-Gateway` header using a timing-safe comparison. The secret must be 32–256 bytes.

The code-level guard and unit test are deployed to the isolated test service. The unit test checks that a missing or incorrect secret returns 403, while the correct secret is accepted.

## Current rollout state

- Worker script and secret binding are configured.
- The Worker-level rate-limit bindings are present.
- The workers.dev subdomain is enabled for this script.
- Render has the matching secret variable.
- The backend authentication guard is currently disabled on the test Render service. This is deliberate: Telegram's webhook is still configured against the Render origin and Telegram does not send our private gateway header.
- The current Worker public URL has not yet passed an external health-request check.
- Do not set `PUBLIC_BASE_URL` to the Worker and do not enable `TG_NEXUS_GATEWAY_AUTH_REQUIRED=true` until the Worker health check, Telegram webhook route, Mini App API callers, sandbox endpoints, and GitHub OAuth callback have been tested through the Worker.

## Security boundary

This Worker is an application-layer gateway, not a complete network-level origin lock. The Render hostname remains publicly reachable while gateway auth is disabled. Even after enabling the header check, a shared-secret header is an origin authentication control; it does not make Render's public network endpoint disappear or block every possible network-layer flood.

Cloudflare's DDoS mitigation benefits only traffic that actually reaches the Cloudflare hostname. The production service, production webhook, and production frontend have not been changed.

## Validation

The isolated Render deployment ran 184 automated tests: 184 passed, 0 failed. The generated bundle check passed. The latest test Render deployment is live. A public `/health` check for the Worker is still required before switching any traffic.
