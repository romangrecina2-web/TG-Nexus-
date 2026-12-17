# Production Cloudflare Gateway

## Scope

The Worker `tg-nexus-prod-gateway` protects the production backend only. Its origin is
`https://tg-shell-bot-api.onrender.com`. It is separate from
`tg-nexus-test-gateway`; the two bots do not share tokens, storage or Gateway secrets.

## Required production configuration

Set these variables only on the production Render service:

| Variable | Value |
| --- | --- |
| `TG_NEXUS_GATEWAY_AUTH_REQUIRED` | `true` |
| `TG_NEXUS_GATEWAY_SECRET` | Random secret, 32–256 UTF-8 bytes; same value as the Worker's secret binding |
| `PUBLIC_BASE_URL` | `https://tg-nexus-prod-gateway.tgnexus.workers.dev` |
| `WEBHOOK_SECRET` | Existing Telegram webhook secret, at least 32 bytes |

The Worker stores the matching `ORIGIN_GATEWAY_SECRET` as a Cloudflare secret binding.
Never put either secret in Git, a browser bundle, logs or chat. The backend compares the
origin header using a timing-safe comparison and fails closed when Gateway authentication
is required.

## Request flow and limits

Telegram's webhook and browser-facing HTTP traffic use the production Worker. The Worker
allows only the app's known health, webhook, API, OAuth callback and sandbox asset routes,
and enforces method restrictions before forwarding. It adds `X-TG-Nexus-Gateway` on
server-to-server requests; the browser never receives this secret.

Rate-limit bindings are:

| Group | Limit |
| --- | ---: |
| Webhook | 300 requests / 60 seconds / client IP |
| API | 60 requests / 10 seconds / client IP |
| Public routes | 30 requests / 60 seconds / client IP |

Production keys are prefixed with `tg-nexus-prod:` so production traffic has a separate
counter namespace from the isolated test Gateway, even when bindings reference the same
Cloudflare rate-limit namespaces. A limiter error returns HTTP 503 without forwarding.
A limit breach returns HTTP 429.

## Render health-check exception

Render's configured service health check calls `GET /health` directly on the Render
origin. That one direct request receives only `{ok:true, service:"telegram-bot-api"}`
and no storage, queue, webhook or configuration diagnostics. All other unauthenticated
application paths, including `/health/ready`, are rejected with HTTP 403. Requests through
the Worker include the Gateway header and receive the normal detailed health response.

## Deployment verification

After deployment:

- Worker `GET /health` returns HTTP 200 and a normalized readiness response.
- Direct Render `GET /health` returns only the minimal liveness response for Render.
- Direct Render `GET /health/ready` and `POST /telegram/webhook` without the Gateway
  header return HTTP 403.
- Requests through the Worker reach the production app.
- Webhook configuration is verified by checking Telegram's webhook URL against the
  Worker URL and sending a normal test message to the production bot.

This Gateway protects the application layer. The Render origin remains publicly reachable
at the network level; it is not a private network endpoint.
