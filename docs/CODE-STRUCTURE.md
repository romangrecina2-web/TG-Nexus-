# Code structure

TG Nexus is built as a Telegram bot. The browser Mini App and its source directory have been removed.

## Runtime entry points

- server.js — HTTP server, Telegram webhook, health checks, consent flow and authenticated legacy API routes.
- bot-chat.js — generated Telegram bot runtime imported by server.js.
- scripts/build.js — concatenates the ordered source fragments from src/bot/ into bot-chat.js.
- Telegram private Topics — Welcome, Settings and one isolated Telegram topic per internal AI chat; see [TELEGRAM-TOPICS.md](TELEGRAM-TOPICS.md).

Do not edit bot-chat.js directly. Edit the source fragments and run:

    npm run build
    npm test

To verify the generated bundle without rewriting it:

    npm run build:check

## Telegram bot: src/bot/

| File | Responsibility |
| --- | --- |
| 01-constants-and-crypto.js | Constants and encryption-key validation |
| 02-encrypted-store-and-queue.js | Encrypted persistence, update queue and user store |
| 03-provider-and-markdown-helpers.js | Provider lookup and Telegram Markdown/HTML conversion |
| 04-telegram-transport.js | Telegram transport, status updates and progress |
| 05-response-and-file-delivery.js | Assistant response formatting and generated-file delivery |
| 06-settings-and-callbacks.js | Settings views, keyboards and callback processing |
| 07-chat-and-provider-commands.js | Chat, key, provider and model commands |
| 08-provider-requests.js | Provider request construction, tools and error normalization |
| 09-billing-and-promos.js | Telegram Stars invoices, trial access, PRO and promo codes |
| 09-github-connectors.js | GitHub MCP menu, repository picker and callback handlers |
| 09-message-processing-and-workers.js | Incoming message processing and queued workers |
| 09-model-catalog.js | Telegram model catalogue, provider search, filters and model selection |
| 10-sync-api-and-exports.js | User state access, legacy sync compatibility and module exports |

The fragments are concatenated in filename order and share the original module/factory scope. Do not execute them independently.

## AI local JavaScript sandbox

- `local-sandbox-agent.js` — in-memory one-time pairing tickets, per-user sessions, task queues and result delivery. It never evaluates JavaScript.
- `sandbox-agent.html` and `sandbox-agent.js` — minimal browser executor page. It connects to the bot backend, receives AI tool jobs and returns output; it contains no code editor.
- `sandbox-runtime.html` — creates a fresh sandboxed iframe and Worker for each task. The user's code runs only in this isolated browser context.
- `src/bot/06-settings-and-callbacks.js` — AI sandbox permission toggle and one-time device pairing link.
- `src/bot/08-provider-requests.js` — exposes `sandbox_run_javascript` to eligible models and returns the local executor's result as a tool response.
- `server.js` — serves executor assets and authenticated `/api/sandbox-agent/*` task/result routes.

This executor is independent of the removed chat Mini App and does not restore its UI. A connected executor browser tab must remain active while AI tool execution is needed. It sends a five-second heartbeat; the backend revokes stale sessions and resolves waiting tool calls if the tab is suspended or closed.

## Shared backend modules

- `connectors/github-mcp.js` — GitHub App OAuth, repository-scoped installation tokens and official read-only GitHub MCP client. Loaded directly by `server.js`, not concatenated into `bot-chat.js`.
- provider-adapters.js and provider-catalog.js — provider request formats and provider definitions.
- model-catalog.js — model metadata and catalogue helpers used by the Telegram bot.
- web-search.js — server-side web-search adapter.
- server.js — webhook, health and retained legacy HTTP API routes.

The old chat frontend, client fragments, manual sandbox editor and client-only secure-storage module are no longer part of the active build. The small executor page and runtime are served independently; the AI tool and its settings are part of the generated bot bundle.
