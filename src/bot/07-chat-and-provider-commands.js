  function isPrivateUserMessage(message) {
    return !!(message && message.chat && message.chat.type === 'private' &&
      message.from && !message.from.is_bot && Number(message.chat.id) === Number(message.from.id));
  }

  function parseCommand(text) {
    const match = String(text || '').match(/^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    return match ? { name: match[1].toLowerCase(), args: String(match[2] || '').trim() } : null;
  }

  function nextChatTitle(user) {
    let max = 0;
    user.chats.forEach((chat) => {
      const match = String(chat.title || '').match(/^Чат\s+(\d+)$/i);
      if (match) max = Math.max(max, Number(match[1]));
    });
    return uiText(user, 'Чат ', 'Chat ') + (max + 1);
  }

  function createChat(user, title) {
    const now = Date.now();
    const chat = {
      id: crypto.randomUUID(),
      title: String(title || nextChatTitle(user)).replace(/\s+/g, ' ').trim().slice(0, 100) || nextChatTitle(user),
      model: user.model || defaultModelForUser(user),
      createdAt: now,
      updatedAt: now,
      messages: []
    };
    user.chats.unshift(chat);
    if (user.chats.length > MAX_CHATS_PER_USER) user.chats.length = MAX_CHATS_PER_USER;
    user.activeChatId = chat.id;
    return chat;
  }

  function activeChat(user) {
    return user.chats.find((chat) => chat.id === user.activeChatId) || null;
  }

  function ensureTelegramTopicMap(user) {
    if (!user.telegramTopics || typeof user.telegramTopics !== 'object' || Array.isArray(user.telegramTopics)) {
      user.telegramTopics = { welcome: null, settings: null, chats: {} };
    }
    if (!user.telegramTopics.chats || typeof user.telegramTopics.chats !== 'object' || Array.isArray(user.telegramTopics.chats)) {
      user.telegramTopics.chats = {};
    }
    return user.telegramTopics;
  }

  const pendingTelegramTopicCreations = new Map();

  async function ensureTelegramTopic(userId, kind, title, chatId = null) {
    if (!telegramTopicsEnabled) return null;
    if (!store.enabled) throw new Error('Encrypted storage is not configured.');
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('Invalid Telegram user ID.');
    if (!['welcome', 'settings', 'chat'].includes(kind)) throw new TypeError('Invalid Telegram topic kind.');
    const user = store.getUser(id);
    user.id = String(id);
    const topics = ensureTelegramTopicMap(user);
    const chatKey = kind === 'chat' ? String(chatId || '') : '';
    if (kind === 'chat' && (!chatKey || !user.chats.some((chat) => chat && chat.id === chatKey))) {
      throw new Error('The internal chat for this Telegram topic was not found.');
    }

    const topicKey = JSON.stringify([id, kind, chatKey]);
    const existing = Number(kind === 'chat' ? topics.chats[chatKey] : topics[kind]);
    if (Number.isSafeInteger(existing) && existing > 0) return existing;

    const pending = pendingTelegramTopicCreations.get(topicKey);
    if (pending) return pending;

    const creation = (async () => {
      // Re-read the encrypted store after entering the single-flight gate.
      const currentUser = store.getUser(id);
      currentUser.id = String(id);
      const currentTopics = ensureTelegramTopicMap(currentUser);
      if (kind === 'chat' && !currentUser.chats.some((chat) => chat && chat.id === chatKey)) {
        throw new Error('The internal chat for this Telegram topic was not found.');
      }

      const currentExisting = Number(kind === 'chat' ? currentTopics.chats[chatKey] : currentTopics[kind]);
      if (Number.isSafeInteger(currentExisting) && currentExisting > 0) return currentExisting;

      const topicName = String(title || (kind === 'welcome' ? 'Welcome' : kind === 'settings' ? 'Settings' : 'Chat'))
        .replace(/\s+/g, ' ').trim().slice(0, 128) || 'TG Nexus';
      const created = await telegramRequest('createForumTopic', { chat_id: id, name: topicName });
      const threadId = Number(created && created.message_thread_id);
      if (!Number.isSafeInteger(threadId) || threadId <= 0) {
        throw new Error('Telegram did not return a valid message_thread_id for the new topic.');
      }
      if (kind === 'chat') currentTopics.chats[chatKey] = threadId;
      else currentTopics[kind] = threadId;
      store.save();
      return threadId;
    })();

    pendingTelegramTopicCreations.set(topicKey, creation);
    try {
      return await creation;
    } finally {
      if (pendingTelegramTopicCreations.get(topicKey) === creation) {
        pendingTelegramTopicCreations.delete(topicKey);
      }
    }
  }

  function findChatByTelegramThread(user, messageThreadId) {
    const threadId = Number(messageThreadId);
    if (!Number.isSafeInteger(threadId) || threadId <= 0) return null;
    const topics = ensureTelegramTopicMap(user);
    return user.chats.find((chat) => chat && Number(topics.chats[chat.id]) === threadId) || null;
  }

  function chatListText(user) {
    const t = (uk, en) => uiText(user, uk, en);
    if (!user.chats.length) return t('Чатів поки немає. Створіть перший командою /add_chat.', 'There are no chats yet. Create the first one with /add_chat.');
    const lines = [t('Ваші чати:', 'Your chats:')];
    user.chats.forEach((chat, index) => {
      const active = chat.id === user.activeChatId ? t(' ← активний', ' ← active') : '';
      lines.push((index + 1) + '. ' + chat.title + active);
    });
    return lines.join('\n');
  }

  async function sendModelList(chatId, models, activeModel, user = {}) {
    const t = (uk, en) => uiText(user, uk, en);
    const unique = [...new Set(models)];
    if (!unique.length) {
      await sendText(chatId, t('Постачальник не повернув список моделей. Перевірте налаштування API.', 'The provider returned no model list. Check your API settings.'));
      return;
    }
    const header = t('Поточна модель: ', 'Current model: ') + activeModel + '\n' +
      t('Доступні моделі', 'Available models') + ' (' + unique.length + '):\n';
    await sendText(chatId, header + unique.map((model) => '• ' + model).join('\n'));
  }

  function providerProfile(user, endpoint) {
    const base = normalizeApiBase(endpoint || user.apiBaseUrl || apiBaseUrl);
    const byId = findProviderById(user.apiProviderId);
    const byUrl = findProviderByUrl(base);
    const catalog = byId && normalizeApiBase(byId.url) === base ? byId : byUrl;
    return {
      id: catalog ? catalog.id : (user.apiProviderId || 'custom'),
      url: base,
      protocol: catalog ? (catalog.protocol || 'openai') :
        (['anthropic', 'openai', 'responses'].includes(user.apiProtocol) ? user.apiProtocol : 'openai'),
      authType: catalog ? (catalog.authType || 'bearer') :
        (['bearer', 'key', 'api-key', 'x-api-key'].includes(user.apiAuthType) ? user.apiAuthType : 'bearer'),
      modelsEndpoint: catalog ? catalog.modelsEndpoint !== false : user.modelsEndpoint !== false,
      chatPath: catalog && catalog.chatPath,
      responsesPath: catalog && catalog.responsesPath,
      messagesPath: catalog && catalog.messagesPath,
      modelsPath: catalog && catalog.modelsPath,
      pricingPath: catalog && catalog.pricingPath,
      responsesModels: catalog && catalog.responsesModels,
      responsesImages: catalog && catalog.responsesImages,
      notice: catalog && catalog.notice
    };
  }

  async function getModels(apiKey, endpoint = apiBaseUrl, user = {}) {
    const profile = providerProfile(user, endpoint);
    if (!profile.url) throw new Error('Provider endpoint is not configured.');
    const request = PROVIDER_ADAPTERS.modelsRequest(profile, apiKey, false);
    const response = await fetchImpl(request.url, {
      method: 'GET',
      headers: request.headers,
      signal: AbortSignal.timeout(20_000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(providerErrorSummary(response.status, extractProviderErrorMessage(payload)));
    }
    const models = PROVIDER_ADAPTERS.extractModels(profile, payload);
    const configured = String(process.env.AI_ALLOWED_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean);
    return [...new Set(models.length ? models : configured)];
  }


  function checkRateLimit(userId) {
    const now = Date.now();
    if (now - globalRateStartedAt >= 60_000) {
      globalRateStartedAt = now;
      globalRateCount = 0;
    }
    if (globalRateCount >= GLOBAL_AI_LIMIT_PER_MINUTE) return false;
    if (now - lastRateSweep >= 60_000) {
      for (const [id, bucket] of rateBuckets) {
        if (now - bucket.lastSeen > 180_000) rateBuckets.delete(id);
      }
      lastRateSweep = now;
    }
    const id = String(userId);
    const previous = rateBuckets.get(id);
    if (!previous) {
      if (rateBuckets.size >= 10_000) return false;
      rateBuckets.set(id, { startedAt: now, lastSeen: now, count: 1 });
      globalRateCount += 1;
      return true;
    }
    if (now - previous.startedAt >= 60_000) {
      previous.startedAt = now;
      previous.count = 0;
    }
    if (previous.count >= 12) return false;
    previous.count += 1;
    previous.lastSeen = now;
    globalRateCount += 1;
    return true;
  }

  const USER_COMMAND_COOLDOWNS_MS = Object.freeze({
    key: 30_000,
    promocode: 60_000,
    test: 60_000
  });

  function getUserCommandCooldown(user, command, now = Date.now()) {
    const durationMs = USER_COMMAND_COOLDOWNS_MS[command];
    if (!durationMs) throw new TypeError('Unsupported Telegram command cooldown.');

    const saved = user && user.commandCooldowns &&
      typeof user.commandCooldowns === 'object' && !Array.isArray(user.commandCooldowns)
      ? user.commandCooldowns : null;
    const until = saved ? Math.max(0, Number(saved[command]) || 0) : 0;
    const remainingMs = Math.max(0, until - now);
    return {
      allowed: remainingMs <= 0,
      remainingSeconds: Math.ceil(remainingMs / 1000),
      durationMs
    };
  }

  function beginUserCommandCooldown(user, command, options = {}) {
    if (!user || typeof user !== 'object') throw new TypeError('A Telegram user is required for command cooldowns.');
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const status = getUserCommandCooldown(user, command, now);
    if (!status.allowed) return status;

    const previousContainer = user.commandCooldowns;
    const hadValidContainer = !!previousContainer && typeof previousContainer === 'object' &&
      !Array.isArray(previousContainer);
    if (!hadValidContainer) user.commandCooldowns = {};
    const cooldowns = user.commandCooldowns;
    const hadPreviousValue = Object.prototype.hasOwnProperty.call(cooldowns, command);
    const previousValue = cooldowns[command];
    cooldowns[command] = now + status.durationMs;

    let rolledBack = false;
    const rollback = () => {
      if (rolledBack) return;
      rolledBack = true;
      if (hadValidContainer) {
        if (hadPreviousValue) cooldowns[command] = previousValue;
        else delete cooldowns[command];
      } else if (previousContainer === undefined) {
        delete user.commandCooldowns;
      } else {
        user.commandCooldowns = previousContainer;
      }
    };

    if (options.persist !== false) {
      try {
        store.save();
      } catch (error) {
        rollback();
        throw error;
      }
    }
    return { ...status, allowed: true, remainingSeconds: 0, rollback };
  }

  function formatCommandCooldownTime(seconds, user) {
    const value = Math.max(1, Math.ceil(Number(seconds) || 1));
    if (user && user.language === 'en') return formatElapsedDuration(value, 'en');
    if (value < 60) return value + ' сек';
    const minutes = Math.floor(value / 60);
    const remainingSeconds = value % 60;
    return minutes + ' хв' + (remainingSeconds ? ' ' + remainingSeconds + ' сек' : '');
  }

  function userCommandCooldownMessage(user, command, remainingSeconds) {
    const messages = {
      key: [
        'Змінювати API-ключ можна не частіше ніж раз на 30 секунд. Зачекайте ',
        'API keys can only be changed once every 30 seconds. Please wait '
      ],
      promocode: [
        'Забагато спроб активації промокоду. Зачекайте ',
        'Too many promo-code activation attempts. Please wait '
      ],
      test: [
        'Перевірку підключення можна запускати раз на хвилину. Зачекайте ',
        'Connection tests are limited to once per minute. Please wait '
      ]
    };
    const pair = messages[command];
    if (!pair) throw new TypeError('Unsupported Telegram command cooldown message.');
    return uiText(user, pair[0], pair[1]) + formatCommandCooldownTime(remainingSeconds, user) + '.';
  }

  async function handleKeyCommand(message, args) {
    // Delete the command immediately so the credential is not retained in Telegram chat history.
    try { await deleteTelegramMessage(message.chat.id, message.message_id); } catch {}
    let user = {};
    try { if (store.enabled) user = store.getUser(message.from.id); } catch {}

    if (!args || /\s/.test(args) || args.length > 2_048) {
      await sendText(message.chat.id, uiText(user, 'Використання: /key ваш_API_ключ', 'Usage: /key your_API_key'));
      return;
    }
    if (!store.enabled) {
      await sendText(message.chat.id, uiText(user, 'Захищене сховище не налаштовано на сервері. Зверніться до адміністратора.', 'Secure storage is not configured on the server. Contact the administrator.'));
      return;
    }

    try {
      if (!store.enabled) throw new Error('Secure store unavailable');
      user = store.getUser(message.from.id);
      const inferredProviderId = identifyApiKeyProviderId(args);
      const selectedProfile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
      if (inferredProviderId && selectedProfile && inferredProviderId !== selectedProfile.id) {
        const inferredProvider = findProviderById(inferredProviderId);
        await sendText(message.chat.id,
          uiText(user,
          'За форматом ключ схожий на ключ ',
          'This key format looks like a key for ') + (inferredProvider ? inferredProvider.name : inferredProviderId) +
          uiText(user, ', але зараз вибрано ', ', but the selected provider is ') + currentProviderName(user) +
          uiText(user, '. Ключ не збережено й не надіслано. Перемкніть постачальника командою /provider ', '. The key was not saved or sent. Switch providers with /provider ') +
          inferredProviderId + uiText(user, ', а потім повторіть /key.', ', then retry /key.'));
        return;
      }
      const cooldown = beginUserCommandCooldown(user, 'key', { persist: false });
      if (!cooldown.allowed) {
        await sendText(message.chat.id,
          userCommandCooldownMessage(user, 'key', cooldown.remainingSeconds));
        return;
      }

      const previousKey = user.apiKey;
      const previousProviderApiKeys = JSON.parse(JSON.stringify(user.providerApiKeys || {}));
      try {
        rememberProviderApiKey(user, providerCredentialId(user), args);
        user.apiKey = args;
        store.save();
      } catch (error) {
        user.apiKey = previousKey;
        user.providerApiKeys = previousProviderApiKeys;
        cooldown.rollback();
        throw error;
      }
      await sendText(message.chat.id,
        uiText(user, 'Ключ збережено для постачальника ', 'API key saved for ') + currentProviderName(user) + '.\n' +
        uiText(user, 'Це ще не перевірка доступу: виконайте /test після вибору моделі.', 'This does not verify access yet. Run /test after selecting a model.'));
    } catch {
      await sendText(message.chat.id, uiText(user, 'Не вдалося безпечно зберегти ключ. Зверніться до адміністратора.', 'Could not save the key securely. Contact the administrator.'));
    }
  }

  function listProvidersText(user) {
    const current = currentProvider(user);
    return 'Текущий провайдер: ' + currentProviderName(user) + '.\n' +
      'Выберите командой /provider [ID]:\n' +
      PROVIDER_CATALOG.map((provider) =>
        (current && current.id === provider.id ? '✓ ' : '• ') + provider.id + ' — ' + provider.name
      ).join('\n');
  }

  async function handleProviderCommand(message, user, args) {
    if (!args) {
      await sendText(message.chat.id, listProvidersText(user));
      return;
    }
    const normalized = args.trim().toLowerCase();
    const provider = findProviderById(normalized) ||
      PROVIDER_CATALOG.find((item) => item.name.toLowerCase() === normalized) || null;
    if (!provider) {
      await sendText(message.chat.id, uiText(user, 'Постачальника не знайдено. Використайте /provider, щоб побачити підтримувані варіанти.', 'Provider not found. Use /provider to view supported options.'));
      return;
    }
    const result = changeProvider(user, provider.id);
    if (!result.ok) {
      await sendText(message.chat.id, uiText(user, 'Не вдалося перемкнути постачальника. Перевірте налаштування та спробуйте ще раз.', 'Could not switch providers. Check your settings and try again.'));
      return;
    }
    await sendText(message.chat.id, result.changed
      ? uiText(user, 'Постачальника змінено: ', 'Provider changed: ') + provider.name +
        (result.restoredKey
          ? uiText(user, '.\nРаніше збережений ключ цього постачальника відновлено.', '.\nThe previously saved key for this provider has been restored.')
          : uiText(user, '.\nДля цього постачальника ключ ще не збережено. Додайте його командою /key [ключ].', '.\nNo key is saved for this provider yet. Add one with /key [key].')) +
        uiText(user, '\nКлючі зберігаються окремо (максимум 15 постачальників); найдавніший за використанням видаляється при перевищенні ліміту. Модель можна вибрати командою /model.', '\nKeys are stored separately (up to 15 providers); the oldest saved key is removed when the limit is exceeded. Choose a model with /model.')
      : provider.name + uiText(user, ' уже вибрано. Перевірте або додайте ключ командою /key, а модель — командою /model.', ' is already selected. Check or add a key with /key and choose a model with /model.'));
  }

  async function handleModelCommand(message, user, args, targetChatId = '') {
    // An explicit model ID does not depend on the provider's optional /models
    // catalogue. A command from a mapped topic targets only that chat.
    if (args) {
      const manualModel = String(args).trim();
      if (!manualModel || manualModel.length > 256 || /\s/.test(manualModel)) {
        await sendText(message.chat.id, uiText(user, 'Вкажіть один ID моделі без пробілів: /model [ID моделі].', 'Provide one model ID without spaces: /model [model ID].'));
        return;
      }

      clearModelCatalogState(user, true);
      const targetChat = targetChatId
        ? (Array.isArray(user.chats) ? user.chats.find((chat) => chat && String(chat.id) === String(targetChatId)) : null)
        : null;
      if (targetChatId && !targetChat) {
        await sendText(message.chat.id, uiText(user, 'Не вдалося знайти чат цієї теми. Модель не змінено.', 'Could not find the chat for this topic. The model was not changed.'));
        return;
      }
      const selectedChat = selectCatalogModel(user, manualModel, targetChatId);
      const targetLabel = targetChatId && selectedChat
        ? uiText(user, ' для чату «', ' for chat “') + selectedChat.title + '»'
        : '';
      await sendText(message.chat.id,
        uiText(user, 'Модель вибрано вручну', 'Model selected manually') + targetLabel + ': ' + manualModel + '.\n' +
        uiText(user, 'Тепер виконайте /test, щоб перевірити доступ і сумісність.', 'Now run /test to verify access and compatibility.'));
      return;
    }

    await sendTelegramMessage(message.chat.id,
      uiText(user, 'Вибір моделі тепер доступний у загальному каталозі. Відкрийте його кнопкою нижче. Для ручного вибору за ID використовуйте /model [ID моделі].', 'Model selection is now available in the shared catalogue. Open it using the button below. To select a model by ID, use /model [model ID].'),
      {
        reply_markup: {
          inline_keyboard: [[
            { text: uiText(user, 'Відкрити каталог моделей', 'Open model catalogue'), callback_data: 'tn:model' }
          ]]
        }
      });
  }
