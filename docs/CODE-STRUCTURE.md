# Code structure

TG Nexus is built as a Telegram bot. The browser Mini App and its source directory have been removed.

## Runtime entry points

- server.js — HTTP server, Telegram webhook, health checks, consent flow and authenticated legacy API routes.
- bot-chat.js — generated Telegram bot runtime imported by server.js.
- scripts/build.js — concatenates the ordered source fragments from src/bot/ into bot-chat.js.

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
| 09-message-processing-and-workers.js | Incoming message processing and queued workers |
| 09-model-catalog.js | Telegram model catalogue, provider search, filters and model selection |
| 10-sync-api-and-exports.js | User state access, legacy sync compatibility and module exports |

The fragments are concatenated in filename order and share the original module/factory scope. Do not execute them independently.

## Standalone browser sandbox

- `sandbox.html` — independent JavaScript editor served by the Node.js service at `/sandbox`.
- `sandbox-ui.js` — creates a fresh sandboxed iframe for every run and communicates through MessageChannel.
- `sandbox-runtime.html` — starts the isolated browser Worker; it is not the removed chat Mini App and does not call backend execution APIs.

The sandbox is independent of `app.js` and `src/client/*`; changes to the removed Mini App must not remove this tool.

## Shared backend modules

- provider-adapters.js and provider-catalog.js — provider request formats and provider definitions.
- model-catalog.js — model metadata and catalogue helpers used by the Telegram bot.
- web-search.js — server-side web-search adapter.
- server.js — webhook, health and retained legacy HTTP API routes.

The old chat frontend, client fragments and client-only secure-storage module are no longer part of the active build. The standalone sandbox above is served independently and is not part of the generated bot bundle.
