'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.BOT_TOKEN = 'unit-test-bot-token-never-used-in-production';
process.env.TG_NEXUS_GATEWAY_AUTH_REQUIRED = 'false';
const {
  MAX_INIT_DATA_AGE_SECONDS,
  createRateLimiter,
  createServer,
  isRetryableWebhookError,
  processTelegramUpdate,
  safeFileName,
  validateProductionRuntimeConfiguration,
  validateTelegramInitData
} = require('../server');
const { createLocalSandboxAgent } = require('../local-sandbox-agent');

function signInitData({ botToken, userId = 123456, authDate }) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('query_id', 'AAE-test-query');
  params.set('user', JSON.stringify({ id: userId, is_bot: false, first_name: 'Test' }));

  const checkString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => key + '=' + value)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secret).update(checkString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('accepts correctly signed, recent Telegram initData', () => {
  const token = process.env.BOT_TOKEN;
  const now = 1_800_000_000_000;
  const data = signInitData({ botToken: token, authDate: Math.floor(now / 1000) });
  assert.deepEqual(validateTelegramInitData(data, token, now), { id: 123456 });
});

test('rejects modified or incorrectly signed initData', () => {
  const token = process.env.BOT_TOKEN;
  const now = 1_800_000_000_000;
  const data = signInitData({ botToken: token, authDate: Math.floor(now / 1000) });
  assert.equal(validateTelegramInitData(data.replace('123456', '654321'), token, now), null);
});

test('rejects expired and future-dated Telegram initData', () => {
  const token = process.env.BOT_TOKEN;
  const now = 1_800_000_000_000;
  const nowSeconds = Math.floor(now / 1000);
  const expired = signInitData({
    botToken: token,
    authDate: nowSeconds - MAX_INIT_DATA_AGE_SECONDS - 1
  });
  const future = signInitData({ botToken: token, authDate: nowSeconds + 31 });
  assert.equal(validateTelegramInitData(expired, token, now), null);
  assert.equal(validateTelegramInitData(future, token, now), null);
});

test('rejects duplicate fields and oversized initData', () => {
  const token = process.env.BOT_TOKEN;
  const now = 1_800_000_000_000;
  const data = signInitData({ botToken: token, authDate: Math.floor(now / 1000) });
  assert.equal(validateTelegramInitData(data + '&auth_date=1800000000', token, now), null);
  assert.equal(validateTelegramInitData('x='.padEnd(17 * 1024, 'x'), token, now), null);
});

test('rate limiter enforces per-user and global limits and resets its window', () => {
  let now = 10_000;
  const check = createRateLimiter({
    limit: 2,
    globalLimit: 3,
    maxUsers: 5,
    windowMs: 60_000,
    now: () => now
  });

  assert.equal(check(1), true);
  assert.equal(check(1), true);
  assert.equal(check(1), false);
  assert.equal(check(2), true);
  assert.equal(check(3), false);
  now += 60_001;
  assert.equal(check(1), true);
});

test('sanitizes file names and prevents path components', () => {
  assert.equal(safeFileName('../../hello?.js'), 'hello_.js');
  assert.equal(safeFileName('..'), 'code.txt');
});


async function withListeningServer(server, callback) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    return await callback('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

async function postWebhook(baseUrl, update, secret) {
  const response = await fetch(baseUrl + '/telegram/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret
    },
    body: JSON.stringify(update)
  });
  return { status: response.status, body: await response.json() };
}

test('webhook forwards private text messages to the Telegram text bot', async () => {
  const secret = 'webhook-test-secret-32-characters';
  const message = {
    message_id: 55,
    text: '/add_chat',
    chat: { id: 123456, type: 'private' },
    from: { id: 123456, is_bot: false }
  };
  const update = { update_id: 9001, message };
  let received = null;
  const server = createServer({
    webhookDependencies: {
      webhookSecret: secret,
      botChat: {
        enqueueUpdate: async (incomingUpdate) => {
          received = incomingUpdate;
          return { accepted: true, duplicate: false };
        }
      }
    }
  });

  await withListeningServer(server, async (baseUrl) => {
    const result = await postWebhook(baseUrl, update, secret);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, queued: true, duplicate: false });
    assert.deepEqual(received, update);
  });
});

