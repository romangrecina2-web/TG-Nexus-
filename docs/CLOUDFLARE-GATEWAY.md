# Cloudflare Gateway (test environment)

Status: gateway authentication is enabled on the isolated test service. Production traffic is unchanged.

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

The backend guard is enabled on the isolated test Render service. The environment update triggered deployment `dep-dcae2d59el5s7393bpn0`, which reached `live`. The server started, logged that the Telegram webhook was configured, and Render reported the service live.

## Current rollout state

- Worker script, secret binding, and rate-limit bindings are configured.
- The workers.dev subdomain is enabled.
- Render's `PUBLIC_BASE_URL` points to the Worker URL, and the test backend reconfigured its Telegram webhook. A pre-authentication-change health request from the user returned HTTP 200 with `ready:true` and upstream status 200.
- The backend authentication guard is now enabled on the test service. The matching secret is present in both services; its value is intentionally not documented.
- The latest test deployment ran 184 automated tests: 184 passed, 0 failed. The generated bundle check passed.
- A post-authentication smoke check is still required: the Worker `/health` route should return HTTP 200 with `ready:true`, while a direct request to the Render origin `/health` without the private header should return HTTP 403.
- The webhook, API routes, sandbox assets, and GitHub OAuth callback still need functional smoke testing through the Worker. Do not treat the gateway as fully validated until these checks are complete.

## Security boundary

This Worker is an application-layer gateway, not a complete network-level origin lock. The Render hostname remains publicly reachable at the network level. The backend header check rejects requests that do not present the private gateway secret, but does not make Render's public endpoint disappear or block every possible network-layer flood.

Cloudflare's DDoS mitigation benefits only traffic that actually reaches the Cloudflare hostname. The production service, production webhook, and production frontend have not been changed.

## Validation

- Worker health was externally checked by the user before backend authentication was enabled: HTTP 200, `ok:true`, `ready:true`, `upstreamStatus:200`.
- After enabling the backend guard, the test deployment completed successfully and Render reported it live.
- Automated tests: 184 passed, 0 failed. Build check passed.
- Repeat the Worker health check after enabling auth and verify that direct access to the Render origin returns 403 before considering the security boundary validated.
