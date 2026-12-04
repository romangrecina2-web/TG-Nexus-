'use strict';

const crypto = require('node:crypto');

const GITHUB_API_VERSION = '2026-03-10';
const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/';
const GITHUB_MCP_TOOLSETS = 'repos,issues,pull_requests,git';
const MAX_GITHUB_REPOSITORIES = 1000;
const MAX_MODEL_TOOLS = 20;
const MAX_TOOL_OUTPUT = 8_000;

function safeEqualText(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function sanitizeGitHubError(value) {
  return String(value || 'GitHub request failed.')
    .replace(/(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+\S+)/gi, '[secret hidden]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 240);
}

function isReadOnlyTool(tool) {
  const name = String(tool && tool.name || '').trim().toLowerCase();
  if (!name || /(?:create|delete|update|write|push|merge|close|assign|comment|review|approve|dispatch|rerun|cancel|fork|transfer|add_|remove_|set_)/i.test(name)) {
    return false;
  }
  if (['get_me', 'get_user', 'list_users', 'search_users', 'list_repositories',
       'search_repositories', 'get_gist', 'list_gists', 'search_gists'].includes(name)) {
    return false;
  }
  return /^(?:get_|list_|search_|read_)/.test(name) ||
    name === 'issue_read' ||
    name === 'pull_request_read';
}

function modelToolName(remoteName) {
  const normalized = String(remoteName || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const prefix = 'github__';
  if (prefix.length + normalized.length <= 64) return prefix + normalized;
  const suffix = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return prefix + normalized.slice(0, 64 - prefix.length - suffix.length - 1) + '_' + suffix;
}

function safeToolSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  const copy = { ...schema };
  delete copy.$schema;
  delete copy.$id;
  delete copy.title;
  if (copy.type !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  if (!copy.properties || typeof copy.properties !== 'object' || Array.isArray(copy.properties)) {
    copy.properties = {};
  }
  return copy;
}

function restrictToolArguments(remoteName, rawArgs, selectedRepository) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? { ...rawArgs } : {};
  const fullName = String(selectedRepository && selectedRepository.fullName || '');
  const parts = fullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('GitHub repository selection is invalid. Choose the repository again.');
  }
  const [owner, repo] = parts;

  if (args.owner !== undefined && String(args.owner).toLowerCase() !== owner.toLowerCase()) {
    throw new Error('GitHub access is limited to the repository selected in TG Nexus.');
  }
  if (args.repo !== undefined && String(args.repo).toLowerCase() !== repo.toLowerCase()) {
    throw new Error('GitHub access is limited to the repository selected in TG Nexus.');
  }
  if (args.repository !== undefined &&
      String(args.repository).toLowerCase() !== fullName.toLowerCase()) {
    throw new Error('GitHub access is limited to the repository selected in TG Nexus.');
  }

  if (args.owner !== undefined) args.owner = owner;
  if (args.repo !== undefined) args.repo = repo;

  if (/^search_(?:code|issues|pull_requests)$/.test(String(remoteName || ''))) {
    const queryKey = typeof args.query === 'string' ? 'query'
      : typeof args.q === 'string' ? 'q' : '';
    if (!queryKey || !args[queryKey].trim()) {
      throw new Error('GitHub search needs a non-empty query.');
    }
    const existing = [...args[queryKey].matchAll(/(?:^|\s)repo:([^\s]+)/gi)]
      .map((match) => match[1].toLowerCase());
    if (existing.some((value) => value !== fullName.toLowerCase())) {
      throw new Error('GitHub search is limited to the repository selected in TG Nexus.');
    }
    if (!existing.length) args[queryKey] = 'repo:' + fullName + ' ' + args[queryKey].trim();
  }

  if (String(remoteName || '') === 'get_file_contents') {
    const filePath = String(args.path || args.file_path || '').replace(/\\/g, '/');
    const segments = filePath.split('/').filter(Boolean);
    if (segments.some((segment) => {
      const lower = segment.toLowerCase();
      if (/^\.env(?:\.|$)/i.test(segment)) {
        return !['.env.example', '.env.sample', '.env.template'].includes(lower);
      }
      return /\.(?:pem|key|p12|pfx)$/i.test(segment) ||
        /^(?:id_rsa|id_ed25519|credentials(?:\.json)?|secrets?)$/i.test(segment);
    })) {
      throw new Error('TG Nexus blocks direct reading of common private-key and environment-secret files.');
    }
  }

  return args;
}

function formatMcpResult(result) {
  if (!result || typeof result !== 'object') {
    return String(result || 'GitHub returned an empty result.');
  }
  const chunks = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && item.type === 'text' && typeof item.text === 'string') chunks.push(item.text);
      else if (item && item.type === 'resource' && item.resource) {
        chunks.push(JSON.stringify(item.resource));
      }
    }
  }
  if (!chunks.length && result.structuredContent !== undefined) {
    chunks.push(JSON.stringify(result.structuredContent));
  }
  if (!chunks.length) chunks.push(JSON.stringify(result));
  const text = chunks.join('\n\n').slice(0, MAX_TOOL_OUTPUT);
  return result.isError ? 'GitHub tool returned an error:\n' + text : text;
}