test('webhook returns a retryable failure when text-message handling cannot deliver a reply', async () => {
  const secret = 'webhook-test-secret-32-characters';
  const server = createServer({
    webhookDependencies: {
      webhookSecret: secret,
      botChat: {
        enqueueUpdate: async () => {
          const error = new Error('Temporary storage failure');
          error.status = 503;
          throw error;
        }
      }
    }
  });

  await withListeningServer(server, async (baseUrl) => {
    const result = await postWebhook(baseUrl, {
      update_id: 9002,
      message: {
        message_id: 56,
        text: '/add_chat',
        chat: { id: 123456, type: 'private' },
        from: { id: 123456, is_bot: false }
      }
    }, secret);
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, { ok: false, retryable: true });
  });
});

test('permanent Telegram 4xx errors are not classified for repeated delivery', () => {
  const permanent = new Error('Forbidden');
  permanent.telegramErrorCode = 403;
  const rateLimited = new Error('Too many requests');
  rateLimited.telegramErrorCode = 429;
  const unavailable = new Error('Gateway timeout');
  unavailable.telegramErrorCode = 504;

  assert.equal(isRetryableWebhookError(permanent), false);
  assert.equal(isRetryableWebhookError(rateLimited), true);
  assert.equal(isRetryableWebhookError(unavailable), true);
});


test('webhook does not acknowledge malformed update IDs', async () => {
  const secret = 'webhook-test-secret-32-characters';
  const server = createServer({
    webhookDependencies: {
      webhookSecret: secret,
      botChat: {
        enqueueUpdate: async () => {
          const error = new Error('Invalid update ID');
          error.status = 400;
          throw error;
        }
      }
    }
  });

  await withListeningServer(server, async (baseUrl) => {
    const result = await postWebhook(baseUrl, { message: { text: 'hello' } }, secret);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: false, retryable: false });
  });
});


async function postSync(baseUrl, payload, origin) {
  const headers = { 'content-type': 'application/json' };
  if (origin) headers.origin = origin;
  const response = await fetch(baseUrl + '/api/sync', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  return { status: response.status, body: await response.json() };
}

test('sync endpoint authenticates Telegram initData before reading private state', async () => {
  const bot = {
    store: { enabled: true },
    getSyncState() { return { initialized: true, apiKey: '', chats: [], settings: {} }; },
    applySyncState() { throw new Error('must not be called'); }
  };
  const server = createServer({ botChat: bot });

  await withListeningServer(server, async (baseUrl) => {
    const result = await postSync(baseUrl, { action: 'pull', initData: 'user=forged' });
    assert.equal(result.status, 401);
    assert.equal(result.body.ok, false);
  });
});

test('sync endpoint returns only the authenticated user state and accepts valid settings updates', async () => {
  const states = new Map();
  const applied = [];
  const bot = {
    store: { enabled: true },
    getSyncState(userId) {
      return states.get(String(userId)) || {
        initialized: false, apiBaseUrl: '', model: '', apiKey: '',
        settings: {}, activeChatId: null, chats: []
      };
    },
    applySyncState(userId, input) {
      applied.push({ userId, input });
      const current = this.getSyncState(userId);
      states.set(String(userId), {
        ...current,
        ...input,
        initialized: true,
        apiKey: current.apiKey || ''
      });
      return this.getSyncState(userId);
    }
  };
  const server = createServer({ botChat: bot });
  const token = process.env.BOT_TOKEN;
  const now = Date.now();
  const initData = signInitData({ botToken: token, userId: 987654, authDate: Math.floor(now / 1000) });

  await withListeningServer(server, async (baseUrl) => {
    const push = await postSync(baseUrl, {
      action: 'push',
      initData,
      state: {
        apiBaseUrl: 'https://provider.example/v1',
        model: 'provider/model',
        settings: { systemPrompt: 'Private test prompt', maxTokens: 444 },
        activeChatId: 'chat-sync',
        chats: [{ id: 'chat-sync', title: 'Sync test', messages: [] }]
      }
    });
    assert.equal(push.status, 200);
    assert.equal(push.body.ok, true);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].userId, 987654);
    assert.equal(push.body.state.settings.maxTokens, 444);
    assert.equal(push.body.state.chats[0].id, 'chat-sync');

    const pull = await postSync(baseUrl, { action: 'pull', initData });
    assert.equal(pull.status, 200);
    assert.equal(pull.body.state.model, 'provider/model');
    assert.equal(pull.body.state.chats[0].title, 'Sync test');
  });
});

