# Security

TG Nexus primarily runs as a Telegram bot. The full browser Mini App, browser chat UI and Telegram SecureStorage integration remain removed. A small browser-based local executor is available for the AI sandbox tool; it is not a chat Mini App or a user-facing code editor.

## Data and credentials

- Keep BOT_TOKEN, WEBHOOK_SECRET, BOT_DATA_ENCRYPTION_KEY and any search-provider credentials in the hosting platform's secret environment variables. Never commit them to this repository.
- User API keys are submitted to the bot and stored in the backend's AES-256-GCM encrypted store. The bot removes the key-submission message before persisting the key where Telegram permits message deletion.
- The encrypted store uses a temporary write followed by atomic rename and keeps a previous encrypted snapshot for recovery. A persistent DATA_DIR is required if data must survive replacement of an ephemeral hosting filesystem.
- Do not change BOT_DATA_ENCRYPTION_KEY without migrating and re-encrypting the existing store.
- Prompts and attachments are sent to the selected AI provider. Review that provider's privacy and retention policy before sending sensitive data.

## Telegram and HTTP endpoints

- The webhook validates Telegram's configured secret-token header before processing updates.
- The retained legacy /api/sync, /api/web-search and /api/send-code endpoints require signed Telegram initData, enforce request-size and rate limits, and apply the configured origin allowlist where applicable. The separate /sandbox-agent page is a narrow device executor, not a chat frontend; its API uses one-time pairing and a bearer session.
- The bot's normal AI web-search tool runs server-side. WEB_SEARCH_API_KEY, when configured, is not sent to the model or exposed in bot replies.
- HTTP security headers, HTTPS endpoint validation and bounded request handling are applied by the server.

## GitHub MCP connector

- TG Nexus connects to the official GitHub Remote MCP server over HTTPS and connects to `https://api.githubcopilot.com/mcp/` with `X-MCP-Toolsets` restricted to `repos,issues,pull_requests,git` and `X-MCP-Readonly` enabled.
- GitHub App installation tokens are minted server-side and narrowed to the one repository selected by the Telegram user. The token is short-lived and requests only Contents, Issues and Pull requests read permissions. Each Telegram user has a separate OAuth identity, encrypted credential record, installation selection and repository selection; the administrator's GitHub login is never reused for other users.
- The model receives only read-only tool schemas and bounded tool results. The GitHub token and GitHub App private key are never included in prompts or tool outputs.
- The backend filters discovered tools, rejects cross-repository arguments, scopes search queries to the selected repository, enforces per-call and response limits, and blocks common secret-file paths from direct file reads. GitHub content is untrusted input and may contain prompt-injection text.
- Disconnecting GitHub in TG Nexus deletes local credentials but does not uninstall the GitHub App. The user can separately remove the App installation from GitHub settings.
- OAuth callback uses a signed, one-time state, PKCE, a ten-minute pending transaction, HTTPS only, and no-store response headers. GitHub App secrets belong only in Render secret environment variables.
- The connector stores OAuth data in the existing AES-256-GCM encrypted store. A persistent DATA_DIR is required to retain authorization across Render Free service replacement.

## AI local JavaScript sandbox

- The AI backend receives the model's proposed JavaScript, places the task in an in-memory per-user queue and sends it to the paired browser executor. The server does not evaluate or run the JavaScript. The execution result is returned to the backend so it can be supplied to the model as a tool result; therefore the code and result do transit the service, but are not written to application logs or persistent storage by the executor.
- Device pairing uses a cryptographically random, one-time ticket with a five-minute lifetime. The ticket is consumed on connection and exchanged for a random bearer session token. Each user has one active executor session; disabling the sandbox revokes the session and pending work.
- User code runs in a dedicated Worker created inside a separate iframe with `sandbox="allow-scripts"` and without `allow-same-origin`. The iframe has an opaque origin and cannot read the parent page's DOM, cookies or origin-bound storage.
- The runtime Content Security Policy sets `connect-src 'none'` and allows only a blob-backed Worker. Network requests, child frames, forms, WebSockets, XHR, WebRTC and storage APIs are blocked or withheld in the execution context. The trusted executor page uses same-origin requests only for task polling and result delivery.
- The parent page and runtime communicate through a one-run `MessageChannel`. Code is limited to 50,000 characters, output to 10,000 characters, and execution time follows the user's sandbox timeout (up to 3,600 seconds). On timeout, the executor terminates the Worker and removes the iframe. A heartbeat runs every five seconds; when the session is revoked or the tab stops checking in, the executor terminates the active Worker and the backend resolves the pending tool call as offline.
- This is browser-level isolation, not an operating-system virtual machine. Code can still consume CPU and memory while running. The user must keep the executor tab open while the AI needs it. Do not treat it as a safe place for native binaries or as a substitute for OS-level isolation.

## Operational guidance

- Use a long, stable encryption key and persistent storage.
- Restrict access to the Render service and GitHub repository.
- Rotate a provider key immediately if it may have been disclosed.
- Keep dependencies and the Node.js runtime updated; run npm test before deploying.
- Do not add arbitrary server-side code execution to the bot without a separate threat model, isolation boundary and resource limits.

The historical security update in docs/SECURITY-UPDATE-2026-11-19.md describes the older browser-based architecture and is retained as an archived engineering note.
