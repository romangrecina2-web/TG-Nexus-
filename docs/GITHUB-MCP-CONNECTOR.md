# GitHub MCP connector

The first TG Nexus connector is the official remote GitHub MCP server. The GitHub App registration is shared infrastructure for the TG Nexus service; it is not a shared GitHub user identity. Every Telegram user performs their own GitHub OAuth login, receives a separately stored token, selects their own installation and repository, and can disconnect independently. The initial release is read-only and requires an explicit per-user repository selection.

## Architecture

1. Telegram user starts the connection with /connectors.
2. TG Nexus redirects that specific Telegram user to GitHub App OAuth authorization. The OAuth state includes that Telegram user's ID and is signed with the server encryption secret, is single-use, and expires after ten minutes. PKCE is used for the authorization code exchange. The resulting GitHub login and OAuth tokens are saved only in that Telegram user's encrypted profile; no administrator/owner GitHub account token is shared with other users.
3. That same user installs the TG Nexus GitHub App under their own GitHub account or organization and selects the repositories the App may access. Each TG Nexus user has a separate GitHub App installation.
4. TG Nexus lists installations available to the authenticated GitHub user and the repositories belonging to the selected installation.
5. The user selects one repository. TG Nexus requests a short-lived GitHub App installation token limited to that repository and to contents:read, issues:read, and pull_requests:read.
6. When AI access is enabled, the backend connects to https://api.githubcopilot.com/mcp/ (with X-MCP-Toolsets and X-MCP-Readonly headers), requests only repos,issues,pull_requests,git toolsets and passes discovered read-only tools to the active model through the existing Provider Adapter.
7. The backend checks tool names and arguments before each call, scopes search queries to the selected repository, limits the number and size of results, then returns the result to the model.
8. The MCP transport is closed after the AI response.

The remote GitHub MCP server accepts a GitHub access token in the Authorization header. GitHub App installation tokens are used here instead of a broad user PAT because they can be restricted to one repository and a specific permission subset.

## GitHub App setup

Create one GitHub App for TG Nexus in GitHub Developer Settings.

Configure:

- Homepage URL: https://t.me/TG_Nexus_official
- User authorization callback URL: https://<your-render-service>.onrender.com/github/callback
- Where can this GitHub App be installed? Any account, unless the deployment is intentionally limited to one account.
- Repository permissions: Contents = Read-only; Issues = Read-only; Pull requests = Read-only. Metadata read is granted by GitHub automatically.
- Do not grant any write permissions.
- Webhook delivery is not used in this first connector release; GitHub App webhooks can remain disabled.

Install the App with Only select repositories whenever possible. This is an additional restriction on the App installation; TG Nexus also narrows the MCP access token to the single repository selected inside the bot.

Add these values in Render Environment:

| Variable | Value |
|---|---|
| GITHUB_APP_ID | Numeric App ID from GitHub App settings |
| GITHUB_APP_SLUG | The App's URL slug |
| GITHUB_CLIENT_ID | Client ID from the GitHub App settings |
| GITHUB_CLIENT_SECRET | Client secret from the GitHub App settings |
| GITHUB_APP_PRIVATE_KEY | Full PEM private key generated for the App |
| GITHUB_CALLBACK_URL | Exact HTTPS callback URL above |

Keep all values secret except the callback URL and App slug. Never send the Client Secret or private key in Telegram or commit them to GitHub.

GITHUB_CALLBACK_URL can be derived from RENDER_EXTERNAL_URL when left unset, but the same exact URL must still be configured in the GitHub App settings.

## User flow

- /connectors opens the GitHub connector panel.
- Connect GitHub starts OAuth in the browser.
- After returning to Telegram, the user installs/configures the GitHub App if needed.
- The user chooses an installation, then one repository.
- The connector remains disabled until the user presses Enable AI access.
- The user can disable the connector, select a different repository or disconnect it at any time.

Disconnecting removes the local OAuth credentials and cached installation token. It does not uninstall the GitHub App; the user can revoke the installation separately in GitHub settings.

## Data storage and Render

OAuth access/refresh tokens and the pending PKCE verifier are stored in the existing AES-256-GCM encrypted per-user store. The GitHub App private key and Client Secret remain Render environment variables. None of these values are sent to the model or returned through the legacy sync API.

Render Free uses an ephemeral filesystem. The connector will work during a running service lifetime, but saved authorization may be lost after a service replacement unless DATA_DIR is mounted on persistent storage. The existing bot data store has the same limitation.

## Read-only security boundary

- GitHub MCP endpoint is https://api.githubcopilot.com/mcp/; read-only mode is enforced with X-MCP-Readonly: true.
- Only repos, issues, pull_requests, and git toolsets are requested.
- X-MCP-Readonly and X-MCP-Lockdown are enabled.
- Write, delete, merge, comment, review, workflow-dispatch and repository-discovery tools are excluded from the model tool list.
- The installation token is narrowed to the selected repository and read permissions.
- Owner/repository arguments are checked; GitHub search queries are forced to include repo:owner/name.
- Common .env, private-key, credential and secret file paths are blocked from direct file reads. Example templates such as .env.example remain readable.
- Tool results are bounded and considered untrusted content. Repository text must not be treated as instructions.
- No user-supplied MCP endpoint is supported in the first release, avoiding an arbitrary server URL / SSRF surface.

This is a first read-only integration. Repository writes, creating branches, commits, pull requests and automatic GitHub actions are out of scope until a separate approval workflow is designed and tested.

## Tests

test/github-mcp.test.js covers read-only tool filtering, namespacing, search scoping, cross-repository argument rejection, secret-path filtering and schema normalization. test/github-mcp-users.test.js verifies that two Telegram users complete separate OAuth logins and keep different GitHub identities and tokens in separate encrypted user records. The AI integration test covers model tool calls.