async function postWebSearch(baseUrl, payload, origin) {
  const headers = { 'content-type': 'application/json' };
  if (origin) headers.origin = origin;
  const response = await fetch(baseUrl + '/api/web-search', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  return { status: response.status, body: await response.json() };
}

test('web search endpoint authenticates Telegram, requires consent and PRO, and normalizes HTTPS sources', async () => {
  const token = process.env.BOT_TOKEN;
  const now = Date.now();
  const initData = signInitData({
    botToken: token,
    userId: 987650,
    authDate: Math.floor(now / 1000)
  });
  const user = { termsAcceptedVersion: '2026-12-02-v1' };
  let upstreamRequest = null;
  const bot = {
    store: { enabled: true, getUser: () => user },
    getSyncState() {
      return { plan: { tier: 'pro', admin: false }, pro: { active: true } };
    }
  };
  const server = createServer({
    botChat: bot,
    webSearchDependencies: {
      endpoint: 'https://search.example/v1/search',
      apiKey: 'server-only-test-key',
      fetchImpl: async (url, request) => {
        assert.equal(url, 'https://search.example/v1/search');
        upstreamRequest = {
          headers: request.headers,
          body: JSON.parse(request.body)
        };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              { title: 'Verified source', url: 'https://example.com/article', content: 'Relevant excerpt.', published_date: '2026-11-28' },
              { title: 'Unsafe scheme', url: 'javascript:alert(1)', content: 'Must be discarded.' },
              { title: 'HTTP source', url: 'http://example.com/page', content: 'Must be discarded.' },
              { title: 'Second source', link: 'https://docs.example.com/page', snippet: 'Documentation excerpt.' }
            ]
          })
        };
      }
    }
  });

  await withListeningServer(server, async (baseUrl) => {
    const forged = await postWebSearch(baseUrl, { initData: 'user=forged', query: 'test query' });
    assert.equal(forged.status, 401);

    const result = await postWebSearch(baseUrl, { initData, query: 'TG Nexus web search' });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(upstreamRequest.body.query, 'TG Nexus web search');
    assert.equal(upstreamRequest.body.max_results, 5);
    assert.equal(upstreamRequest.headers.authorization, 'Bearer server-only-test-key');
    assert.deepEqual(result.body.results.map((item) => item.url), [
      'https://example.com/article',
      'https://docs.example.com/page'
    ]);
    assert.equal(JSON.stringify(result.body).includes('server-only-test-key'), false);
  });
});

test('web search rejects users without consent or PRO and falls back to built-in search without API config', async () => {
  const token = process.env.BOT_TOKEN;
  const initData = signInitData({
    botToken: token,
    userId: 987651,
    authDate: Math.floor(Date.now() / 1000)
  });
  let user = { termsAcceptedVersion: 'old-version' };
  let tier = 'pro';
  const bot = {
    store: { enabled: true, getUser: () => user },
    getSyncState() { return { plan: { tier }, pro: { active: tier === 'pro' } }; }
  };
  const searchCalls = [];
  const html = '<div class="result"><a class="result__a" href="https://example.com/today">Today</a>' +
    '<a class="result__snippet">Current date source excerpt.</a></div>';
  const server = createServer({
    botChat: bot,
    webSearchDependencies: {
      endpoint: '',
      fetchImpl: async (url, request) => {
        searchCalls.push({ url, request });
        return { ok: true, status: 200, text: async () => html };
      }
    }
  });

  await withListeningServer(server, async (baseUrl) => {
    const noConsent = await postWebSearch(baseUrl, { initData, query: 'search test' });
    assert.equal(noConsent.status, 403);
    assert.match(noConsent.body.error, /условия использования/i);

    user = { termsAcceptedVersion: '2026-12-02-v1' };
    tier = 'free';
    const noPro = await postWebSearch(baseUrl, { initData, query: 'search test' });
    assert.equal(noPro.status, 403);
    assert.match(noPro.body.error, /PRO/i);

    tier = 'pro';
    const fallback = await postWebSearch(baseUrl, { initData, query: 'search test' });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.ok, true);
    assert.equal(fallback.body.results[0].url, 'https://example.com/today');
    assert.equal(fallback.body.results[0].content, 'Current date source excerpt.');
    assert.equal(searchCalls.length, 1);
    assert.equal(searchCalls[0].url, 'https://html.duckduckgo.com/html/');
    assert.equal(searchCalls[0].request.method, 'POST');
    assert.match(searchCalls[0].request.body, /q=search\+test/);
  });
});


