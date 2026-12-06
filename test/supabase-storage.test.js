'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSupabaseRelationalStorage, createEncryptedStore } = require('../bot-chat');
const { customProviderCredentialId } = require('../provider-credential-id');

const ENCRYPTION_KEY = 'ab'.repeat(32);
const PROJECT_URL = 'https://zejjbvqlzjthglnwamka.supabase.co';
const SERVICE_KEY = 'service-role-test-key-not-a-real-secret';

function emptySnapshot() {
  return {
    users: [],
    user_settings: [],
    provider_credentials: [],
    chats: [],
    messages: [],
    telegram_topics: [],
    user_pro_status: [],
    payments: [],
    integrations: [],
    integration_oauth_sessions: [],
    telegram_updates: [],
    telegram_outbox: [],
    promo_codes: [],
    promo_redemptions: [],
    admin_logs: []
  };
}

function createFakeSupabase() {
  const state = emptySnapshot();
  const calls = [];
  const fetchImpl = async (url, request) => {
    calls.push({ url: String(url), request });
    const method = String(url).split('/').pop();
    if (method === 'tn_export_storage_snapshot') {
      return new Response(JSON.stringify(state), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    const body = JSON.parse(request.body || '{}');
    if (method === 'tn_sync_user_snapshot' || method === 'tn_sync_user_snapshot_v2') {
      const p = body.p_snapshot;
      const replace = (key, rows) => {
        state[key] = (state[key] || []).filter((row) =>
          String(row.telegram_user_id) !== String(body.p_user_id));
        state[key].push(...rows);
      };
      replace('users', [p.user]);
      replace('user_settings', [p.settings]);
      replace('provider_credentials', method === 'tn_sync_user_snapshot_v2'
        ? (Array.isArray(p.credentials) ? p.credentials : [])
        : p.credential ? [p.credential] : []);
      replace('chats', p.chats);
      replace('messages', p.messages);
      replace('telegram_topics', p.telegram_topics.map((row) => ({ ...row, telegram_user_id: body.p_user_id })));
      replace('user_pro_status', [{ telegram_user_id: body.p_user_id, ...p.pro_status }]);
      replace('payments', p.payments);
      replace('promo_redemptions', p.promo_redemptions.map((row) => ({ ...row, telegram_user_id: body.p_user_id })));
      replace('integrations', p.integration ? [{ ...p.integration, telegram_user_id: body.p_user_id, provider_id: 'github' }] : []);
      replace('integration_oauth_sessions', p.oauth_session ? [{ ...p.oauth_session, telegram_user_id: body.p_user_id, provider_id: 'github' }] : []);
    } else if (method === 'tn_sync_queue_snapshot') {
      state.telegram_updates = body.p_snapshot.updates;
      state.telegram_outbox = body.p_snapshot.outbox;
    } else if (method === 'tn_sync_global_snapshot') {
      state.promo_codes = body.p_snapshot.promo_codes;
      state.promo_redemptions = [
        ...state.promo_redemptions.filter((row) =>
          !body.p_snapshot.promo_redemptions.some((next) =>
            next.code === row.code && String(next.telegram_user_id) === String(row.telegram_user_id))),
        ...body.p_snapshot.promo_redemptions
      ];
      state.admin_logs = body.p_snapshot.admin_logs;
    } else {
      throw new Error('Unexpected Supabase RPC: ' + method);
    }

    return new Response(null, { status: 204 });
  };

  return {
    state,
    calls,
    fetchImpl,
    createStorage(key = ENCRYPTION_KEY) {
      return createSupabaseRelationalStorage({
        url: PROJECT_URL,
        serviceRoleKey: SERVICE_KEY,
        encryptionKey: key,
        fetchImpl
      });
    }
  };
}

test('Supabase storage rejects missing credentials and unsafe endpoints', () => {
  assert.throws(() => createSupabaseRelationalStorage({
    url: PROJECT_URL,
    encryptionKey: ENCRYPTION_KEY
  }), /SUPABASE_SERVICE_ROLE_KEY/);

  assert.throws(() => createSupabaseRelationalStorage({
    url: 'http://example.supabase.co',
    serviceRoleKey: SERVICE_KEY,
    encryptionKey: ENCRYPTION_KEY
  }), /HTTPS/);

  assert.throws(() => createSupabaseRelationalStorage({
    url: PROJECT_URL,
    serviceRoleKey: 'sb_publishable_test_only_not_a_real_key',
    encryptionKey: ENCRYPTION_KEY
  }), /server-side secret key/);
});

test('relational adapter encrypts user, message, provider, GitHub and queue payloads and restores them', async () => {
  const fake = createFakeSupabase();
  const storage = fake.createStorage();
  const empty = await storage.loadState();
  assert.deepEqual(Object.keys(empty.users), []);
  assert.equal(empty.version, 1);

  const userId = '781002';
  const chatId = '8ea3a7d0-7d9b-4ae9-a7e3-c56d6fc55d2a';
  const messageId = '3c6d35ac-a3e7-4c57-a6d3-d574f5fa1120';
  const now = Date.now();
  const user = {
    id: userId,
    createdAt: now - 10_000,
    language: 'en',
    termsAcceptedVersion: '2026-11',
    termsAcceptedAt: new Date(now - 5_000).toISOString(),
    apiKey: 'provider-secret-value',
    apiProviderId: 'provider-' + 'x'.repeat(100),
    providerApiKeys: {
      openrouter: { key: 'openrouter-provider-secret-value', savedAt: now - 20_000 },
      ['provider-' + 'x'.repeat(63)]: { key: 'provider-secret-value', savedAt: now - 10_000 }
    },
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiBaseUrlExplicit: true,
    apiProtocol: 'openai',
    apiAuthType: 'bearer',
    modelsEndpoint: true,
    model: 'deepseek-chat',
    modelExplicit: true,
    activeChatId: chatId,
    settings: {
      systemPrompt: 'private custom system prompt',
      internetSearch: true,
      sandbox: true,
      agentCount: 3,
      maxTokens: 4096,
      requestTimeoutSeconds: 600,
      privateCustomOption: 'not public'
    },
    chats: [{
      id: chatId,
      title: 'Private chat',
      model: 'deepseek-chat',
      createdAt: now - 9_000,
      updatedAt: now,
      messages: [{
        id: messageId,
        role: 'user',
        content: 'private message contents',
        createdAt: now - 2_000,
        attachments: [{ type: 'image', fileId: 'telegram-file-id' }]
      }]
    }],
    telegramTopics: { welcome: 11, settings: 12, chats: { [chatId]: 13 } },
    pro: {
      expiresAt: now + 86_400_000,
      trialStartedAt: now - 1000,
      trialExpiresAt: now + 86_400_000,
      payments: [{
        telegramPaymentChargeId: 'telegram-charge-unique',
        amount: 199,
        currency: 'XTR',
        days: 31,
        paidAt: now - 500,
        expiresAt: now + 86_400_000
      }],
      promoRedemptions: [{ code: 'WELCOME2026', redeemedAt: now - 100 }]
    },
    pendingStarPayments: [{
      payload: 'tgnexuspro1_pending',
      amount: 70,
      currency: 'XTR',
      days: 7,
      createdAt: now,
      expiresAt: now + 60_000
    }],
    githubConnector: {
      id: '12345',
      login: 'example-user',
      accessToken: 'github-access-token-private',
      refreshToken: 'github-refresh-token-private',
      accessTokenExpiresAt: now + 60_000,
      refreshTokenExpiresAt: now + 600_000,
      enabled: true,
      selectedRepository: { id: 9001, fullName: 'example/private-repo', private: true }
    },
    githubOAuthPending: {
      nonceHash: 'nonce-hash-value',
      codeVerifier: 'github-pkce-verifier-private',
      expiresAt: now + 60_000
    },
    modelCatalogState: { search: 'keep this setting' }
  };

  const longChargeId = 'legacy-charge-' + 'x'.repeat(300);
  user.pro.payments.push({
    telegramPaymentChargeId: longChargeId,
    amount: 199,
    currency: 'XTR',
    days: 31,
    paidAt: now - 400,
    expiresAt: now + 172800000
  });

  await storage.syncUser(userId, user);
  const userCall = fake.calls.find((call) => call.url.endsWith('/tn_sync_user_snapshot_v2'));
  const normalizedPayments = JSON.parse(userCall.request.body).p_snapshot.payments;
  assert.ok(normalizedPayments.every((payment) => payment.invoice_payload.length <= 128));
  assert.ok(normalizedPayments.every((payment) => !payment.refund_status || payment.refund_status.length <= 24));
  assert.ok(userCall);
  const userSnapshot = JSON.parse(userCall.request.body).p_snapshot;
  assert.ok(userSnapshot.settings.api_provider_id.length <= 64);
  assert.equal(userSnapshot.credentials.length, 2);
  assert.ok(userSnapshot.credentials.every((item) => item.created_at));
  const userPayload = JSON.stringify(userSnapshot);
  for (const secret of [
    'provider-secret-value',
    'openrouter-provider-secret-value',
    'private custom system prompt',
    'private message contents',
    'github-access-token-private',
    'github-refresh-token-private',
    'github-pkce-verifier-private'
  ]) {
    assert.equal(userPayload.includes(secret), false, secret + ' must not be sent in plaintext.');
  }

  const pendingUpdate = {
    updateId: 1201,
    userKey: 'queue-user-' + 'q'.repeat(200),
    update: { update_id: 1201, message: { from: { id: 7770001 }, text: 'private Telegram update' } },
    status: 'queued',
    attempts: 2,
    lastErrorCode: 503,
    lastErrorName: 'TelegramGatewayError',
    lastFailedAt: now - 750,
    nextAttemptAt: now + 500,
    createdAt: now - 1000,
    outbox: [{
      chatId: Number(userId),
      kind: 'message',
      text: 'private pending Telegram response',
      options: {},
      status: 'pending',
      createdAt: now
    }]
  };
  await storage.syncQueue({
    queue: [pendingUpdate, {
      ...pendingUpdate,
      updateId: 1202,
      update: { update_id: 1202, message: { text: 'later Telegram update' } },
      createdAt: now + 1000,
      outbox: []
    }],
    processedUpdateIds: [1200],
    deadLetterUpdates: [{
      updateId: 1199,
      userKey: userId,
      attempts: 8,
      errorCode: 500,
      errorName: 'QueueError' + 'e'.repeat(200),
      failedAt: now - 10_000
    }]
  });

  const queueCall = fake.calls.find((call) => call.url.endsWith('/tn_sync_queue_snapshot'));
  const queueSnapshot = JSON.parse(queueCall.request.body).p_snapshot;
  assert.ok(queueSnapshot.updates.every((item) => item.processing_key.length <= 96));
  assert.ok(queueSnapshot.updates.every((item) => !item.last_error_name || item.last_error_name.length <= 96));
  assert.ok(queueSnapshot.updates.every((item) => !item.locked_by || item.locked_by.length <= 128));
  assert.equal(queueSnapshot.updates.find((item) => item.telegram_update_id === 1201)?.telegram_user_id, 7770001);
  assert.equal(queueSnapshot.updates.find((item) => item.telegram_update_id === 1202)?.telegram_user_id, null);
  const queuePayload = JSON.stringify(queueSnapshot);
  assert.equal(queuePayload.includes('private Telegram update'), false);
  assert.equal(queuePayload.includes('private pending Telegram response'), false);
  assert.equal(Object.hasOwn(JSON.parse(queueCall.request.body).p_snapshot.outbox[0], 'id'), false);

  await storage.syncGlobal({
    promocodes: {
      WELCOME2026: {
        days: 7,
        maxUses: 25,
        enabled: true,
        createdAt: now - 5000,
        createdBy: userId,
        redemptions: [{ userId, redeemedAt: now - 100 }]
      }
    },
    adminLogs: [{
      at: now,
      actorId: userId,
      action: 'test',
      targetId: userId,
      summary: 'Storage adapter test'
    }]
  });

  const restored = storage.fromSnapshot(fake.state);
  const restoredUser = restored.users[userId];
  assert.ok(restoredUser);
  assert.equal(restoredUser.apiKey, 'provider-secret-value');
  assert.equal(restoredUser.providerApiKeys.openrouter.key, 'openrouter-provider-secret-value');
  assert.equal(restoredUser.providerApiKeys['provider-' + 'x'.repeat(55)].key, 'provider-secret-value');
  assert.equal(restoredUser.providerApiKeys.openrouter.savedAt, now - 20_000);
  assert.equal(restoredUser.settings.systemPrompt, 'private custom system prompt');
  assert.equal(restoredUser.settings.privateCustomOption, 'not public');
  assert.equal(restoredUser.chats[0].id, chatId);
  assert.equal(restoredUser.chats[0].messages[0].id, messageId);
  assert.equal(restoredUser.chats[0].messages[0].content, 'private message contents');
  assert.equal(restoredUser.chats[0].messages[0].attachments[0].fileId, 'telegram-file-id');
  assert.equal(restoredUser.activeChatId, chatId);
  assert.equal(restoredUser.telegramTopics.chats[chatId], 13);
  assert.equal(restoredUser.githubConnector.accessToken, 'github-access-token-private');
  assert.equal(restoredUser.githubOAuthPending.codeVerifier, 'github-pkce-verifier-private');
  assert.equal(restoredUser.pendingStarPayments[0].payload, 'tgnexuspro1_pending');
  assert.equal(restoredUser.pro.payments[0].telegramPaymentChargeId, 'telegram-charge-unique');
  assert.equal(restoredUser.pro.payments[1].telegramPaymentChargeId, longChargeId);
  assert.equal(restored.queue[0].update.message.text, 'private Telegram update');
  assert.equal(restored.queue[0].lastErrorCode, 503);
  assert.equal(restored.queue[0].lastErrorName, 'TelegramGatewayError');
  assert.equal(restored.queue[0].lastFailedAt, now - 750);
  assert.equal(restored.queue[1].update.message.text, 'later Telegram update');
  assert.equal(restored.queue[0].outbox[0].text, 'private pending Telegram response');
  assert.deepEqual(restored.processedUpdateIds, [1200]);
  assert.equal(restored.deadLetterUpdates[0].updateId, 1199);
  assert.equal(restored.promocodes.WELCOME2026.redemptions[0].userId, userId);
  assert.equal(restored.adminLogs[0].summary, 'Storage adapter test');

  const wrongKeyStorage = fake.createStorage('cd'.repeat(32));
  assert.throws(() => wrongKeyStorage.fromSnapshot(fake.state), /decrypt|key/i);
});

test('Supabase restores credentials using the active custom endpoint identity', async () => {
  const fake = createFakeSupabase();
  const storage = fake.createStorage();
  const userId = '781003';
  const endpointA = 'https://custom-a.example/v1';
  const endpointB = 'https://custom-b.example/v1';
  const credentialA = customProviderCredentialId(endpointA);
  const credentialB = customProviderCredentialId(endpointB);

  await storage.syncUser(userId, {
    id: userId,
    apiProviderId: 'custom',
    apiBaseUrl: endpointA,
    apiKey: '',
    providerApiKeys: {
      [credentialA]: { key: 'custom-a-secret', savedAt: 1000 },
      [credentialB]: { key: 'custom-b-secret', savedAt: 2000 }
    },
    settings: {},
    chats: [],
    telegramTopics: { welcome: null, settings: null, chats: {} }
  });

  const restoredA = storage.fromSnapshot(fake.state).users[userId];
  assert.equal(restoredA.apiKey, 'custom-a-secret');
  assert.equal(restoredA.providerApiKeys[credentialA].key, 'custom-a-secret');
  assert.equal(Object.hasOwn(restoredA.providerApiKeys, 'custom'), false);

  await storage.syncUser(userId, {
    ...restoredA,
    apiProviderId: 'custom',
    apiBaseUrl: endpointB,
    apiKey: ''
  });

  const restoredB = storage.fromSnapshot(fake.state).users[userId];
  assert.equal(restoredB.apiKey, 'custom-b-secret');
  assert.equal(restoredB.providerApiKeys[credentialA].key, 'custom-a-secret');
  assert.equal(restoredB.providerApiKeys[credentialB].key, 'custom-b-secret');
});

test('empty Supabase bootstrap fails closed when the local encrypted snapshot is missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-supabase-bootstrap-'));
  const options = {
    encryptionKey: ENCRYPTION_KEY,
    storageDriver: 'supabase',
    supabaseUrl: PROJECT_URL,
    supabaseServiceRoleKey: SERVICE_KEY,
    storageFetchImpl: async () => new Response(JSON.stringify(emptySnapshot()), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  };

  try {
    const guarded = createEncryptedStore({
      ...options,
      dataDir: path.join(root, 'guarded')
    });
    await assert.rejects(guarded.initialize(), /SUPABASE_ALLOW_EMPTY_BOOTSTRAP/);

    const explicitlyApproved = createEncryptedStore({
      ...options,
      dataDir: path.join(root, 'new-empty-project'),
      allowEmptyBootstrap: true
    });
    await explicitlyApproved.initialize();
    assert.equal(await explicitlyApproved.flush(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('Supabase remote-primary mode preserves the local recovery snapshot and replays an encrypted pending journal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-supabase-primary-'));
  const dataDir = path.join(root, 'data');
  const userId = '77001001';
  const localStore = createEncryptedStore({ encryptionKey: ENCRYPTION_KEY, dataDir });
  const localUser = localStore.getUser(userId);
  localUser.apiKey = 'local-provider-secret-for-primary-test';
  localUser.settings = { initialValue: 'imported-from-local' };
  localStore.save();
  const originalSnapshot = fs.readFileSync(localStore.filePath, 'utf8');
  const fake = createFakeSupabase();
  let failUserWrites = false;
  const fetchImpl = async (url, request) => {
    if (failUserWrites && String(url).endsWith('/tn_sync_user_snapshot_v2')) {
      return new Response('{"message":"temporary test outage"}', {
        status: 503,
        headers: { 'content-type': 'application/json' }
      });
    }
    return fake.fetchImpl(url, request);
  };
  const options = {
    encryptionKey: ENCRYPTION_KEY,
    storageDriver: 'supabase',
    remotePrimary: true,
    supabaseUrl: PROJECT_URL,
    supabaseServiceRoleKey: SERVICE_KEY,
    dataDir,
    storageFetchImpl: fetchImpl
  };

  try {
    const primary = createEncryptedStore(options);
    await primary.initialize();
    assert.equal(primary.isRemotePrimary, true);
    assert.equal(primary.isRemotePrimaryActive(), true);
    assert.equal(fs.existsSync(primary.filePath + '.supabase-primary'), true);
    assert.equal(fs.readFileSync(primary.filePath, 'utf8'), originalSnapshot);

    const changedUser = primary.getUser(userId);
    changedUser.settings.afterPrimary = 'journal-only-change';
    primary.save();

    const journalPath = primary.filePath + '.pending';
    assert.equal(fs.existsSync(journalPath), true);
    const encryptedJournal = fs.readFileSync(journalPath, 'utf8');
    assert.equal(encryptedJournal.includes('journal-only-change'), false);
    assert.equal(fs.readFileSync(primary.filePath, 'utf8'), originalSnapshot);

    failUserWrites = true;
    await assert.rejects(primary.flush(), /503/);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.readFileSync(primary.filePath, 'utf8'), originalSnapshot);

    failUserWrites = false;
    const restarted = createEncryptedStore(options);
    await restarted.initialize();
    assert.equal(restarted.isRemotePrimaryActive(), true);
    assert.equal(fs.existsSync(journalPath), false);
    assert.equal(restarted.exportState().users[userId].settings.afterPrimary, 'journal-only-change');
    assert.equal(fs.readFileSync(restarted.filePath, 'utf8'), originalSnapshot);

    const remoteState = fake.createStorage().fromSnapshot(fake.state);
    assert.equal(remoteState.users[userId].settings.afterPrimary, 'journal-only-change');

    const cachedUser = restarted.getUser(userId);
    await restarted.flush();
    cachedUser.settings.changedAfterIntermediateFlush = 'proxy-tracked';
    restarted.save();
    assert.equal(fs.existsSync(journalPath), true);
    await restarted.flush();
    const afterCachedMutation = fake.createStorage().fromSnapshot(fake.state);
    assert.equal(afterCachedMutation.users[userId].settings.changedAfterIntermediateFlush, 'proxy-tracked');

    const updateId = 12025;
    const queueResult = restarted.enqueueUpdate({
      update_id: updateId,
      message: {
        from: { id: Number(userId) },
        chat: { id: Number(userId) },
        text: 'private queue journal payload'
      }
    });
    assert.equal(queueResult.accepted, true);
    const queueJournal = fs.readFileSync(journalPath, 'utf8');
    assert.equal(queueJournal.includes('private queue journal payload'), false);
    await restarted.flush();

    const outboxEntry = restarted.appendOutbox(updateId, {
      chatId: Number(userId),
      text: 'private outbox journal payload',
      options: {}
    });
    assert.equal(outboxEntry.index, 0);
    await restarted.flush();
    assert.equal(restarted.markOutboxDelivered(updateId, 0), true);
    await restarted.flush();

    const promoCreated = restarted.createPromoCode('PRIMARY01', {
      days: 7,
      maxUses: 2,
      createdBy: userId
    });
    assert.equal(promoCreated.ok, true);
    assert.equal(restarted.redeemPromoCode('PRIMARY01', userId).ok, true);
    await restarted.flush();

    const afterQueueAndBilling = fake.createStorage().fromSnapshot(fake.state);
    assert.equal(afterQueueAndBilling.queue.find((item) => item.updateId === updateId).outbox[0].status, 'delivered');
    assert.equal(afterQueueAndBilling.users[userId].pro.promoRedemptions[0].code, 'PRIMARY01');
    assert.equal(afterQueueAndBilling.promocodes.PRIMARY01.redemptions[0].userId, userId);

    const localFallback = createEncryptedStore({
      encryptionKey: ENCRYPTION_KEY,
      dataDir,
      supabaseUrl: PROJECT_URL
    });
    await assert.rejects(localFallback.initialize(), /Supabase is marked as the primary store/);

    for (const key of Object.keys(fake.state)) fake.state[key] = [];
    const emptyRemote = createEncryptedStore(options);
    await assert.rejects(emptyRemote.initialize(), /database is empty/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('Supabase remote-primary flush persists user changes made while an RPC is in flight', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-supabase-flush-race-'));
  const userId = '77001003';
  const fake = createFakeSupabase();
  await fake.createStorage().syncUser(userId, {
    id: userId,
    apiProviderId: 'openrouter',
    apiBaseUrl: 'https://openrouter.ai/api/v1',
    apiKey: '',
    providerApiKeys: {},
    model: 'test/model',
    settings: { beforeFlush: 'seed' },
    chats: [],
    telegramTopics: { welcome: null, settings: null, chats: {} }
  });

  let blockNextUserWrite = false;
  let releaseBlockedWrite;
  let notifyUserWriteStarted;
  const userWriteStarted = new Promise((resolve) => { notifyUserWriteStarted = resolve; });
  const fetchImpl = async (url, request) => {
    if (blockNextUserWrite && String(url).endsWith('/tn_sync_user_snapshot_v2')) {
      blockNextUserWrite = false;
      const gate = new Promise((resolve) => { releaseBlockedWrite = resolve; });
      notifyUserWriteStarted();
      await gate;
    }
    return fake.fetchImpl(url, request);
  };

  const options = {
    encryptionKey: ENCRYPTION_KEY,
    storageDriver: 'supabase',
    remotePrimary: true,
    supabaseUrl: PROJECT_URL,
    supabaseServiceRoleKey: SERVICE_KEY,
    dataDir: root,
    storageFetchImpl: fetchImpl
  };

  try {
    const store = createEncryptedStore(options);
    await store.initialize();
    const user = store.getUser(userId);
    user.settings.beforeFlush = 'first-write';
    store.save();

    blockNextUserWrite = true;
    const flushing = store.flush();
    await userWriteStarted;

    // The Proxy tracks this nested mutation while the first snapshot RPC is
    // waiting. It deliberately has no following save() call.
    user.settings.duringFlush = 'second-write';
    releaseBlockedWrite();
    await flushing;

    const persisted = fake.createStorage().fromSnapshot(fake.state).users[userId];
    assert.equal(persisted.settings.beforeFlush, 'first-write');
    assert.equal(persisted.settings.duringFlush, 'second-write');

    const restarted = createEncryptedStore(options);
    await restarted.initialize();
    assert.equal(restarted.exportState().users[userId].settings.duringFlush, 'second-write');
  } finally {
    if (typeof releaseBlockedWrite === 'function') releaseBlockedWrite();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Supabase remote-primary resumes a partially completed initial import without modifying the local source snapshot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-supabase-import-recovery-'));
  const dataDir = path.join(root, 'data');
  const userId = '77001002';
  const local = createEncryptedStore({ encryptionKey: ENCRYPTION_KEY, dataDir });
  const user = local.getUser(userId);
  user.apiKey = 'provider-secret-from-original-snapshot';
  user.settings = { source: 'local' };
  local.save();
  const originalSnapshot = fs.readFileSync(local.filePath, 'utf8');
  const fake = createFakeSupabase();
  let failQueueWrites = true;
  const fetchImpl = async (url, request) => {
    if (failQueueWrites && String(url).endsWith('/tn_sync_queue_snapshot')) {
      return new Response('{"message":"simulated queue write failure"}', {
        status: 503,
        headers: { 'content-type': 'application/json' }
      });
    }
    return fake.fetchImpl(url, request);
  };
  const options = {
    encryptionKey: ENCRYPTION_KEY,
    storageDriver: 'supabase',
    remotePrimary: true,
    supabaseUrl: PROJECT_URL,
    supabaseServiceRoleKey: SERVICE_KEY,
    dataDir,
    storageFetchImpl: fetchImpl
  };

  try {
    const firstAttempt = createEncryptedStore(options);
    await assert.rejects(firstAttempt.initialize(), /503/);
    assert.equal(fs.existsSync(firstAttempt.filePath + '.supabase-import'), true);
    assert.equal(fs.existsSync(firstAttempt.filePath + '.supabase-primary'), false);
    assert.equal(fs.readFileSync(firstAttempt.filePath, 'utf8'), originalSnapshot);
    assert.equal(fake.state.users.length, 1, 'the first RPC should have partially populated Supabase');

    const localFallbackDuringImport = createEncryptedStore({
      encryptionKey: ENCRYPTION_KEY,
      dataDir
    });
    await assert.rejects(localFallbackDuringImport.initialize(), /partial Supabase import is in progress/i);

    failQueueWrites = false;
    const retry = createEncryptedStore(options);
    await retry.initialize();
    assert.equal(retry.isRemotePrimaryActive(), true);
    assert.equal(fs.existsSync(retry.filePath + '.supabase-import'), false);
    assert.equal(fs.existsSync(retry.filePath + '.supabase-primary'), true);
    assert.equal(fs.readFileSync(retry.filePath, 'utf8'), originalSnapshot);

    const restored = fake.createStorage().fromSnapshot(fake.state);
    assert.equal(restored.users[userId].settings.source, 'local');
    assert.equal(restored.users[userId].apiKey, 'provider-secret-from-original-snapshot');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Supabase remote-primary mode requires the remote storage driver', () => {
  assert.throws(() => createEncryptedStore({
    encryptionKey: ENCRYPTION_KEY,
    storageDriver: 'local',
    remotePrimary: true
  }), /requires STORAGE_DRIVER=supabase/);
});

test('Supabase RPC requests use the server-side service key and fail safely on authorization errors', async () => {
  const calls = [];
  const storage = createSupabaseRelationalStorage({
    url: PROJECT_URL,
    serviceRoleKey: SERVICE_KEY,
    encryptionKey: ENCRYPTION_KEY,
    fetchImpl: async (url, request) => {
      calls.push({ url: String(url), request });
      return new Response('{"message":"forbidden"}', { status: 401 });
    }
  });

  await assert.rejects(storage.loadState(), /HTTP 401/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.headers.apikey, SERVICE_KEY);
  assert.equal(calls[0].request.headers.authorization, 'Bearer ' + SERVICE_KEY);
});

test('Supabase RPC requests send new sb_secret API keys only in the apikey header', async () => {
  const calls = [];
  const secretKey = 'sb_secret_test_only_not_a_real_key';
  const storage = createSupabaseRelationalStorage({
    url: PROJECT_URL,
    serviceRoleKey: secretKey,
    encryptionKey: ENCRYPTION_KEY,
    fetchImpl: async (url, request) => {
      calls.push({ url: String(url), request });
      return new Response(JSON.stringify(emptySnapshot()), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const state = await storage.loadState();
  assert.equal(state.version, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.headers.apikey, secretKey);
  assert.equal(Object.hasOwn(calls[0].request.headers, 'authorization'), false,
    'opaque sb_secret keys must not be sent as Bearer JWTs');
});