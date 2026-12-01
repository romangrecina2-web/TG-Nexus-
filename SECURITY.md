# Security

TG Nexus primarily runs as a Telegram bot. The full browser Mini App, browser chat UI and Telegram SecureStorage integration remain removed. A separate client-side JavaScript sandbox is served at `/sandbox`; it is not a chat Mini App.

## Data and credentials

- Keep BOT_TOKEN, WEBHOOK_SECRET, BOT_DATA_ENCRYPTION_KEY and any search-provider credentials in the hosting platform's secret environment variables. Never commit them to this repository.
- User API keys are submitted to the bot and stored in the backend's AES-256-GCM encrypted store. The bot removes the key-submission message before persisting the key where Telegram permits message deletion.
- The encrypted store uses a temporary write followed by atomic rename and keeps a previous encrypted snapshot for recovery. A persistent DATA_DIR is required if data must survive replacement of an ephemeral hosting filesystem.
- Do not change BOT_DATA_ENCRYPTION_KEY without migrating and re-encrypting the existing store.
- Prompts and attachments are sent to the selected AI provider. Review that provider's privacy and retention policy before sending sensitive data.

## Telegram and HTTP endpoints

- The webhook validates Telegram's configured secret-token header before processing updates.
- The retained legacy /api/sync, /api/web-search and /api/send-code endpoints require signed Telegram initData, enforce request-size and rate limits, and apply the configured origin allowlist where applicable. No active browser frontend is shipped with this repository.
- The bot's normal AI web-search tool runs server-side. WEB_SEARCH_API_KEY, when configured, is not sent to the model or exposed in bot replies.
- HTTP security headers, HTTPS endpoint validation and bounded request handling are applied by the server.

## Client-side JavaScript sandbox

- The server only serves the page, editor script and isolated runtime. Code and output are exchanged between browsing contexts on the user's device and are not posted to Render, Telegram or an AI provider.
- User code runs in a dedicated Worker created by a separate iframe with `sandbox="allow-scripts"` and without `allow-same-origin`. The iframe has an opaque origin and cannot read the parent page's DOM, cookies or origin-bound storage.
- The runtime Content Security Policy sets `connect-src 'none'` and allows only a blob-backed Worker. Network requests, child frames, forms, WebSockets, XHR, WebRTC and storage APIs are blocked or withheld.
- The parent and runtime communicate through a one-run `MessageChannel`. The page limits code to 50,000 characters and output to 10,000 characters. Execution is limited to 60 seconds; timeout terminates the Worker and removes the iframe.
- This is browser-level isolation, not an operating-system virtual machine. Code can still consume CPU and memory while running. It is not intended for native binaries or as a substitute for OS-level isolation.

## Operational guidance

- Use a long, stable encryption key and persistent storage.
- Restrict access to the Render service and GitHub repository.
- Rotate a provider key immediately if it may have been disclosed.
- Keep dependencies and the Node.js runtime updated; run npm test before deploying.
- Do not add arbitrary server-side code execution to the bot without a separate threat model, isolation boundary and resource limits.

The historical security update in docs/SECURITY-UPDATE-2026-11-19.md describes the older browser-based architecture and is retained as an archived engineering note.