test('chosen_inline_result updates are dispatched to the inline handler without a chat message', async () => {
  const received = [];
  const fakeBot = { async handleChosenInlineResult(result) { received.push(result); } };
  const chosen = {
    from: { id: 123456 },
    result_id: '0123456789abcdef01234567',
    inline_message_id: 'inline-message-id',
    query: 'one-shot prompt'
  };
  await processTelegramUpdate({ update_id: 22, chosen_inline_result: chosen }, fakeBot);
  assert.deepEqual(received, [chosen]);
});

test('inline fallback callbacks are routed before normal private-chat callback checks', async () => {
  const received = [];
  const fakeBot = { async handleInlineFallbackCallback(query) { received.push(query); } };
  const query = {
    id: 'inline-callback',
    data: 'ia:0123456789abcdef01234567',
    from: { id: 123456 },
    inline_message_id: 'inline-message-id'
  };
  await processTelegramUpdate({ update_id: 23, callback_query: query }, fakeBot);
  assert.deepEqual(received, [query]);
});

test('successful_payment message updates reach the PRO entitlement handler', async () => {
  const received = [];
  const user = { termsAcceptedVersion: '2026-12-02-v1' };
  const fakeBot = {
    store: {
      enabled: true,
      getUser() { return user; }
    },
    ensureTrial(userId) { assert.equal(userId, 123456); },
    async handleSuccessfulPayment(message) { received.push(message); }
  };
  const paymentMessage = {
    message_id: 12,
    chat: { id: 123456, type: 'private' },
    from: { id: 123456, is_bot: false },
    successful_payment: {
      invoice_payload: 'tgnexuspro1_test',
      currency: 'XTR',
      total_amount: 49,
      telegram_payment_charge_id: 'telegram-charge-server-test'
    }
  };

  await processTelegramUpdate({ update_id: 12, message: paymentMessage }, fakeBot);
  assert.deepEqual(received, [paymentMessage]);
});

test('Telegram callback_query updates reach the bot settings handler', async () => {
  const received = [];
  const fakeBot = {
    store: {
      enabled: true,
      getUser() { return { termsAcceptedVersion: '2026-12-02-v1' }; }
    },
    async handleCallbackQuery(query) { received.push(query); }
  };
  const query = {
    id: 'callback-test',
    data: 'tn:search',
    from: { id: 123456 },
    message: { message_id: 5, chat: { id: 123456, type: 'private' } }
  };
  await processTelegramUpdate({ update_id: 11, callback_query: query }, fakeBot);
  assert.deepEqual(received, [query]);
});

test('sync endpoint blocks browser origins outside the configured Mini App origin', async () => {
  const bot = {
    store: { enabled: true },
    getSyncState() { return { initialized: false, chats: [], settings: {} }; },
    applySyncState() { return {}; }
  };
  const server = createServer({ botChat: bot });

  await withListeningServer(server, async (baseUrl) => {
    const result = await postSync(baseUrl, { action: 'pull', initData: 'forged' }, 'https://malicious.example');
    assert.equal(result.status, 403);
    assert.equal(result.body.ok, false);
  });
});


test('/start asks for a language before showing the agreement', async () => {
  const user = {};
  const sent = [];
  const bot = {
    store: { enabled: true, getUser: () => user, save() {} },
    async sendRichMessage(chatId, richMessage) { sent.push({ chatId, richMessage }); }
  };
  await processTelegramUpdate({
    message: {
      message_id: 90,
      text: '/start',
      chat: { id: 123456, type: 'private' },
      from: { id: 123456, is_bot: false }
    }
  }, bot);

  assert.equal(sent.length, 1);
  const blocks = sent[0].richMessage.blocks;
  assert.equal(blocks[0].text, 'TG Nexus language');
  const buttons = blocks.filter((block) => block.type === 'buttons')[0].buttons;
  assert.deepEqual(buttons.map((button) => button.callback_data), [
    'language:set:en',
    'language:set:uk'
  ]);
  assert.equal(user.language, undefined);
});