function createGitHubMcpConnector(options = {}) {
  const getStoreProvider = typeof options.getStore === 'function' ? options.getStore : () => options.store;
  const getBot = typeof options.getBot === 'function' ? options.getBot : () => options.bot;
  const fetchImpl = options.fetchImpl || global.fetch;
  const tokenCache = new Map();

  function getConfig() {
    const publicBase = String(process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '')
      .trim().replace(/\/+$/, '');
    const callbackUrl = String(process.env.GITHUB_CALLBACK_URL ||
      (publicBase ? publicBase + '/github/callback' : '')).trim();
    return {
      appId: String(process.env.GITHUB_APP_ID || '').trim(),
      clientId: String(process.env.GITHUB_CLIENT_ID || '').trim(),
      clientSecret: String(process.env.GITHUB_CLIENT_SECRET || '').trim(),
      privateKey: String(process.env.GITHUB_APP_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim(),
      slug: String(process.env.GITHUB_APP_SLUG || '').trim(),
      callbackUrl,
      encryptionKey: String(options.encryptionKey || process.env.BOT_DATA_ENCRYPTION_KEY || '').trim()
    };
  }

  function configurationErrors() {
    const config = getConfig();
    const errors = [];
    if (!/^\d{1,30}$/.test(config.appId)) errors.push('GITHUB_APP_ID');
    if (!config.clientId) errors.push('GITHUB_CLIENT_ID');
    if (!config.clientSecret) errors.push('GITHUB_CLIENT_SECRET');
    if (!config.privateKey.includes('BEGIN') || !config.privateKey.includes('PRIVATE KEY')) errors.push('GITHUB_APP_PRIVATE_KEY');
    if (!/^[A-Za-z0-9-]{1,100}$/.test(config.slug)) errors.push('GITHUB_APP_SLUG');
    try {
      const callback = new URL(config.callbackUrl);
      if (callback.protocol !== 'https:' || callback.pathname !== '/github/callback' ||
          callback.search || callback.hash) throw new Error('invalid');
    } catch {
      errors.push('GITHUB_CALLBACK_URL');
    }
    if (!config.encryptionKey) errors.push('BOT_DATA_ENCRYPTION_KEY');
    return errors;
  }

  function isConfigured() {
    return configurationErrors().length === 0;
  }

  function requireConfigured() {
    const errors = configurationErrors();
    if (errors.length) {
      throw new Error('GitHub connector is not configured. Missing or invalid Render variables: ' + errors.join(', '));
    }
  }

  function getStore() {
    const store = getStoreRef();
    if (!store || store.enabled === false || typeof store.getUser !== 'function' || typeof store.save !== 'function') {
      throw new Error('TG Nexus encrypted storage is unavailable.');
    }
    return store;
  }

  function getStoreRef() {
    try { return getStoreProvider(); } catch { return null; }
  }

  function getUser(userId) {
    const id = String(userId || '');
    if (!/^\d{1,24}$/.test(id)) throw new Error('Invalid Telegram user ID.');
    const user = getStore().getUser(id);
    user.id = id;
    return user;
  }

  async function saveStore() {
    const store = getStore();
    store.save();
    if (typeof store.flush === 'function') await store.flush();
  }

  function createSignedState(userId, nonce) {
    const secret = getConfig().encryptionKey;
    const message = String(userId) + '.' + String(nonce);
    const signature = crypto.createHmac('sha256', secret).update(message).digest('base64url');
    return message + '.' + signature;
  }

  function verifySignedState(state) {
    const parts = String(state || '').split('.');
    if (parts.length !== 3 || !/^\d{1,24}$/.test(parts[0]) ||
        !/^[A-Za-z0-9_-]{32,100}$/.test(parts[1]) ||
        !/^[A-Za-z0-9_-]{32,100}$/.test(parts[2])) return null;
    const expected = createSignedState(parts[0], parts[1]).split('.')[2];
    if (!safeEqualText(expected, parts[2])) return null;
    return { userId: parts[0], nonce: parts[1] };
  }

  async function beginOAuth(userId) {
    requireConfigured();
    const user = getUser(userId);
    const nonce = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    user.githubOAuthPending = {
      nonceHash: sha256(nonce),
      codeVerifier: verifier,
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60_000
    };
    await saveStore();

    const config = getConfig();
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.callbackUrl);
    url.searchParams.set('state', createSignedState(userId, nonce));
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('allow_signup', 'false');
    return url.toString();
  }

  async function githubRequest(path, token, requestOptions = {}) {
    const url = path.startsWith('https://') ? path : 'https://api.github.com' + path;
    const response = await fetchImpl(url, {
      method: requestOptions.method || 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + token,
        'x-github-api-version': GITHUB_API_VERSION,
        'content-type': 'application/json',
        'user-agent': 'TG-Nexus-GitHub-MCP'
      },
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
      signal: AbortSignal.timeout(Math.max(2_000, Math.min(60_000, Number(requestOptions.timeoutMs) || 20_000)))
    });
    const raw = await response.text();
    let payload = {};
    try { payload = raw ? JSON.parse(raw) : {}; } catch {}
    if (!response.ok) {
      const error = new Error('GitHub API HTTP ' + response.status + ': ' +
        sanitizeGitHubError(payload && payload.message || raw || 'Request failed.'));
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  async function exchangeOAuthCode(code, verifier) {
    const config = getConfig();
    const response = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: config.callbackUrl,
        code_verifier: verifier
      }),
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error || !payload.access_token) {
      throw new Error('GitHub OAuth token exchange failed: ' +
        sanitizeGitHubError(payload.error_description || payload.error || 'Access token was not returned.'));
    }
    return payload;
  }

  async function refreshUserToken(userId, user) {
    const record = user.githubConnector;
    if (!record || !record.accessToken) throw new Error('Connect GitHub first using /connectors.');
    const expiresAt = Number(record.accessTokenExpiresAt) || 0;
    if (!expiresAt || expiresAt > Date.now() + 90_000) return record.accessToken;
    if (!record.refreshToken) throw new Error('GitHub authorization expired. Reconnect GitHub using /connectors.');
    const config = getConfig();
    const response = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'refresh_token',
        refresh_token: record.refreshToken
      }),
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error || !payload.access_token) {
      throw new Error('GitHub token refresh failed. Reconnect GitHub using /connectors.');
    }
    record.accessToken = payload.access_token;
    record.accessTokenExpiresAt = Number.isFinite(Number(payload.expires_in))
      ? Date.now() + Number(payload.expires_in) * 1000 : null;
    if (payload.refresh_token) record.refreshToken = payload.refresh_token;
    record.refreshTokenExpiresAt = Number.isFinite(Number(payload.refresh_token_expires_in))
      ? Date.now() + Number(payload.refresh_token_expires_in) * 1000
      : record.refreshTokenExpiresAt || null;
    record.updatedAt = Date.now();
    await saveStore();
    tokenCache.clear();
    return record.accessToken;
  }

  async function listInstallations(userId) {
    requireConfigured();
    const user = getUser(userId);
    const token = await refreshUserToken(userId, user);
    const config = getConfig();
    const installations = [];
    for (let page = 1; page <= 5; page += 1) {
      const payload = await githubRequest('/user/installations?per_page=100&page=' + page, token);
      const items = Array.isArray(payload.installations) ? payload.installations : [];
      installations.push(...items);
      if (items.length < 100) break;
    }
    return installations
      .filter((item) => Number(item.app_id) === Number(config.appId) ||
        String(item.app_slug || '').toLowerCase() === config.slug.toLowerCase())
      .map((item) => ({
        id: Number(item.id),
        account: String(item.account && item.account.login || 'GitHub account'),
        targetType: String(item.target_type || 'User'),
        repositorySelection: String(item.repository_selection || 'selected'),
        permissions: item.permissions && typeof item.permissions === 'object' ? item.permissions : {}
      }))
      .filter((item) => Number.isSafeInteger(item.id) && item.id > 0);
  }

  async function fetchInstallationRepositories(userId, installationId) {
    const installations = await listInstallations(userId);
    const installation = installations.find((item) => item.id === Number(installationId));
    if (!installation) {
      throw new Error('This GitHub App installation is not available to the connected account.');
    }
    const permissions = installation.permissions || {};
    if (permissions.contents !== 'read' || permissions.issues !== 'read' ||
        permissions.pull_requests !== 'read') {
      throw new Error('GitHub App needs Contents, Issues and Pull requests permissions set to Read-only. Open the installation settings and approve them.');
    }
    const user = getUser(userId);
    const token = await refreshUserToken(userId, user);
    const repositories = [];
    for (let page = 1; page <= 10 && repositories.length < MAX_GITHUB_REPOSITORIES; page += 1) {
      const payload = await githubRequest(
        '/user/installations/' + Number(installationId) + '/repositories?per_page=100&page=' + page,
        token
      );
      const items = Array.isArray(payload.repositories) ? payload.repositories : [];
      repositories.push(...items);
      if (items.length < 100) break;
    }
    return repositories.slice(0, MAX_GITHUB_REPOSITORIES).map((item) => ({
      id: Number(item.id),
      fullName: String(item.full_name || ''),
      private: item.private === true,
      defaultBranch: String(item.default_branch || 'main')
    })).filter((item) => Number.isSafeInteger(item.id) && item.id > 0 && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(item.fullName));
  }

  async function listRepositories(userId, installationId) {
    const user = getUser(userId);
    if (!user.githubConnector) throw new Error('Connect GitHub first using /connectors.');
    const repositories = await fetchInstallationRepositories(userId, installationId);
    user.githubConnector.pendingInstallationId = Number(installationId);
    await saveStore();
    return repositories;
  }

  async function selectRepository(userId, repositoryId) {
    const user = getUser(userId);
    const record = user.githubConnector;
    if (!record || !Number.isSafeInteger(Number(record.pendingInstallationId))) {
      throw new Error('Choose a GitHub App installation first.');
    }
    const repositories = await fetchInstallationRepositories(userId, record.pendingInstallationId);
    const selected = repositories.find((item) => item.id === Number(repositoryId));
    if (!selected) throw new Error('The repository is not included in this GitHub App installation.');
    record.installationId = Number(record.pendingInstallationId);
    record.selectedRepository = selected;
    record.pendingInstallationId = null;
    record.enabled = false;
    record.updatedAt = Date.now();
    await saveStore();
    tokenCache.clear();
    return selected;
  }

  function createAppJwt() {
    const config = getConfig();
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 8 * 60, iss: config.appId })).toString('base64url');
    const unsigned = header + '.' + payload;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    return unsigned + '.' + signer.sign(config.privateKey, 'base64url');
  }

  async function appRequest(path, jwt, method, body) {
    const response = await fetchImpl('https://api.github.com' + path, {
      method: method || 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + jwt,
        'x-github-api-version': GITHUB_API_VERSION,
        'content-type': 'application/json',
        'user-agent': 'TG-Nexus-GitHub-MCP'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    const raw = await response.text();
    let payload = {};
    try { payload = raw ? JSON.parse(raw) : {}; } catch {}
    if (!response.ok) {
      throw new Error('GitHub App API HTTP ' + response.status + ': ' +
        sanitizeGitHubError(payload && payload.message || raw || 'Request failed.'));
    }
    return payload;
  }

  async function getInstallationToken(userId) {
    requireConfigured();
    const user = getUser(userId);
    const record = user.githubConnector;
    if (!record || !record.accessToken || !record.selectedRepository ||
        !Number.isSafeInteger(Number(record.installationId))) {
      throw new Error('Connect GitHub and select a repository using /connectors.');
    }
    const selected = record.selectedRepository;
    const cacheKey = String(userId) + ':' + record.installationId + ':' + selected.id;
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

    const installations = await listInstallations(userId);
    const installation = installations.find((item) => item.id === Number(record.installationId));
    if (!installation) {
      throw new Error('The GitHub App is no longer installed for this account. Reinstall it and choose the repository again.');
    }
    const permissions = installation.permissions || {};
    if (permissions.contents !== 'read' || permissions.issues !== 'read' ||
        permissions.pull_requests !== 'read') {
      throw new Error('The GitHub App installation needs Contents, Issues and Pull requests set to Read-only.');
    }

    await refreshUserToken(userId, user);
    const repositoryStillAvailable = await fetchInstallationRepositories(userId, record.installationId);
    if (!repositoryStillAvailable.some((item) => item.id === Number(selected.id))) {
      throw new Error('The selected repository is no longer available to the GitHub App. Choose another repository.');
    }

    const jwt = createAppJwt();
    const payload = await appRequest(
      '/app/installations/' + Number(record.installationId) + '/access_tokens',
      jwt,
      'POST',
      {
        repository_ids: [Number(selected.id)],
        permissions: {
          contents: 'read',
          issues: 'read',
          pull_requests: 'read'
        }
      }
    );
    if (!payload.token) throw new Error('GitHub did not issue a repository-scoped installation token.');
    const expiresAt = payload.expires_at ? new Date(payload.expires_at).getTime() : Date.now() + 55 * 60_000;
    tokenCache.set(cacheKey, { token: payload.token, expiresAt });
    return payload.token;
  }

  async function createAiSession(userId) {
    const user = getUser(userId);
    const record = user.githubConnector;
    if (!record || record.enabled !== true || !record.selectedRepository) return null;
    const installationToken = await getInstallationToken(userId);
    const sdk = options.mcpSdk || require('@modelcontextprotocol/client');
    if (!sdk || typeof sdk.Client !== 'function' ||
        typeof sdk.StreamableHTTPClientTransport !== 'function') {
      throw new Error('The MCP TypeScript client package is unavailable on the server.');
    }

    const client = new sdk.Client(
      { name: 'tg-nexus-github-connector', version: '1.0.0' },
      {
        capabilities: {},
        versionNegotiation: { mode: 'auto' }
      }
    );
    const timeoutFetch = (input, init = {}) => {
      const timeout = AbortSignal.timeout(Math.max(5_000, Math.min(90_000, Number(options.toolTimeoutMs) || 30_000)));
      let signal = timeout;
      if (init.signal) {
        if (typeof AbortSignal.any === 'function') signal = AbortSignal.any([init.signal, timeout]);
        else if (init.signal.aborted) signal = init.signal;
      }
      return fetchImpl(input, { ...init, signal });
    };
    const transport = new sdk.StreamableHTTPClientTransport(new URL(GITHUB_MCP_URL), {
      requestInit: {
        headers: {
          authorization: 'Bearer ' + installationToken,
          'X-MCP-Toolsets': GITHUB_MCP_TOOLSETS,
          'X-MCP-Readonly': 'true',
          'X-MCP-Lockdown': 'true'
        }
      },
      fetch: timeoutFetch
    });

    try {
      await client.connect(transport);
      const response = await client.listTools();
      const remoteTools = Array.isArray(response && response.tools) ? response.tools : [];
      const filtered = remoteTools.filter(isReadOnlyTool).slice(0, MAX_MODEL_TOOLS);
      if (!filtered.length) {
        throw new Error('GitHub MCP server did not expose any supported read-only tools for this installation.');
      }
      const toolMap = new Map();
      const tools = [];
      for (const tool of filtered) {
        const functionName = modelToolName(tool.name);
        if (toolMap.has(functionName)) continue;
        toolMap.set(functionName, String(tool.name));
        tools.push({
          type: 'function',
          function: {
            name: functionName,
            description: ('GitHub read-only tool for ' + record.selectedRepository.fullName + '. ' +
              String(tool.description || 'Read GitHub repository information.')).slice(0, 1_000),
            parameters: safeToolSchema(tool.inputSchema)
          }
        });
      }

      return {
        tools,
        callTool: async (functionName, args) => {
          const remoteName = toolMap.get(String(functionName || ''));
          if (!remoteName) throw new Error('Unknown GitHub tool. Only tools discovered from the connected GitHub server can run.');
          const restrictedArgs = restrictToolArguments(remoteName, args, record.selectedRepository);
          const result = await client.callTool({
            name: remoteName,
            arguments: restrictedArgs
          });
          return formatMcpResult(result);
        },
        close: async () => {
          try {
            if (client && typeof client.close === 'function') await client.close();
            else if (transport && typeof transport.close === 'function') await transport.close();
          } catch {}
        }
      };
    } catch (error) {
      try {
        if (client && typeof client.close === 'function') await client.close();
        else if (transport && typeof transport.close === 'function') await transport.close();
      } catch {}
      throw new Error('GitHub MCP connection failed: ' + sanitizeGitHubError(error && error.message || error));
    }
  }

  function getStatus(userId) {
    const store = getStoreRef();
    if (!store || store.enabled === false) {
      return { configured: isConfigured(), connected: false, storageReady: false };
    }
    try {
      const user = store.getUser(String(userId));
      const record = user.githubConnector;
      return {
        configured: isConfigured(),
        connected: Boolean(record && record.login && record.accessToken),
        login: record && record.login ? String(record.login) : '',
        enabled: Boolean(record && record.enabled === true && record.selectedRepository),
        installationId: record && Number(record.installationId) || null,
        selectedRepository: record && record.selectedRepository ? record.selectedRepository.fullName : '',
        storageReady: true
      };
    } catch {
      return { configured: isConfigured(), connected: false, storageReady: false };
    }
  }

  async function disconnect(userId) {
    const user = getUser(userId);
    delete user.githubConnector;
    delete user.githubOAuthPending;
    await saveStore();
    for (const key of tokenCache.keys()) {
      if (key.startsWith(String(userId) + ':')) tokenCache.delete(key);
    }
    return true;
  }

  async function toggleEnabled(userId) {
    const user = getUser(userId);
    if (!user.githubConnector || !user.githubConnector.selectedRepository) {
      throw new Error('Choose a GitHub repository before enabling the connector.');
    }
    user.githubConnector.enabled = user.githubConnector.enabled !== true;
    user.githubConnector.updatedAt = Date.now();
    await saveStore();
    return user.githubConnector.enabled;
  }

  function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
  }

  async function handleOAuthCallback(req, res) {
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
    };
    const finish = (status, message) => {
      res.writeHead(status, headers);
      res.end('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>TG Nexus</title><body style="font:16px system-ui;max-width:36rem;margin:12vh auto;padding:24px"><h2>TG Nexus · GitHub</h2><p>' + escapeHtml(message) + '</p><p>You can close this page and return to Telegram.</p></body></html>');
    };

    try {
      requireConfigured();
      const url = new URL(req.url || '/', 'https://localhost');
      if (url.searchParams.has('error')) {
        finish(400, 'GitHub authorization was cancelled or denied. Return to Telegram and try again.');
        return true;
      }
      const code = String(url.searchParams.get('code') || '');
      const signedState = verifySignedState(url.searchParams.get('state'));
      if (!/^[A-Za-z0-9._-]{10,300}$/.test(code) || !signedState) {
        finish(400, 'The GitHub authorization response is invalid. Start the connection again from Telegram.');
        return true;
      }
      const user = getUser(signedState.userId);
      const pending = user.githubOAuthPending;
      if (!pending || Number(pending.expiresAt) <= Date.now() ||
          !safeEqualText(pending.nonceHash || '', sha256(signedState.nonce))) {
        finish(400, 'This GitHub authorization link has expired or was already used. Start again from Telegram.');
        return true;
      }
      delete user.githubOAuthPending;
      await saveStore();

      const tokenPayload = await exchangeOAuthCode(code, pending.codeVerifier);
      const profile = await githubRequest('/user', tokenPayload.access_token);
      if (!Number.isSafeInteger(Number(profile && profile.id)) ||
          !/^[A-Za-z0-9-]{1,39}$/.test(String(profile && profile.login || ''))) {
        throw new Error('GitHub returned an invalid account profile.');
      }
      user.githubConnector = {
        githubUserId: Number(profile.id),
        login: String(profile.login),
        accessToken: tokenPayload.access_token,
        accessTokenExpiresAt: Number.isFinite(Number(tokenPayload.expires_in))
          ? Date.now() + Number(tokenPayload.expires_in) * 1000 : null,
        refreshToken: tokenPayload.refresh_token || null,
        refreshTokenExpiresAt: Number.isFinite(Number(tokenPayload.refresh_token_expires_in))
          ? Date.now() + Number(tokenPayload.refresh_token_expires_in) * 1000 : null,
        installationId: null,
        selectedRepository: null,
        pendingInstallationId: null,
        enabled: false,
        updatedAt: Date.now()
      };
      await saveStore();

      const bot = getBot();
      if (bot && typeof bot.sendMessage === 'function') {
        try {
          await bot.sendMessage(signedState.userId,
            'GitHub подключён: @' + String(profile.login) +
            '. Теперь установите TG Nexus GitHub App на нужный репозиторий и выполните /connectors, чтобы выбрать его.');
        } catch {}
      }
      finish(200, 'GitHub account connected successfully.');
      return true;
    } catch (error) {
      finish(400, sanitizeGitHubError(error && error.message || error));
      return true;
    }
  }

  function getInstallUrl() {
    requireConfigured();
    return 'https://github.com/apps/' + getConfig().slug + '/installations/new';
  }

  return {
    isConfigured,
    configurationErrors,
    beginOAuth,
    handleOAuthCallback,
    listInstallations,
    listRepositories,
    selectRepository,
    getStatus,
    getInstallUrl,
    toggleEnabled,
    disconnect,
    createAiSession
  };
}

module.exports = {
  createGitHubMcpConnector,
  isReadOnlyTool,
  modelToolName,
  restrictToolArguments,
  safeToolSchema
};
