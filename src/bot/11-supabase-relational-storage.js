'use strict';

function createSupabaseRelationalStorage(options = {}) {
  const baseUrl = String(options.url || process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(options.serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const encryptionKey = parseEncryptionKey(options.encryptionKey || process.env.BOT_DATA_ENCRYPTION_KEY);
  const fetchImpl = options.fetchImpl || global.fetch;

  if (!baseUrl || !serviceKey || !encryptionKey) {
    throw new Error('Supabase storage requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and BOT_DATA_ENCRYPTION_KEY.');
  }
  if (serviceKey.startsWith('sb_publishable_')) {
    throw new Error('Supabase storage requires a server-side secret key (sb_secret_* or legacy service_role), not a publishable key.');
  }
  let parsedUrl;
  try { parsedUrl = new URL(baseUrl); } catch { throw new Error('SUPABASE_URL is invalid.'); }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.search || parsedUrl.hash) {
    throw new Error('SUPABASE_URL must be a clean HTTPS project URL.');
  }
  if (typeof fetchImpl !== 'function') throw new Error('A Fetch implementation is required for Supabase storage.');

  const KEY_VERSION = 1;
  const VALID_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
  const USER_FIELDS = new Set([
    'id', 'apiKey', 'providerApiKeys', 'apiBaseUrl', 'apiProviderId', 'apiProtocol', 'apiAuthType',
    'modelsEndpoint', 'model', 'modelExplicit', 'settings', 'activeChatId',
    'telegramTopics', 'chats', 'pro', 'pendingStarPayments', 'termsAcceptedVersion',
    'termsAcceptedAt', 'language', 'githubConnector', 'githubOAuthPending',
    'createdAt', 'lastSeenAt'
  ]);

  function iso(value, fallback = null) {
    if (value == null || value === '') return fallback;
    const date = typeof value === 'number' ? new Date(value) : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
  }

  function epoch(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function isUuid(value) {
    return typeof value === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  }

  function stableUuid(value) {
    const bytes = crypto.createHash('sha256').update(String(value)).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) +
      '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function safeTelegramId(value, optional = false) {
    const number = Number(value);
    if (optional && (value == null || value === '')) return null;
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new TypeError('Invalid Telegram user ID in storage snapshot.');
    }
    return number;
  }

  function activeProviderCredentialId(user) {
    const providerId = String(user && user.apiProviderId || 'custom')
      .trim().toLowerCase().slice(0, 64) || 'custom';
    return providerId === 'custom'
      ? customProviderCredentialId(user && user.apiBaseUrl || options.apiBaseUrl || DEFAULT_API_BASE_URL)
      : providerId;
  }

  function bytea(buffer) {
    return '\\x' + Buffer.from(buffer).toString('hex');
  }

  function fromBytea(value) {
    if (Buffer.isBuffer(value)) return value;
    const text = String(value || '');
    if (!/^\\x[0-9a-f]*$/i.test(text) || text.length % 2 !== 0) {
      throw new Error('Supabase returned an invalid encrypted bytea value.');
    }
    return Buffer.from(text.slice(2), 'hex');
  }

  function encryptBuffer(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(value)), cipher.final()]);
    return {
      ciphertext: bytea(encrypted),
      nonce: bytea(iv),
      authTag: bytea(cipher.getAuthTag()),
      keyVersion: KEY_VERSION
    };
  }

  function decryptBuffer(row, prefix) {
    const version = Number(row[prefix + '_key_version'] || row.crypto_key_version);
    if (version !== KEY_VERSION) throw new Error('Unsupported Supabase storage encryption key version.');
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      encryptionKey,
      fromBytea(row[prefix + '_nonce'] || row[prefix + '_payload_nonce'] || row[prefix + '_content_nonce'] || row[prefix + '_secret_nonce'] || row[prefix + '_code_verifier_nonce'])
    );
    decipher.setAuthTag(fromBytea(row[prefix + '_auth_tag'] || row[prefix + '_payload_auth_tag'] || row[prefix + '_content_auth_tag'] || row[prefix + '_secret_auth_tag'] || row[prefix + '_code_verifier_auth_tag']));
    return Buffer.concat([
      decipher.update(fromBytea(row[prefix + '_ciphertext'] || row[prefix + '_payload_ciphertext'] || row[prefix + '_content_ciphertext'] || row[prefix + '_secret_ciphertext'] || row[prefix + '_code_verifier_ciphertext'])),
      decipher.final()
    ]);
  }

  function encryptJson(value) {
    const sealed = encryptBuffer(Buffer.from(JSON.stringify(value), 'utf8'));
    return {
      version: KEY_VERSION,
      algorithm: 'aes-256-gcm',
      ciphertext: Buffer.from(sealed.ciphertext.slice(2), 'hex').toString('base64'),
      nonce: Buffer.from(sealed.nonce.slice(2), 'hex').toString('base64'),
      authTag: Buffer.from(sealed.authTag.slice(2), 'hex').toString('base64')
    };
  }

  function decryptJson(envelope) {
    if (!envelope || typeof envelope !== 'object' || envelope.version !== KEY_VERSION ||
        envelope.algorithm !== 'aes-256-gcm') {
      throw new Error('Encrypted Supabase settings envelope is invalid.');
    }
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      encryptionKey,
      Buffer.from(envelope.nonce, 'base64')
    );
    decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final()
    ]).toString('utf8');
    return JSON.parse(plain);
  }

  function decryptJsonColumn(row, prefix) {
    return JSON.parse(decryptBuffer(row, prefix).toString('utf8'));
  }

  async function rpc(name, body = {}) {
    const url = baseUrl + '/rest/v1/rpc/' + encodeURIComponent(name);
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response;
      try {
        const headers = {
          apikey: serviceKey,
          'content-type': 'application/json',
          accept: 'application/json'
        };
        // New Supabase sb_secret_* keys are opaque API keys, not JWTs.
        // Sending one as Authorization: Bearer makes the gateway reject it
        // with Invalid JWT. Legacy service_role keys are JWTs and still need
        // the Bearer header for backwards compatibility.
        if (!serviceKey.startsWith('sb_secret_')) {
          headers.authorization = 'Bearer ' + serviceKey;
        }
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(30_000) : undefined
        });
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
          continue;
        }
        break;
      }

      const responseText = await response.text().catch(() => '');
      if (response.ok) {
        if (!responseText) return null;
        try { return JSON.parse(responseText); } catch {
          throw new Error('Supabase returned an invalid JSON response for ' + name + '.');
        }
      }

      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      const safeMessage = 'Supabase RPC ' + name + ' failed with HTTP ' + response.status + '.';
      lastError = new Error(safeMessage);
      if (!transient || attempt >= 2) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
    throw new Error('Supabase RPC ' + name + ' could not be reached: ' +
      String(lastError && lastError.name || 'NetworkError'));
  }

  function toUserSnapshot(userId, user) {
    const id = safeTelegramId(userId);
    const now = iso(Date.now());
    const chats = Array.isArray(user.chats) ? user.chats : [];
    const chatIds = new Map();
    const normalizedChats = chats.map((chat, index) => {
      const rawId = String(chat && chat.id || 'chat-' + index);
      const chatId = isUuid(rawId) ? rawId : stableUuid('chat:' + id + ':' + rawId);
      chatIds.set(rawId, chatId);
      return {
        id: chatId,
        telegram_user_id: id,
        title: String(chat && chat.title || 'Чат').slice(0, 100),
        model: typeof (chat && chat.model) === 'string' && chat.model ? String(chat.model).slice(0, 256) : null,
        model_explicit: chat && chat.modelExplicit === true,
        sort_order: index,
        created_at: iso(chat && chat.createdAt, now),
        updated_at: iso(chat && chat.updatedAt, now)
      };
    });

    const messageRows = [];
    normalizedChats.forEach((chatRow, chatIndex) => {
      const chat = chats[chatIndex];
      const messages = Array.isArray(chat && chat.messages) ? chat.messages : [];
      messages.forEach((message, index) => {
        const originalId = String(message && message.id || 'message-' + index);
        const messageId = isUuid(originalId)
          ? originalId : stableUuid('message:' + id + ':' + chatRow.id + ':' + originalId);
        const sealed = encryptBuffer(Buffer.from(JSON.stringify(message || {}), 'utf8'));
        const role = VALID_ROLES.has(String(message && message.role)) ? String(message.role) : 'assistant';
        messageRows.push({
          id: messageId,
          chat_id: chatRow.id,
          role,
          content_ciphertext: sealed.ciphertext,
          content_nonce: sealed.nonce,
          content_auth_tag: sealed.authTag,
          crypto_key_version: sealed.keyVersion,
          legacy_message_id: originalId.slice(0, 500),
          model: typeof (message && message.model) === 'string' ? message.model.slice(0, 256) : null,
          request_id: isUuid(message && message.requestId) ? message.requestId : null,
          reply_to_message_id: isUuid(message && message.replyToMessageId) ? message.replyToMessageId : null,
          metadata: {},
          created_at: iso(message && message.createdAt, chatRow.created_at)
        });
      });
    });

    const topics = user.telegramTopics && typeof user.telegramTopics === 'object'
      ? user.telegramTopics : {};
    const topicRows = [];
    for (const kind of ['welcome', 'settings']) {
      const threadId = Number(topics[kind]);
      if (Number.isSafeInteger(threadId) && threadId > 0) {
        topicRows.push({
          id: stableUuid('topic:' + id + ':' + kind),
          topic_kind: kind,
          internal_chat_id: null,
          telegram_forum_chat_id: id,
          message_thread_id: threadId
        });
      }
    }
    const topicChats = topics.chats && typeof topics.chats === 'object' ? topics.chats : {};
    for (const [rawChatId, rawThreadId] of Object.entries(topicChats)) {
      const internalChatId = chatIds.get(String(rawChatId));
      const threadId = Number(rawThreadId);
      if (internalChatId && Number.isSafeInteger(threadId) && threadId > 0) {
        topicRows.push({
          id: stableUuid('topic:' + id + ':chat:' + internalChatId),
          topic_kind: 'chat',
          internal_chat_id: internalChatId,
          telegram_forum_chat_id: id,
          message_thread_id: threadId
        });
      }
    }

    const settings = user.settings && typeof user.settings === 'object' && !Array.isArray(user.settings)
      ? user.settings : {};
    const settingsWithoutPrompt = { ...settings };
    delete settingsWithoutPrompt.systemPrompt;
    const extraUser = {};
    for (const [key, value] of Object.entries(user)) {
      if (!USER_FIELDS.has(key)) extraUser[key] = value;
    }
    const extraEnvelope = encryptJson({ settings: settingsWithoutPrompt, user: extraUser });
    const systemPrompt = typeof settings.systemPrompt === 'string' && settings.systemPrompt
      ? encryptBuffer(Buffer.from(settings.systemPrompt, 'utf8')) : null;
    const activeChat = typeof user.activeChatId === 'string'
      ? (chatIds.get(user.activeChatId) || null)
      : null;
    const numberSetting = (key, fallback, min, max) => {
      const value = Number(settings[key]);
      return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
    };
    const activeProviderId = activeProviderCredentialId(user);
    const rawProviderKeys = user.providerApiKeys && typeof user.providerApiKeys === 'object' &&
      !Array.isArray(user.providerApiKeys) ? user.providerApiKeys : {};
    const providerKeyEntries = new Map();
    for (const [rawId, rawEntry] of Object.entries(rawProviderKeys)) {
      const providerId = String(rawId || '').trim().toLowerCase().slice(0, 64);
      const apiKey = typeof rawEntry === 'string' ? rawEntry : rawEntry && rawEntry.key;
      if (!providerId || typeof apiKey !== 'string' || !apiKey.trim() ||
          apiKey.length > 2_048 || /\s/.test(apiKey)) continue;
      const savedAt = Math.max(0, Number(rawEntry && rawEntry.savedAt) || Number(rawEntry && rawEntry.lastUsedAt) || 0);
      const current = providerKeyEntries.get(providerId);
      if (!current || savedAt >= current.savedAt) providerKeyEntries.set(providerId, { apiKey, savedAt });
    }
    if (typeof user.apiKey === 'string' && user.apiKey.trim() &&
        user.apiKey.length <= 2_048 && !/\s/.test(user.apiKey)) {
      const active = providerKeyEntries.get(activeProviderId);
      if (!active || active.apiKey !== user.apiKey) {
        providerKeyEntries.set(activeProviderId, { apiKey: user.apiKey, savedAt: Date.now() });
      }
    }
    const orderedProviderKeys = [...providerKeyEntries.entries()]
      .sort((left, right) => left[1].savedAt - right[1].savedAt || left[0].localeCompare(right[0]))
      .slice(-15);
    const credentials = orderedProviderKeys.map(([providerId, entry]) => {
      const sealed = encryptBuffer(Buffer.from(entry.apiKey, 'utf8'));
      return {
        telegram_user_id: id,
        provider_id: providerId,
        secret_ciphertext: sealed.ciphertext,
        secret_nonce: sealed.nonce,
        secret_auth_tag: sealed.authTag,
        crypto_key_version: sealed.keyVersion,
        key_hint: entry.apiKey.slice(-4),
        created_at: iso(entry.savedAt, now)
      };
    });
    const credential = credentials.find((entry) => entry.provider_id === activeProviderId) || null;

    const snapshot = {
      user: {
        telegram_user_id: id,
        language: ['uk', 'en'].includes(user.language) ? user.language : null,
        terms_accepted_version: typeof user.termsAcceptedVersion === 'string' ? user.termsAcceptedVersion : null,
        terms_accepted_at: iso(user.termsAcceptedAt),
        first_seen_at: iso(user.createdAt, now),
        last_seen_at: iso(user.lastSeenAt)
      },
      settings: {
        telegram_user_id: id,
        api_provider_id: String(user.apiProviderId || 'custom').slice(0, 64),
        api_base_url: typeof user.apiBaseUrl === 'string' && user.apiBaseUrl ? user.apiBaseUrl.slice(0, 2_048) : null,
        api_base_url_explicit: user.apiBaseUrlExplicit === true,
        api_protocol: ['openai', 'anthropic', 'responses'].includes(user.apiProtocol) ? user.apiProtocol : 'openai',
        api_auth_type: ['bearer', 'key', 'api-key', 'x-api-key'].includes(user.apiAuthType) ? user.apiAuthType : 'bearer',
        models_endpoint_enabled: user.modelsEndpoint !== false,
        default_model: typeof user.model === 'string' && user.model ? user.model.slice(0, 256) : null,
        model_explicit: user.modelExplicit === true,
        active_chat_id: activeChat,
        reasoning_effort: ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(settings.reasoning) ? settings.reasoning : 'auto',
        max_response_tokens: numberSetting('maxTokens', 1200, 1, 32_000),
        request_timeout_seconds: numberSetting('requestTimeoutSeconds', 120, 10, 7200),
        internet_search_enabled: settings.internetSearch === true,
        sandbox_enabled: settings.sandbox === true,
        sandbox_internet_enabled: settings.sandboxInternet === true,
        multi_agent_enabled: settings.multiAgent === true,
        agent_count: numberSetting('agentCount', 1, 1, 20),
        sandbox_timeout_seconds: numberSetting('sandboxTimeout', 60, 1, 7200),
        system_prompt_ciphertext: systemPrompt && systemPrompt.ciphertext,
        system_prompt_nonce: systemPrompt && systemPrompt.nonce,
        system_prompt_auth_tag: systemPrompt && systemPrompt.authTag,
        system_prompt_key_version: systemPrompt && systemPrompt.keyVersion,
        extra_settings: extraEnvelope
      },
      credential,
      credentials,
      chats: normalizedChats,
      messages: messageRows,
      telegram_topics: topicRows,
      pro_status: {
        expires_at: iso(user.pro && user.pro.expiresAt, new Date(0).toISOString()),
        trial_started_at: iso(user.pro && user.pro.trialStartedAt),
        trial_expires_at: iso(user.pro && user.pro.trialExpiresAt)
      },
      payments: [],
      promo_redemptions: [],
      integration: null,
      oauth_session: null
    };

    const pro = user.pro && typeof user.pro === 'object' ? user.pro : {};
    const pending = Array.isArray(user.pendingStarPayments) ? user.pendingStarPayments : [];
    for (const item of pending) {
      if (!item || !item.payload || !Number(item.amount) || !Number(item.days)) continue;
      snapshot.payments.push({
        telegram_user_id: id,
        invoice_payload: String(item.payload).slice(0, 128),
        amount_stars: Math.round(Number(item.amount)),
        currency: item.currency === 'XTR' ? 'XTR' : 'XTR',
        duration_days: Math.max(1, Math.min(365, Math.round(Number(item.days)))),
        status: 'pending',
        invoice_expires_at: iso(item.expiresAt),
        metadata: { record: item }
      });
    }
    for (const item of (Array.isArray(pro.payments) ? pro.payments : [])) {
      if (!item || !item.telegramPaymentChargeId) continue;
      const chargeId = String(item.telegramPaymentChargeId).slice(0, 256);
      const status = item.refundedAt ? 'refunded' : item.refundPendingAt ? 'refund_pending' : 'paid';
      snapshot.payments.push({
        telegram_user_id: id,
        invoice_payload: String(item.invoicePayload || ('paid:' + crypto.createHash('sha256').update(chargeId).digest('hex').slice(0, 32))).slice(0, 128),
        amount_stars: Math.max(1, Math.min(100_000, Math.round(Number(item.amount) || 1))),
        currency: 'XTR',
        duration_days: Math.max(1, Math.min(365, Math.round(Number(item.days) || 1))),
        status,
        telegram_payment_charge_id: chargeId,
        paid_at: iso(item.paidAt),
        access_expires_at: iso(item.expiresAt),
        refund_pending_at: iso(item.refundPendingAt),
        refunded_at: iso(item.refundedAt),
        access_revoked_at: iso(item.accessRevokedAt),
        refund_status: typeof item.refundStatus === 'string' ? item.refundStatus.slice(0, 24) : null,
        metadata: { record: item }
      });
    }
    for (const item of (Array.isArray(pro.promoRedemptions) ? pro.promoRedemptions : [])) {
      if (!item || !item.code) continue;
      snapshot.promo_redemptions.push({
        id: stableUuid('promo-redemption:' + id + ':' + String(item.code) + ':' + String(item.redeemedAt || '')),
        code: String(item.code).trim().toUpperCase().slice(0, 32),
        duration_days: Math.max(1, Math.min(365, Math.round(Number(item.days) || 1))),
        redeemed_at: iso(item.redeemedAt, now)
      });
    }

    const github = user.githubConnector && typeof user.githubConnector === 'object'
      ? user.githubConnector : null;
    if (github) {
      const sealed = encryptBuffer(Buffer.from(JSON.stringify(github), 'utf8'));
      const selectedRepo = github.selectedRepository && typeof github.selectedRepository === 'object'
        ? github.selectedRepository : {};
      snapshot.integration = {
        id: stableUuid('integration:' + id + ':github'),
        external_account_id: github.id == null ? null : String(github.id).slice(0, 120),
        external_login: typeof github.login === 'string' ? github.login.slice(0, 120) : null,
        enabled_for_ai: github.enabled === true,
        installation_id: Number.isSafeInteger(Number(github.installationId)) ? Number(github.installationId) : null,
        pending_installation_id: Number.isSafeInteger(Number(github.pendingInstallationId)) ? Number(github.pendingInstallationId) : null,
        selected_repository_id: Number.isSafeInteger(Number(selectedRepo.id || github.selectedRepositoryId))
          ? Number(selectedRepo.id || github.selectedRepositoryId) : null,
        selected_repository_full_name: typeof selectedRepo.fullName === 'string'
          ? selectedRepo.fullName.slice(0, 255)
          : typeof github.selectedRepositoryFullName === 'string' ? github.selectedRepositoryFullName.slice(0, 255) : null,
        selected_repository_private: typeof selectedRepo.private === 'boolean'
          ? selectedRepo.private : typeof github.selectedRepositoryPrivate === 'boolean'
            ? github.selectedRepositoryPrivate : null,
        credentials_ciphertext: sealed.ciphertext,
        credentials_nonce: sealed.nonce,
        credentials_auth_tag: sealed.authTag,
        credentials_key_version: sealed.keyVersion,
        token_expires_at: iso(github.accessTokenExpiresAt),
        refresh_token_expires_at: iso(github.refreshTokenExpiresAt),
        metadata: {}
      };
    }

    const oauth = user.githubOAuthPending && typeof user.githubOAuthPending === 'object'
      ? user.githubOAuthPending : null;
    if (oauth && typeof oauth.codeVerifier === 'string' && oauth.codeVerifier) {
      const sealed = encryptBuffer(Buffer.from(oauth.codeVerifier, 'utf8'));
      snapshot.oauth_session = {
        id: stableUuid('oauth:' + id + ':github:' + String(oauth.nonceHash || '')),
        nonce_hash: String(oauth.nonceHash || '').slice(0, 128),
        code_verifier_ciphertext: sealed.ciphertext,
        code_verifier_nonce: sealed.nonce,
        code_verifier_auth_tag: sealed.authTag,
        crypto_key_version: sealed.keyVersion,
        expires_at: iso(oauth.expiresAt, now)
      };
    }
    return snapshot;
  }

  function toQueueSnapshot(state) {
    const updates = [];
    const outbox = [];
    const seen = new Set();
    const now = iso(Date.now());

    for (const item of (Array.isArray(state.queue) ? state.queue : [])) {
      const updateId = Number(item.updateId);
      if (!Number.isSafeInteger(updateId) || updateId < 0) continue;
      seen.add(updateId);
      const sealed = encryptBuffer(Buffer.from(JSON.stringify(item.update || {}), 'utf8'));
      const userId = extractUpdateUserId(item.update);
      updates.push({
        telegram_update_id: updateId,
        telegram_user_id: userId,
        processing_key: String(item.userKey || 'update:' + updateId).slice(0, 96),
        payload_ciphertext: sealed.ciphertext,
        payload_nonce: sealed.nonce,
        payload_auth_tag: sealed.authTag,
        crypto_key_version: sealed.keyVersion,
        status: item.status === 'processing' ? 'processing' : 'queued',
        attempts: Math.max(0, Number(item.attempts) || 0),
        next_attempt_at: iso(item.nextAttemptAt, now),
        locked_at: item.status === 'processing' ? iso(item.startedAt, now) : null,
        locked_by: item.status === 'processing' ? String(options.workerId || 'tg-nexus').slice(0, 120) : null,
        last_error_code: Number.isFinite(Number(item.errorCode ?? item.lastErrorCode)) ? Number(item.errorCode ?? item.lastErrorCode) : null,
        last_error_name: item.lastErrorName ? String(item.lastErrorName).slice(0, 96) : null,
        last_error_at: iso(item.lastFailedAt),
        created_at: iso(item.createdAt, now),
        completed_at: null,
        dead_lettered_at: null
      });
      (Array.isArray(item.outbox) ? item.outbox : []).forEach((entry, index) => {
        const payload = { ...entry };
        delete payload.status;
        delete payload.createdAt;
        delete payload.deliveredAt;
        delete payload.discardedAt;
        const sealedOutbox = encryptBuffer(Buffer.from(JSON.stringify(payload), 'utf8'));
        outbox.push({
          telegram_update_id: updateId,
          sequence_no: index,
          message_kind: ['document', 'rich_message'].includes(entry.kind) ? entry.kind : 'message',
          payload_ciphertext: sealedOutbox.ciphertext,
          payload_nonce: sealedOutbox.nonce,
          payload_auth_tag: sealedOutbox.authTag,
          crypto_key_version: sealedOutbox.keyVersion,
          status: ['delivered', 'discarded'].includes(entry.status) ? entry.status : 'pending',
          created_at: iso(entry.createdAt, now),
          delivered_at: iso(entry.deliveredAt),
          discarded_at: iso(entry.discardedAt),
          last_error: null
        });
      });
    }

    for (const rawId of (Array.isArray(state.processedUpdateIds) ? state.processedUpdateIds : [])) {
      const updateId = Number(rawId);
      if (!Number.isSafeInteger(updateId) || updateId < 0 || seen.has(updateId)) continue;
      seen.add(updateId);
      const sealed = encryptBuffer(Buffer.from(JSON.stringify({ update_id: updateId }), 'utf8'));
      updates.push({
        telegram_update_id: updateId, telegram_user_id: null,
        processing_key: 'completed:' + updateId,
        payload_ciphertext: sealed.ciphertext, payload_nonce: sealed.nonce,
        payload_auth_tag: sealed.authTag, crypto_key_version: sealed.keyVersion,
        status: 'completed', attempts: 0, next_attempt_at: now,
        locked_at: null, locked_by: null, last_error_code: null,
        last_error_name: null, last_error_at: null, created_at: now,
        completed_at: now, dead_lettered_at: null
      });
    }

    for (const item of (Array.isArray(state.deadLetterUpdates) ? state.deadLetterUpdates : [])) {
      const updateId = Number(item && item.updateId);
      if (!Number.isSafeInteger(updateId) || updateId < 0 || seen.has(updateId)) continue;
      seen.add(updateId);
      const sealed = encryptBuffer(Buffer.from(JSON.stringify(item), 'utf8'));
      updates.push({
        telegram_update_id: updateId, telegram_user_id: null,
        processing_key: String(item.userKey || 'dead-letter:' + updateId).slice(0, 96),
        payload_ciphertext: sealed.ciphertext, payload_nonce: sealed.nonce,
        payload_auth_tag: sealed.authTag, crypto_key_version: sealed.keyVersion,
        status: 'dead_letter', attempts: Math.max(0, Number(item.attempts) || 0),
        next_attempt_at: iso(item.failedAt, now), locked_at: null, locked_by: null,
        last_error_code: Number.isFinite(Number(item.errorCode)) ? Number(item.errorCode) : null,
        last_error_name: (item.errorName || item.lastErrorName) ? String(item.errorName || item.lastErrorName).slice(0, 96) : null,
        last_error_at: iso(item.failedAt), created_at: iso(item.failedAt, now),
        completed_at: null, dead_lettered_at: iso(item.failedAt, now)
      });
    }
    return { updates, outbox };
  }

  function extractUpdateUserId(update) {
    const callback = update && update.callback_query;
    const message = update && (update.message || update.edited_message ||
      update.channel_post || (callback && callback.message));
    const id = callback && callback.from && callback.from.id ||
      message && message.from && message.from.id;
    const number = Number(id);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }

  function toGlobalSnapshot(state) {
    const promoCodes = Object.entries(state.promocodes || {}).map(([code, item]) => ({
      code,
      duration_days: Math.max(1, Math.min(365, Math.round(Number(item.days) || 1))),
      max_uses: Math.max(0, Math.min(100000, Math.round(Number(item.maxUses) || 0))),
      enabled: item.enabled === true,
      expires_at: iso(item.expiresAt),
      created_by_telegram_user_id: Number.isSafeInteger(Number(item.createdBy)) && Number(item.createdBy) > 0
        ? Number(item.createdBy) : null,
      created_at: iso(item.createdAt, iso(Date.now())),
      disabled_at: iso(item.disabledAt),
      metadata: {}
    }));
    const redemptions = [];
    for (const [code, item] of Object.entries(state.promocodes || {})) {
      for (const redemption of (Array.isArray(item.redemptions) ? item.redemptions : [])) {
        const userId = Number(redemption && redemption.userId);
        if (!Number.isSafeInteger(userId) || userId <= 0) continue;
        redemptions.push({
          id: stableUuid('promo-redemption:' + code + ':' + userId),
          code,
          telegram_user_id: userId,
          duration_days: Math.max(1, Math.min(365, Math.round(Number(item.days) || 1))),
          redeemed_at: iso(redemption.redeemedAt, iso(Date.now()))
        });
      }
    }
    const adminLogs = (Array.isArray(state.adminLogs) ? state.adminLogs : []).map((item) => {
      const at = Math.max(0, Math.trunc(Number(item.at) || Date.now()));
      const descriptor = [at, item.actorId, item.action, item.targetId, item.summary].join('|');
      const suffix = BigInt('0x' + crypto.createHash('sha256').update(descriptor).digest('hex').slice(0, 12)) % 100000n;
      return {
        id: String(BigInt(at) * 100000n + suffix),
        actor_telegram_user_id: Number.isSafeInteger(Number(item.actorId)) && Number(item.actorId) > 0
          ? Number(item.actorId) : null,
        action: String(item.action || 'unknown').slice(0, 48),
        target_telegram_user_id: Number.isSafeInteger(Number(item.targetId)) && Number(item.targetId) > 0
          ? Number(item.targetId) : null,
        summary: String(item.summary || '').replace(/[\r\n\t]+/g, ' ').slice(0, 180),
        created_at: iso(at),
        metadata: {}
      };
    });
    return { promo_codes: promoCodes, promo_redemptions: redemptions, admin_logs: adminLogs };
  }

  async function fetchSnapshot() {
    const snapshot = await rpc('tn_export_storage_snapshot');
    return snapshot || {};
  }

  async function loadState() {
    return fromSnapshot(await fetchSnapshot());
  }

  async function syncUser(userId, user) {
    const id = safeTelegramId(userId);
    await rpc('tn_sync_user_snapshot_v2', { p_user_id: id, p_snapshot: toUserSnapshot(id, user) });
  }

  async function syncQueue(state) {
    await rpc('tn_sync_queue_snapshot', { p_snapshot: toQueueSnapshot(state) });
  }

  async function syncGlobal(state) {
    await rpc('tn_sync_global_snapshot', { p_snapshot: toGlobalSnapshot(state) });
  }

  function fromSnapshot(snapshot) {
    const rows = (key) => Array.isArray(snapshot[key]) ? snapshot[key] : [];
    const users = {};
    const settingsByUser = new Map(rows('user_settings').map((row) => [String(row.telegram_user_id), row]));
    const credentialsByUser = new Map();
    for (const row of rows('provider_credentials')) {
      const userId = String(row.telegram_user_id);
      if (!credentialsByUser.has(userId)) credentialsByUser.set(userId, []);
      credentialsByUser.get(userId).push(row);
    }
    const proByUser = new Map(rows('user_pro_status').map((row) => [String(row.telegram_user_id), row]));
    const integrationsByUser = new Map(rows('integrations').map((row) => [String(row.telegram_user_id), row]));
    const oauthByUser = new Map(rows('integration_oauth_sessions').map((row) => [String(row.telegram_user_id), row]));
    const chatsByUser = new Map();
    const messagesByChat = new Map();
    const topicsByUser = new Map();
    const paymentsByUser = new Map();
    const redemptionsByUser = new Map();

    for (const row of rows('messages')) {
      try {
        const message = decryptJsonColumn(row, 'content');
        message.id = row.legacy_message_id || message.id || row.id;
        message.role = row.role;
        message.createdAt = epoch(row.created_at);
        if (!messagesByChat.has(row.chat_id)) messagesByChat.set(row.chat_id, []);
        messagesByChat.get(row.chat_id).push(message);
      } catch (error) {
        throw new Error('Could not decrypt a saved TG Nexus message. Check BOT_DATA_ENCRYPTION_KEY.');
      }
    }

    for (const row of rows('chats')) {
      if (!chatsByUser.has(String(row.telegram_user_id))) chatsByUser.set(String(row.telegram_user_id), []);
      const chat = {
        id: row.id,
        title: row.title,
        model: row.model || '',
        createdAt: epoch(row.created_at),
        updatedAt: epoch(row.updated_at),
        _sortOrder: Number(row.sort_order) || 0,
        messages: (messagesByChat.get(row.id) || []).sort((a, b) => a.createdAt - b.createdAt)
      };
      chatsByUser.get(String(row.telegram_user_id)).push(chat);
    }

    for (const row of rows('telegram_topics')) {
      const id = String(row.telegram_user_id);
      if (!topicsByUser.has(id)) topicsByUser.set(id, { welcome: null, settings: null, chats: {} });
      const topics = topicsByUser.get(id);
      if (row.topic_kind === 'chat' && row.internal_chat_id) {
        topics.chats[String(row.internal_chat_id)] = Number(row.message_thread_id);
      } else if (row.topic_kind === 'welcome' || row.topic_kind === 'settings') {
        topics[row.topic_kind] = Number(row.message_thread_id);
      }
    }

    for (const row of rows('payments')) {
      const id = String(row.telegram_user_id);
      if (!paymentsByUser.has(id)) paymentsByUser.set(id, []);
      paymentsByUser.get(id).push(row);
    }
    for (const row of rows('promo_redemptions')) {
      const id = String(row.telegram_user_id);
      if (!redemptionsByUser.has(id)) redemptionsByUser.set(id, []);
      redemptionsByUser.get(id).push(row);
    }

    for (const entries of paymentsByUser.values()) {
      entries.sort((left, right) =>
        epoch(left.paid_at || left.created_at) - epoch(right.paid_at || right.created_at));
    }
    for (const entries of redemptionsByUser.values()) {
      entries.sort((left, right) => epoch(left.redeemed_at) - epoch(right.redeemed_at));
    }

    for (const row of rows('users')) {
      const id = String(row.telegram_user_id);
      const settingRow = settingsByUser.get(id);
      let extras = { settings: {}, user: {} };
      if (settingRow && settingRow.extra_settings && settingRow.extra_settings.version === KEY_VERSION) {
        extras = decryptJson(settingRow.extra_settings);
      }
      const user = extras.user && typeof extras.user === 'object' ? { ...extras.user } : {};
      user.id = id;
      user.createdAt = epoch(row.first_seen_at);
      user.lastSeenAt = epoch(row.last_seen_at) || undefined;
      user.language = row.language || undefined;
      user.termsAcceptedVersion = row.terms_accepted_version || undefined;
      user.termsAcceptedAt = row.terms_accepted_at || undefined;
      user.apiBaseUrl = settingRow && settingRow.api_base_url || options.apiBaseUrl || DEFAULT_API_BASE_URL;
      user.apiBaseUrlExplicit = Boolean(settingRow && settingRow.api_base_url_explicit);
      user.apiProviderId = settingRow && settingRow.api_provider_id || 'custom';
      user.apiProtocol = settingRow && settingRow.api_protocol || 'openai';
      user.apiAuthType = settingRow && settingRow.api_auth_type || 'bearer';
      user.modelsEndpoint = !settingRow || settingRow.models_endpoint_enabled !== false;
      user.model = settingRow
        ? (settingRow.default_model || (settingRow.model_explicit ? '' : options.defaultModel || DEFAULT_MODEL))
        : options.defaultModel || DEFAULT_MODEL;
      user.modelExplicit = Boolean(settingRow && settingRow.model_explicit);
      user.activeChatId = settingRow && settingRow.active_chat_id || null;
      user.settings = extras.settings && typeof extras.settings === 'object' ? { ...extras.settings } : {};
      user.chats = (chatsByUser.get(id) || []).sort((a, b) => a._sortOrder - b._sortOrder);
      user.chats.forEach((chat) => { delete chat._sortOrder; });
      user.telegramTopics = topicsByUser.get(id) || { welcome: null, settings: null, chats: {} };

      if (settingRow && settingRow.system_prompt_ciphertext) {
        try {
          const plain = decryptBuffer({
            system_prompt_key_version: settingRow.system_prompt_key_version,
            system_prompt_nonce: settingRow.system_prompt_nonce,
            system_prompt_auth_tag: settingRow.system_prompt_auth_tag,
            system_prompt_ciphertext: settingRow.system_prompt_ciphertext
          }, 'system_prompt').toString('utf8');
          user.settings.systemPrompt = plain;
        } catch {
          throw new Error('Could not decrypt a saved system prompt. Check BOT_DATA_ENCRYPTION_KEY.');
        }
      }

      user.providerApiKeys = {};
      const credentials = (credentialsByUser.get(id) || [])
        .slice()
        .sort((left, right) =>
          epoch(left.created_at || left.updated_at) - epoch(right.created_at || right.updated_at));
      for (const credential of credentials) {
        try {
          const providerId = String(credential.provider_id || 'custom').trim().toLowerCase().slice(0, 64);
          if (!providerId) continue;
          user.providerApiKeys[providerId] = {
            key: decryptBuffer({
              secret_key_version: credential.crypto_key_version,
              secret_nonce: credential.secret_nonce,
              secret_auth_tag: credential.secret_auth_tag,
              secret_ciphertext: credential.secret_ciphertext
            }, 'secret').toString('utf8'),
            savedAt: epoch(credential.created_at || credential.updated_at)
          };
        } catch {
          throw new Error('Could not decrypt a saved provider key. Check BOT_DATA_ENCRYPTION_KEY.');
        }
      }
      const providerEntries = Object.entries(user.providerApiKeys);
      if (providerEntries.length > 15) {
        for (const [providerId] of providerEntries.slice(0, providerEntries.length - 15)) {
          delete user.providerApiKeys[providerId];
        }
      }
      const activeCredentialId = activeProviderCredentialId(user);
      let activeCredential = user.providerApiKeys[activeCredentialId];
      // Migrate the legacy generic "custom" credential to the endpoint-scoped
      // identity only when no endpoint-specific credential exists.
      if (!activeCredential && activeCredentialId.startsWith('custom-') &&
          user.providerApiKeys.custom) {
        activeCredential = user.providerApiKeys.custom;
        user.providerApiKeys[activeCredentialId] = activeCredential;
        delete user.providerApiKeys.custom;
      }
      user.apiKey = activeCredential ? activeCredential.key : '';

      const proRow = proByUser.get(id);
      const payments = paymentsByUser.get(id) || [];
      const paid = [];
      const pending = [];
      for (const payment of payments) {
        const record = payment.metadata && payment.metadata.record;
        if (payment.status === 'pending') {
          pending.push(record || {
            payload: payment.invoice_payload,
            days: payment.duration_days,
            amount: payment.amount_stars,
            currency: payment.currency,
            expiresAt: epoch(payment.invoice_expires_at)
          });
        } else if (payment.telegram_payment_charge_id) {
          paid.push(record || {
            telegramPaymentChargeId: payment.telegram_payment_charge_id,
            amount: payment.amount_stars,
            currency: payment.currency,
            days: payment.duration_days,
            paidAt: epoch(payment.paid_at),
            expiresAt: epoch(payment.access_expires_at),
            refundPendingAt: epoch(payment.refund_pending_at) || undefined,
            refundedAt: epoch(payment.refunded_at) || undefined,
            accessRevokedAt: epoch(payment.access_revoked_at) || undefined,
            refundStatus: payment.refund_status || undefined
          });
        }
      }
      const promoRecords = (redemptionsByUser.get(id) || []).map((row) => ({
        code: row.code,
        days: row.duration_days,
        redeemedAt: epoch(row.redeemed_at)
      }));
      user.pro = {
        expiresAt: epoch(proRow && proRow.expires_at),
        trialStartedAt: epoch(proRow && proRow.trial_started_at) || undefined,
        trialExpiresAt: epoch(proRow && proRow.trial_expires_at) || undefined,
        payments: paid,
        promoRedemptions: promoRecords
      };
      user.pendingStarPayments = pending;

      const integration = integrationsByUser.get(id);
      if (integration && integration.provider_id === 'github' && integration.credentials_ciphertext) {
        try {
          user.githubConnector = decryptJsonColumn(integration, 'credentials');
        } catch {
          throw new Error('Could not decrypt GitHub credentials. Check BOT_DATA_ENCRYPTION_KEY.');
        }
      }
      const oauth = oauthByUser.get(id);
      if (oauth && oauth.provider_id === 'github') {
        try {
          user.githubOAuthPending = {
            nonceHash: oauth.nonce_hash,
            codeVerifier: decryptBuffer({
              code_verifier_key_version: oauth.crypto_key_version,
              code_verifier_nonce: oauth.code_verifier_nonce,
              code_verifier_auth_tag: oauth.code_verifier_auth_tag,
              code_verifier_ciphertext: oauth.code_verifier_ciphertext
            }, 'code_verifier').toString('utf8'),
            expiresAt: epoch(oauth.expires_at)
          };
        } catch {
          throw new Error('Could not decrypt a GitHub OAuth session. Check BOT_DATA_ENCRYPTION_KEY.');
        }
      }
      users[id] = user;
    }

    const outboxByUpdate = new Map();
    for (const row of rows('telegram_outbox')) {
      try {
        const payload = decryptJsonColumn(row, 'payload');
        payload.status = row.status;
        payload.createdAt = epoch(row.created_at);
        if (row.delivered_at) payload.deliveredAt = epoch(row.delivered_at);
        if (row.discarded_at) payload.discardedAt = epoch(row.discarded_at);
        if (!outboxByUpdate.has(Number(row.telegram_update_id))) outboxByUpdate.set(Number(row.telegram_update_id), []);
        outboxByUpdate.get(Number(row.telegram_update_id)).push({ ...payload, index: Number(row.sequence_no) });
      } catch {
        throw new Error('Could not decrypt a pending Telegram delivery. Check BOT_DATA_ENCRYPTION_KEY.');
      }
    }

    const queue = [];
    const processedUpdateIds = [];
    const deadLetterUpdates = [];
    for (const row of rows('telegram_updates')) {
      const updateId = Number(row.telegram_update_id);
      if (row.status === 'completed') {
        processedUpdateIds.push(updateId);
        continue;
      }
      if (row.status === 'dead_letter') {
        try {
          deadLetterUpdates.push(decryptJsonColumn(row, 'payload'));
        } catch {
          throw new Error('Could not decrypt a failed Telegram update. Check BOT_DATA_ENCRYPTION_KEY.');
        }
        continue;
      }
      if (row.status !== 'queued' && row.status !== 'processing') continue;
      try {
        const update = decryptJsonColumn(row, 'payload');
        queue.push({
          updateId,
          userKey: row.processing_key,
          update,
          status: row.status,
          attempts: Number(row.attempts) || 0,
          lastErrorCode: row.last_error_code == null ? undefined : Number(row.last_error_code),
          lastErrorName: row.last_error_name || undefined,
          lastFailedAt: epoch(row.last_error_at) || undefined,
          nextAttemptAt: epoch(row.next_attempt_at),
          createdAt: epoch(row.created_at),
          startedAt: epoch(row.locked_at) || undefined,
          outbox: (outboxByUpdate.get(updateId) || []).sort((a, b) => a.index - b.index)
            .map(({ index, ...entry }) => entry)
        });
      } catch {
        throw new Error('Could not decrypt a queued Telegram update. Check BOT_DATA_ENCRYPTION_KEY.');
      }
    }

    queue.sort((left, right) =>
      left.createdAt - right.createdAt || left.updateId - right.updateId);
    deadLetterUpdates.sort((left, right) =>
      epoch(left.failedAt) - epoch(right.failedAt));

    const promocodes = {};
    for (const row of rows('promo_codes')) {
      promocodes[row.code] = {
        days: Number(row.duration_days),
        maxUses: Number(row.max_uses),
        enabled: row.enabled === true,
        expiresAt: epoch(row.expires_at) || undefined,
        createdAt: epoch(row.created_at),
        createdBy: row.created_by_telegram_user_id == null ? '' : String(row.created_by_telegram_user_id),
        disabledAt: epoch(row.disabled_at) || undefined,
        redemptions: []
      };
    }
    for (const row of rows('promo_redemptions')) {
      if (!promocodes[row.code]) continue;
      promocodes[row.code].redemptions.push({
        userId: String(row.telegram_user_id),
        redeemedAt: epoch(row.redeemed_at)
      });
    }
    const adminLogs = rows('admin_logs').map((row) => ({
      at: epoch(row.created_at),
      actorId: row.actor_telegram_user_id == null ? '' : String(row.actor_telegram_user_id),
      action: row.action,
      targetId: row.target_telegram_user_id == null ? '' : String(row.target_telegram_user_id),
      summary: row.summary || ''
    })).sort((a, b) => a.at - b.at).slice(-300);

    return {
      version: 1,
      users,
      queue,
      processedUpdateIds: processedUpdateIds.sort((a, b) => a - b).slice(-MAX_PROCESSED_UPDATE_IDS),
      deadLetterUpdates: deadLetterUpdates.slice(-MAX_DEAD_LETTERS),
      promocodes,
      adminLogs
    };
  }

  function hasData(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    return ['users', 'chats', 'messages', 'telegram_updates', 'promo_codes', 'admin_logs']
      .some((key) => Array.isArray(snapshot[key]) && snapshot[key].length > 0);
  }

  return {
    loadState,
    fetchSnapshot,
    syncUser,
    syncQueue,
    syncGlobal,
    hasData,
    fromSnapshot
  };
}