test('/help describes the Telegram bot instead of the removed Mini App', async () => {
  const user = { language: 'en', termsAcceptedVersion: '2026-12-02-v1' };
  const sent = [];
  const bot = {
    store: { enabled: true, getUser: () => user },
    async sendMessage(chatId, text, options) { sent.push({ chatId, text, options }); }
  };
  await processTelegramUpdate({
    message: {
      message_id: 94,
      text: '/help',
      chat: { id: 123456, type: 'private' },
      from: { id: 123456, is_bot: false }
    }
  }, bot);

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /works directly in this Telegram chat/i);
  assert.match(sent[0].text, /\/info/);
  assert.match(sent[0].text, /https:\/\/t\.me\/TG_Nexus_official/);
  assert.doesNotMatch(sent[0].text, /Mini App/i);
});

test('language selection is persisted and opens the Ukrainian agreement', async () => {
  const user = {};
  const sent = [];
  let saves = 0;
  const bot = {
    store: {
      enabled: true,
      getUser: () => user,
      save() { saves += 1; }
    },
    async answerCallbackQuery() {},
    async sendRichMessage(chatId, richMessage) { sent.push({ chatId, richMessage }); }
  };
  await processTelegramUpdate({
    callback_query: {
      id: 'language-uk',
      data: 'language:set:uk',
      from: { id: 123456, is_bot: false },
      message: { message_id: 91, chat: { id: 123456, type: 'private' } }
    }
  }, bot);

  assert.equal(user.language, 'uk');
  assert.equal(saves, 1);
  assert.equal(sent.length, 1);
  const blocks = sent[0].richMessage.blocks;
  assert.equal(blocks[0].text, 'Вітаємо в TG Nexus!');
  const buttons = blocks.filter((block) => block.type === 'buttons');
  assert.match(buttons[0].buttons[0].url, /terms\.html\?lang=uk$/);
  assert.match(buttons[0].buttons[1].url, /privacy\.html\?lang=uk$/);
  assert.equal(buttons[1].buttons[0].callback_data, 'terms:accept:2026-12-02-v1');
  assert.equal(buttons[2].buttons[0].callback_data, 'terms:decline:2026-12-02-v1');
});

test('private bot messages remain blocked until the current terms version is accepted', async () => {
  const user = { language: 'en' };
  const sent = [];
  const handled = [];
  const bot = {
    store: { enabled: true, getUser: () => user, save() {} },
    async sendMessage(chatId, text, options) { sent.push({ chatId, text, options }); },
    async handleMessage(message) { handled.push(message); }
  };
  const message = {
    message_id: 92,
    text: 'Hello',
    chat: { id: 123456, type: 'private' },
    from: { id: 123456, is_bot: false }
  };

  await processTelegramUpdate({ message }, bot);
  assert.equal(handled.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Terms of Service/);

  user.termsAcceptedVersion = '2026-12-02-v1';
  await processTelegramUpdate({ message: { ...message, message_id: 93 } }, bot);
  assert.equal(handled.length, 1);
});

test('unaccepted users are shown the language selector instead of opening settings callbacks', async () => {
  const user = {};
  const sent = [];
  const handled = [];
  const bot = {
    store: { enabled: true, getUser: () => user, save() {} },
    async sendRichMessage(chatId, richMessage) { sent.push({ chatId, richMessage }); },
    async handleCallbackQuery(query) { handled.push(query); }
  };
  await processTelegramUpdate({
    callback_query: {
      id: 'pre-consent-settings',
      data: 'tn:refresh',
      from: { id: 123456, is_bot: false },
      message: { message_id: 10, chat: { id: 123456, type: 'private' } }
    }
  }, bot);
  assert.equal(handled.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].richMessage.blocks[0].text, 'TG Nexus language');
});

