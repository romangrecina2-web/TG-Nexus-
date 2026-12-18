  const INLINE_RESULT_TTL_MS = 15 * 60_000;
  const MAX_PENDING_INLINE_RESULTS = 1_000;
  const pendingInlineResults = new Map();
  const activeInlineGenerations = new Set();

  function prunePendingInlineResults(now = Date.now()) {
    for (const [token, item] of pendingInlineResults) {
      if (!item || Number(item.expiresAt) <= now) pendingInlineResults.delete(token);
    }
    while (pendingInlineResults.size > MAX_PENDING_INLINE_RESULTS) {
      const oldest = pendingInlineResults.keys().next().value;
      if (oldest === undefined) break;
      pendingInlineResults.delete(oldest);
    }
  }

  function inlineSetupMessage(user) {
    if (!user || user.termsAcceptedVersion !== REQUIRED_TERMS_VERSION) {
      return 'Сначала откройте @SitestAI_bot в личном чате и завершите /start.';
    }
    if (!user.apiKey) {
      return 'Сначала выберите провайдера и сохраните его API-ключ в личном чате с @SitestAI_bot.';
    }
    const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
    if (!profile || !profile.url) {
      return 'Провайдер не настроен. Откройте @SitestAI_bot и выберите провайдера.';
    }
    const model = String(user.model || defaultModelForUser(user) || '').trim();
    if (!model || model === 'не выбрана') {
      return 'Для выбранного провайдера не задана модель по умолчанию. Выберите модель один раз в личном чате с @SitestAI_bot.';
    }
    return '';
  }

  async function handleInlineQuery(query) {
    if (!query || typeof query.id !== 'string' || !query.id ||
        !query.from || !Number.isSafeInteger(Number(query.from.id))) return false;

    const prompt = String(query.query || '').trim().slice(0, 256);
    const userId = String(query.from.id);
    let setupMessage = '';
    if (!store.enabled) {
      setupMessage = 'Защищённое хранилище TG Nexus временно недоступно.';
    } else {
      try {
        const user = store.getUser(userId);
        user.id = userId;
        normalizeProviderApiKeys(user);
        setupMessage = inlineSetupMessage(user);
      } catch {
        setupMessage = 'Не удалось загрузить настройки TG Nexus. Повторите попытку позже.';
      }
    }

    const results = [];
    if (!prompt) {
      results.push({
        type: 'article',
        id: 'inline-help',
        title: 'Введите запрос для TG Nexus AI',
        description: 'Напишите вопрос после имени бота',
        input_message_content: {
          message_text: 'Чтобы задать вопрос, введите @SitestAI_bot и текст запроса.'
        }
      });
    } else if (setupMessage) {
      results.push({
        type: 'article',
        id: 'inline-setup',
        title: 'Настройте TG Nexus AI',
        description: setupMessage.slice(0, 180),
        input_message_content: { message_text: setupMessage }
      });
    } else {
      const token = crypto.randomBytes(12).toString('hex');
      const now = Date.now();
      prunePendingInlineResults(now);
      pendingInlineResults.set(token, {
        userId,
        prompt,
        createdAt: now,
        expiresAt: now + INLINE_RESULT_TTL_MS
      });
      results.push({
        type: 'article',
        id: token,
        title: 'Ответить с помощью TG Nexus AI',
        description: prompt.slice(0, 180),
        input_message_content: {
          message_text: prompt + '\n\n⏳ Обрабатываю запрос…'
        },
        reply_markup: {
          inline_keyboard: [[{ text: '⏳', callback_data: 'ia:' + token }]]
        }
      });
    }

    try {
      await telegramRequest('answerInlineQuery', {
        inline_query_id: query.id,
        results,
        cache_time: 0,
        is_personal: true
      });
    } catch (error) {
      for (const [token, item] of pendingInlineResults) {
        if (item.userId === userId && item.prompt === prompt && item.createdAt >= Date.now() - 2_000) {
          pendingInlineResults.delete(token);
        }
      }
      throw error;
    }
    return true;
  }

  async function runInlineGeneration(token, inlineMessageId, callbackQueryId = '') {
    const pending = pendingInlineResults.get(token);
    if (!pending) {
      if (callbackQueryId) await safeAnswerCallback(callbackQueryId, 'Этот запрос уже завершён или устарел.');
      return false;
    }
    if (activeInlineGenerations.has(token)) {
      if (callbackQueryId) await safeAnswerCallback(callbackQueryId, 'Запрос уже обрабатывается.');
      return true;
    }
    const targetInlineMessageId = String(inlineMessageId || '').trim();
    if (!targetInlineMessageId) {
      if (callbackQueryId) await safeAnswerCallback(callbackQueryId, 'Telegram не передал ID inline-сообщения.');
      return false;
    }

    activeInlineGenerations.add(token);
    if (callbackQueryId) await safeAnswerCallback(callbackQueryId, 'Запускаю генерацию…');
    let finalText = '';
    try {
      const user = store.getUser(pending.userId);
      user.id = pending.userId;
      normalizeProviderApiKeys(user);
      const setupMessage = inlineSetupMessage(user);
      if (setupMessage) {
        finalText = setupMessage;
      } else if (!checkRateLimit(pending.userId)) {
        finalText = 'Слишком много запросов. Подождите немного и повторите.';
      } else {
        const model = String(user.model || defaultModelForUser(user) || '').trim();
        const requestChat = { model, messages: [{ role: 'user', content: pending.prompt }] };
        const answer = await requestAssistant(user, requestChat, { inline: true });
        const chunks = splitTelegramText(String(answer || '').trim(), 3_900);
        finalText = chunks.length > 1 ? chunks[0] + '\n\n…' : (chunks[0] || 'Модель вернула пустой ответ.');
      }
    } catch (error) {
      const reason = sanitizeProviderError(error && error.message || 'Неизвестная ошибка провайдера.');
      finalText = 'Не удалось получить ответ от ИИ.\nПричина: ' + reason;
    }

    try {
      await editInlineTelegramMessage(targetInlineMessageId, finalText, { inline_keyboard: [] });
    } finally {
      activeInlineGenerations.delete(token);
      pendingInlineResults.delete(token);
    }
    return true;
  }

  async function handleChosenInlineResult(chosen) {
    if (!chosen || !chosen.from || chosen.from.id == null) return false;
    const token = String(chosen.result_id || '');
    if (!/^[a-f0-9]{24}$/i.test(token)) return false;
    const pending = pendingInlineResults.get(token);
    if (!pending || pending.userId !== String(chosen.from.id)) return false;
    if (!chosen.inline_message_id) return false;
    return await runInlineGeneration(token, chosen.inline_message_id);
  }

  async function handleInlineFallbackCallback(query) {
    if (!query || typeof query.id !== 'string') return false;
    const match = String(query.data || '').match(/^ia:([a-f0-9]{24})$/i);
    if (!match) return false;
    const token = match[1];
    const pending = pendingInlineResults.get(token);
    const userId = query.from && query.from.id;
    if (!pending || String(userId) !== pending.userId) {
      await safeAnswerCallback(query.id, 'Этот запрос уже завершён или устарел.');
      return true;
    }
    return await runInlineGeneration(token, query.inline_message_id, query.id);
  }
