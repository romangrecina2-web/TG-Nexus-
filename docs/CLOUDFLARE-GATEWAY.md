# Cloudflare Gateway (test environment)

Status: gateway authentication is enabled on the isolated test service. The origin-authentication check is externally verified. Production traffic is unchanged.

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

With `TG_NEXUS_GATEWAY_AUTH_REQUIRED=true`, the server rejects requests without the matching `X-TG-Nexus-Gateway` header using a timing-safe comparison. The secret must be 32–256 bytes.

The backend guard is enabled on the isolated test Render service. Deployment `dep-dcae2d59el5s7393bpn0` completed successfully and reached `live`; a following documentation-only deployment also completed successfully. The server started and logged that the Telegram webhook was configured.

## Current rollout state

- Worker script, secret binding, and rate-limit bindings are configured.
- The workers.dev subdomain is enabled.
- Render's `PUBLIC_BASE_URL` points to the Worker URL, and the test backend configured its Telegram webhook to use it.
- The backend authentication guard is enabled on the test service. The matching secret is present in both services; its value is intentionally not documented.
- The user performed the post-authentication external smoke test from Termux on 2026-12-06:
  - Worker `/health`: HTTP 200; `ok:true`, `ready:true`, `upstreamStatus:200`.
  - Direct Render origin `/health`, without the private header: HTTP 403; `Forbidden.`
- These results verify that the Worker can reach the origin with its private header and that unauthenticated direct-origin requests are rejected.
- The webhook's actual message handling, representative `/api/*` calls, sandbox assets, and GitHub OAuth callback still need functional smoke testing through the Worker. Do not treat every application route as validated based only on the health check.

## Security boundary

This Worker is an application-layer gateway, not a complete network-level origin lock. The Render hostname remains publicly reachable at the network level. The backend header check rejects requests that do not present the private gateway secret, but does not make Render's public endpoint disappear or block every possible network-layer flood.

Cloudflare's DDoS mitigation benefits only traffic that actually reaches the Cloudflare hostname. The production service, production webhook, and production frontend have not been changed.

## Validation

- Automated tests: 184 passed, 0 failed. The generated bundle check passed.
- Latest deployment after enabling gateway authentication: live.
- External origin-authentication check: passed from the user's Termux, with Worker HTTP 200 / ready true and direct Render HTTP 403.
- Remaining: smoke-test the webhook with a real test-bot message, representative API behavior, all four sandbox assets, and GitHub OAuth callback through the Worker.