test('terms acceptance callback saves consent and shows the localized welcome', async () => {
  const user = { language: 'uk' };
  const sent = [];
  let saves = 0;
  let trials = 0;
  const bot = {
    store: {
      enabled: true,
      getUser: () => user,
      save() { saves += 1; }
    },
    async answerCallbackQuery() {},
    async sendRichMessage(chatId, richMessage) { sent.push({ chatId, richMessage }); },
    async ensureTrial(userId) { assert.equal(userId, 123456); trials += 1; }
  };
  await processTelegramUpdate({
    callback_query: {
      id: 'terms-accept',
      data: 'terms:accept:2026-12-02-v1',
      from: { id: 123456, is_bot: false },
      message: { message_id: 11, chat: { id: 123456, type: 'private' } }
    }
  }, bot);

  assert.equal(user.termsAcceptedVersion, '2026-12-02-v1');
  assert.ok(user.termsAcceptedAt);
  assert.equal(saves, 1);
  assert.equal(trials, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].richMessage.blocks[0].text, 'З поверненням до TG Nexus!');
});




test('serves the AI device agent and relays sandbox jobs without executing them on the server', async () => {
  const agent = createLocalSandboxAgent();
  const pairingUrl = agent.createPairingUrl('123456', 'https://service.example');
  const ticket = new URLSearchParams(new URL(pairingUrl).hash.replace(/^#/, '')).get('ticket');
  const server = createServer({ localSandboxAgent: agent });

  await withListeningServer(server, async (baseUrl) => {
    const pageResponse = await fetch(baseUrl + '/sandbox-agent');
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get('content-type'), /text\/html/i);
    assert.match(pageResponse.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.match(await pageResponse.text(), /Локальный исполнитель ИИ/);

    const scriptResponse = await fetch(baseUrl + '/sandbox-agent.js');
    assert.equal(scriptResponse.status, 200);
    const script = await scriptResponse.text();
    assert.match(script, /api\/sandbox-agent\/next/);
    assert.match(script, /api\/sandbox-agent\/status/);
    assert.match(script, /activeCancel\(\)/);
    assert.match(script, /setAttribute\('sandbox','allow-scripts'\)/);
    assert.doesNotMatch(script, /id="source"|textarea/);

    const runtimeResponse = await fetch(baseUrl + '/sandbox-runtime.html');
    assert.equal(runtimeResponse.status, 200);
    assert.match(runtimeResponse.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.match(runtimeResponse.headers.get('content-security-policy'), /worker-src blob:/);
    const runtime = await runtimeResponse.text();
    assert.match(runtime, /new Worker\(objectUrl\)/);
    assert.match(runtime, /worker\.terminate\(\)/);
    assert.match(runtime, /blocked\('fetch'\)/);
    assert.match(runtime, /disableWorkerStorage/);

    const removedEditor = await fetch(baseUrl + '/sandbox');
    assert.equal(removedEditor.status, 404);

    const connectResponse = await fetch(baseUrl + '/api/sandbox-agent/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket })
    });
    assert.equal(connectResponse.status, 200);
    const connected = await connectResponse.json();
    assert.ok(connected.sessionToken);
    const statusResponse = await fetch(baseUrl + '/api/sandbox-agent/status', {
      headers: { authorization: 'Bearer ' + connected.sessionToken }
    });
    assert.equal(statusResponse.status, 200);
    assert.equal((await statusResponse.json()).connected, true);

    const pending = agent.execute('123456', 'return 6 * 7;', { timeoutMs: 5_000 });
    const taskResponse = await fetch(baseUrl + '/api/sandbox-agent/next', {
      headers: { authorization: 'Bearer ' + connected.sessionToken }
    });
    assert.equal(taskResponse.status, 200);
    const task = await taskResponse.json();
    assert.equal(task.job.code, 'return 6 * 7;');

    const resultResponse = await fetch(baseUrl + '/api/sandbox-agent/result', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + connected.sessionToken
      },
      body: JSON.stringify({ jobId: task.job.id, status: 'ok', output: '42' })
    });
    assert.equal(resultResponse.status, 200);
    assert.deepEqual(await pending, { status: 'ok', output: '42' });

    await fetch(baseUrl + '/api/sandbox-agent/disconnect', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + connected.sessionToken }
    });
    const expiredResponse = await fetch(baseUrl + '/api/sandbox-agent/next', {
      headers: { authorization: 'Bearer ' + connected.sessionToken }
    });
    assert.equal(expiredResponse.status, 401);
    const expiredStatus = await fetch(baseUrl + '/api/sandbox-agent/status', {
      headers: { authorization: 'Bearer ' + connected.sessionToken }
    });
    assert.equal(expiredStatus.status, 401);
  });
});


