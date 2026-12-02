'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGitHubMcpConnector } = require('../connectors/github-mcp');

function jsonResponse(value, status = 200) {
  const raw = JSON.stringify(value);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return value; },
    async text() { return raw; }
  };
}

test('each Telegram user authorizes and stores an independent GitHub account', async () => {
  const envNames = [
    'GITHUB_APP_ID',
    'GITHUB_APP_SLUG',
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_CALLBACK_URL'
  ];
  const previousEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    GITHUB_APP_ID: '123456',
    GITHUB_APP_SLUG: 'tg-nexus-app',
    GITHUB_CLIENT_ID: 'Iv1.test-client',
    GITHUB_CLIENT_SECRET: 'test-client-secret',
    GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\ntest-only\n-----END PRIVATE KEY-----',
    GITHUB_CALLBACK_URL: 'https://tg-nexus.example/github/callback'
  });

  try {
    const users = new Map();
    const store = {
      enabled: true,
      getUser(id) {
        const key = String(id);
        if (!users.has(key)) users.set(key, { id: key });
        return users.get(key);
      },
      save() {}
    };
    const fetchImpl = async (url, request = {}) => {
      if (String(url) === 'https://github.com/login/oauth/access_token') {
        const body = JSON.parse(request.body);
        return jsonResponse({ access_token: 'oauth-token-' + body.code });
      }
      if (String(url) === 'https://api.github.com/user') {
        const token = request.headers.authorization.replace(/^Bearer\s+/i, '');
        if (token === 'oauth-token-alice-code') {
          return jsonResponse({ id: 101, login: 'alice-github' });
        }
        if (token === 'oauth-token-bob-code-123-123') {
          return jsonResponse({ id: 202, login: 'bob-github' });
        }
      }
      throw new Error('Unexpected test request: ' + String(url));
    };
    const connector = createGitHubMcpConnector({
      encryptionKey: 'ef'.repeat(32),
      getStore: () => store,
      fetchImpl
    });

    assert.equal(connector.isConfigured(), true);

    const aliceUrl = new URL(await connector.beginOAuth('1001'));
    const bobUrl = new URL(await connector.beginOAuth('2002'));
    const aliceState = aliceUrl.searchParams.get('state');
    const bobState = bobUrl.searchParams.get('state');

    assert.notEqual(aliceState, bobState);
    assert.equal(aliceState.split('.')[0], '1001');
    assert.equal(bobState.split('.')[0], '2002');

    function responseRecorder() {
      return {
        status: 0,
        headers: {},
        body: '',
        writeHead(status, headers) {
          this.status = status;
          this.headers = headers;
        },
        end(body) {
          this.body = body;
        }
      };
    }

    const aliceResponse = responseRecorder();
    const bobResponse = responseRecorder();
    await connector.handleOAuthCallback({
      url: '/github/callback?code=alice-code&state=' + encodeURIComponent(aliceState)
    }, aliceResponse);
    await connector.handleOAuthCallback({
      url: '/github/callback?code=bob-code-123&state=' + encodeURIComponent(bobState)
    }, bobResponse);

    assert.equal(aliceResponse.status, 200);
    assert.equal(bobResponse.status, 200);
    assert.equal(connector.getStatus('1001').login, 'alice-github');
    assert.equal(connector.getStatus('2002').login, 'bob-github');
    assert.notEqual(
      users.get('1001').githubConnector.accessToken,
      users.get('2002').githubConnector.accessToken
    );
    assert.equal(users.get('1001').githubConnector.selectedRepository, null);
    assert.equal(users.get('2002').githubConnector.selectedRepository, null);

    await connector.disconnect('1001');
    assert.equal(connector.getStatus('1001').connected, false);
    assert.equal(connector.getStatus('2002').connected, true);
    assert.equal(connector.getStatus('2002').login, 'bob-github');
  } finally {
    for (const name of envNames) {
      if (previousEnv[name] === undefined) delete process.env[name];
      else process.env[name] = previousEnv[name];
    }
  }
});