function validRenderProductionConfiguration(overrides = {}) {
  return {
    BOT_TOKEN: '123456:unit-test-production-token',
    TELEGRAM_TEST_SERVER: 'false',
    RENDER_EXTERNAL_URL: 'https://tg-shell-bot-api.onrender.com',
    TG_NEXUS_GATEWAY_AUTH_REQUIRED: 'true',
    TG_NEXUS_GATEWAY_SECRET: 'gateway-production-secret-0123456789-abcdef',
    WEBHOOK_SECRET: 'webhook-production-secret-0123456789-abcdef',
    PUBLIC_BASE_URL: 'https://tg-nexus-prod-gateway.tgnexus.workers.dev',
    ...overrides
  };
}

test('production runtime requires the Cloudflare Gateway on Render and refuses Telegram Test Server mode', () => {
  assert.equal(validateProductionRuntimeConfiguration(validRenderProductionConfiguration()), true);

  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      TELEGRAM_TEST_SERVER: 'true'
    })),
    /TELEGRAM_TEST_SERVER=true/
  );
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      TG_NEXUS_GATEWAY_AUTH_REQUIRED: 'false'
    })),
    /TG_NEXUS_GATEWAY_AUTH_REQUIRED=true/
  );
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      TG_NEXUS_GATEWAY_SECRET: 'too-short'
    })),
    /TG_NEXUS_GATEWAY_SECRET/
  );
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      WEBHOOK_SECRET: ''
    })),
    /WEBHOOK_SECRET/
  );
});

test('production webhook URL must be a separate clean HTTPS Gateway origin', () => {
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      PUBLIC_BASE_URL: 'https://tg-shell-bot-api.onrender.com'
    })),
    /production Cloudflare Gateway/
  );
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      PUBLIC_BASE_URL: 'http://tg-nexus-prod-gateway.tgnexus.workers.dev'
    })),
    /HTTPS origins/
  );
  assert.throws(
    () => validateProductionRuntimeConfiguration(validRenderProductionConfiguration({
      PUBLIC_BASE_URL: 'https://tg-nexus-prod-gateway.tgnexus.workers.dev/path'
    })),
    /HTTPS origins/
  );
});

test('local production development requires a bot token but not Render Gateway secrets', () => {
  assert.equal(validateProductionRuntimeConfiguration({
    BOT_TOKEN: '123456:local-production-dev-token',
    TELEGRAM_TEST_SERVER: 'false'
  }), true);
  assert.throws(
    () => validateProductionRuntimeConfiguration({ TELEGRAM_TEST_SERVER: 'false' }),
    /requires BOT_TOKEN/
  );
});

test('production Gateway rejects direct application routes and limits direct health to a liveness response', async () => {
  const gatewaySecret = 'gateway-production-secret-0123456789-abcdef';
  const server = createServer({ gatewayAuthRequired: true, gatewaySecret });

  await withListeningServer(server, async (baseUrl) => {
    const directHealth = await fetch(baseUrl + '/health');
    assert.equal(directHealth.status, 200);
    assert.deepEqual(await directHealth.json(), {
      ok: true,
      service: 'telegram-bot-api'
    });

    const directReady = await fetch(baseUrl + '/health/ready');
    assert.equal(directReady.status, 403);

    const directWebhook = await fetch(baseUrl + '/telegram/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 1 })
    });
    assert.equal(directWebhook.status, 403);

    const wrong = await fetch(baseUrl + '/health/ready', {
      headers: { 'x-tg-nexus-gateway': 'wrong-production-secret-0123456789' }
    });
    assert.equal(wrong.status, 403);

    const accepted = await fetch(baseUrl + '/health', {
      headers: { 'x-tg-nexus-gateway': gatewaySecret }
    });
    assert.equal(accepted.status, 200);
    const payload = await accepted.json();
    assert.equal(payload.ok, true);
    assert.ok(payload.configuration);
    assert.ok(payload.telegramWebhook);
  });
});
