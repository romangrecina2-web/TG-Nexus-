  function getTelegramImageAttachment(message) {
    const photos = Array.isArray(message && message.photo)
      ? message.photo.filter((photo) => photo && typeof photo.file_id === 'string' && photo.file_id.trim())
      : [];
    if (photos.length) {
      const photo = photos.slice().sort((a, b) => {
        const areaA = (Number(a.width) || 0) * (Number(a.height) || 0);
        const areaB = (Number(b.width) || 0) * (Number(b.height) || 0);
        if (areaA !== areaB) return areaB - areaA;
        return (Number(b.file_size) || 0) - (Number(a.file_size) || 0);
      })[0];
      return { type: 'image', fileId: photo.file_id, mimeType: 'image/jpeg' };
    }

    const document = message && message.document;
    const documentMimeType = String(document && document.mime_type || '')
      .split(';')[0].trim().toLowerCase();
    if (document && typeof document.file_id === 'string' && document.file_id.trim() &&
        ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(documentMimeType)) {
      return { type: 'image', fileId: document.file_id, mimeType: documentMimeType };
    }
    return null;
  }

  const pendingRegenerationRequests = new Set();

  async function finishGenerationFailure(indicator, text, requestId, buttonText) {
    try {
      await indicator.finishRich(buildAssistantRichMessage(text, requestId, buttonText));
    } catch {
      // Rich message delivery may fail after an upstream timeout (for example,
      // during a Telegram API outage or rate limit). Always try a plain-text
      // completion so the user is not left with a permanent generation spinner.
      await indicator.finish(text);
    }
  }

  async function handleUserMessage(message, user, text, imageAttachment = null) {
    const t = (uk, en) => uiText(user, uk, en);
    let chat = findChatByTelegramThread(user, message.message_thread_id) || activeChat(user);
    if (!chat) chat = createChat(user, nextChatTitle(user));
    user.activeChatId = chat.id;

    let chatThreadId = null;
    try {
      chatThreadId = await ensureTelegramTopic(message.from.id, 'chat', chat.title, chat.id);
    } catch (error) {
      // Keep the existing General-chat behavior if Telegram Topics are unavailable.
    }
    if (Number.isSafeInteger(Number(chatThreadId)) && Number(chatThreadId) > 0 &&
        Number(message.message_thread_id) !== Number(chatThreadId)) {
      return await withMessageThread(Number(chatThreadId), async () => {
        await handleUserMessage({ ...message, message_thread_id: Number(chatThreadId) }, user, text, imageAttachment);
      });
    }
    if (!user.apiKey) {
      store.save();
      await sendText(message.chat.id, t('API-ключ не налаштовано. Додайте його командою /key [ключ постачальника].', 'API key is not configured. Add it with /key [provider key].'));
      return;
    }
    if (!checkRateLimit(message.from.id)) {
      await sendText(message.chat.id, t('Забагато запитів. Зачекайте хвилину й повторіть спробу.', 'Too many requests. Wait one minute and try again.'));
      return;
    }

    const userMessage = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      role: 'user',
      content: text.slice(0, MAX_MESSAGE_LENGTH),
      ...(imageAttachment ? { attachments: [{ ...imageAttachment }] } : {})
    };
    chat.messages.push(userMessage);
    chat.updatedAt = Date.now();
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages.splice(0, chat.messages.length - MAX_MESSAGES_PER_CHAT);
    }
    store.save();

    const indicator = await startGenerationIndicator(message.chat.id, user.language);
    let answer;
    try {
      answer = await requestAssistant(user, chat);
    } catch (error) {
      const selectedModelId = String(chat.model || user.model || defaultModelForUser(user) || 'unselected').slice(0, 256);
      console.error('AI provider request failed.', {
        providerId: String(user.apiProviderId || 'custom').slice(0, 64),
        modelId: selectedModelId,
        httpStatus: Number.isInteger(Number(error && error.status)) ? Number(error.status) : null,
        errorType: String(error && error.name || 'Error').slice(0, 64)
      });
      const reason = sanitizeProviderError(error && error.message || t('Невідома помилка постачальника.', 'Unknown provider error.'));
      const elapsed = indicator.elapsedSeconds();
      const elapsedLabel = elapsed < 1 ? t('менше 1 с', 'under 1 sec') : formatElapsedDuration(elapsed, user.language);
      const failureText = t('Не вдалося отримати відповідь від ШІ за ', 'Could not get an AI response in ') + elapsedLabel + '\n' + t('Причина: ', 'Reason: ') + reason;
      await finishGenerationFailure(indicator, failureText, userMessage.id, '🔄 ' + t('Повторити запит', 'Retry request'));
      return;
    }

    chat.messages.push({ id: crypto.randomUUID(), createdAt: Date.now(), role: 'assistant', content: answer });
    chat.updatedAt = Date.now();
    if (chat.messages.length > MAX_MESSAGES_PER_CHAT) {
      chat.messages.splice(0, chat.messages.length - MAX_MESSAGES_PER_CHAT);
    }
    store.save();

    if (!isCodeArtifactRequest(text) && answer.length <= 3_900) {
      await indicator.finishRich(buildAssistantRichMessage(answer, userMessage.id));
    } else {
      await indicator.finish();
      await sendAssistantResponse(message.chat.id, answer, text, userMessage.id);
    }
  }

  async function handleRegenerateCallback(query, user, data) {
    const t = (uk, en) => uiText(user, uk, en);
    const match = String(data || '').match(/^regen:([0-9a-f-]{36})$/i);
    const message = query && query.message;
    const userId = query && query.from && query.from.id;
    if (!match || !message || !message.chat || userId == null) {
      await safeAnswerCallback(query.id, t('Ця кнопка застаріла. Надішліть новий запит.', 'This button has expired. Send a new request.'));
      return true;
    }

    const requestId = match[1];
    const lockKey = String(userId) + ':' + requestId;
    if (pendingRegenerationRequests.has(lockKey)) {
      await safeAnswerCallback(query.id, t('Цю відповідь уже перегенеровують.', 'This response is already being regenerated.'));
      return true;
    }

    let targetChat = null;
    let promptIndex = -1;
    for (const candidate of Array.isArray(user.chats) ? user.chats : []) {
      if (!candidate || !Array.isArray(candidate.messages)) continue;
      const index = candidate.messages.findIndex((item) =>
        item && item.id === requestId && item.role === 'user');
      if (index >= 0) {
        targetChat = candidate;
        promptIndex = index;
        break;
      }
    }
    if (!targetChat || promptIndex < 0) {
      await safeAnswerCallback(query.id, t('Початковий запит більше не знайдено. Надішліть його ще раз.', 'The original request was not found. Send it again.'));
      return true;
    }
    if (!user.apiKey) {
      await safeAnswerCallback(query.id, t('API-ключ не налаштовано. Додайте його командою /key.', 'API key is not configured. Add it with /key.'));
      return true;
    }
    if (!checkRateLimit(userId)) {
      await safeAnswerCallback(query.id, t('Забагато запитів. Зачекайте хвилину й повторіть спробу.', 'Too many requests. Wait one minute and try again.'));
      return true;
    }

    pendingRegenerationRequests.add(lockKey);
    try {
      await safeAnswerCallback(query.id, t('Перегенерую відповідь…', 'Regenerating response…'));
      const indicator = await startGenerationIndicator(message.chat.id, user.language);
      const promptMessage = targetChat.messages[promptIndex];
      let answer;
      try {
        const requestChat = {
          ...targetChat,
          messages: targetChat.messages.slice(0, promptIndex + 1)
        };
        answer = await requestAssistant(user, requestChat);
      } catch (error) {
        const reason = sanitizeProviderError(error && error.message || 'Неизвестная ошибка провайдера.');
        const elapsed = indicator.elapsedSeconds();
        const elapsedLabel = elapsed < 1 ? t('менше 1 с', 'under 1 sec') : formatElapsedDuration(elapsed, user.language);
        const failureText = t('Не вдалося перегенерувати відповідь за ', 'Could not regenerate the response in ') + elapsedLabel +
          '\n' + t('Причина: ', 'Reason: ') + reason;
        await finishGenerationFailure(indicator, failureText, requestId, '🔄 ' + t('Повторити запит', 'Retry request'));
        return true;
      }

      const assistantIndex = promptIndex + 1;
      const existingAssistant = targetChat.messages[assistantIndex] &&
        targetChat.messages[assistantIndex].role === 'assistant'
        ? targetChat.messages[assistantIndex]
        : null;
      const previousUpdatedAt = targetChat.updatedAt;
      const previousAssistant = existingAssistant
        ? { content: existingAssistant.content, createdAt: existingAssistant.createdAt }
        : null;
      let assistantMessage = existingAssistant;
      try {
        if (assistantMessage) {
          assistantMessage.content = answer;
          assistantMessage.createdAt = Date.now();
        } else {
          assistantMessage = {
            id: crypto.randomUUID(),
            createdAt: Date.now(),
            role: 'assistant',
            content: answer
          };
          targetChat.messages.splice(assistantIndex, 0, assistantMessage);
        }
        targetChat.updatedAt = Date.now();
        if (targetChat.messages.length > MAX_MESSAGES_PER_CHAT) {
          targetChat.messages.splice(0, targetChat.messages.length - MAX_MESSAGES_PER_CHAT);
        }
        store.save();
      } catch (error) {
        if (existingAssistant && previousAssistant) {
          existingAssistant.content = previousAssistant.content;
          existingAssistant.createdAt = previousAssistant.createdAt;
        } else if (!existingAssistant && assistantMessage) {
          const insertedIndex = targetChat.messages.indexOf(assistantMessage);
          if (insertedIndex >= 0) targetChat.messages.splice(insertedIndex, 1);
        }
        targetChat.updatedAt = previousUpdatedAt;
        await indicator.finishRich(buildAssistantRichMessage(
          t('Відповідь отримано, але не вдалося зберегти її в історії. Спробуйте ще раз.', 'The response was received but could not be saved to history. Please try again.'),
          requestId,
          '🔄 ' + t('Повторити запит', 'Retry request')
        ));
        return true;
      }

      await indicator.finish();
      const messageId = Number(message.message_id);
      if (!isCodeArtifactRequest(promptMessage.content) &&
          splitAssistantRichMarkdown(answer).length === 1 &&
          Number.isSafeInteger(messageId)) {
        try {
          await editTelegramRichMessage(
            message.chat.id,
            messageId,
            buildAssistantRichMessage(answer, requestId)
          );
          return true;
        } catch (error) {
          const description = String(error && (error.telegramDescription || error.message) || '');
          if (/message is not modified/i.test(description)) return true;
        }
      }

      if (Number.isSafeInteger(messageId)) {
        try {
          await editTelegramRichMessage(message.chat.id, messageId, {
            markdown: t('Нову версію відповіді сформовано й надіслано нижче.', 'A new version of the response was generated and sent below.')
          });
        } catch {}
      }
      await sendAssistantResponse(message.chat.id, answer, promptMessage.content, requestId);
      return true;
    } finally {
      pendingRegenerationRequests.delete(lockKey);
    }
  }

  async function processMessage(message, parsed, text, imageAttachment = null) {
    const chatId = message.chat.id;
    const command = parsed && parsed.name;
    let localeUser = null;
    try { if (store.enabled) localeUser = store.getUser(message.from.id); } catch {}
    const t = (uk, en) => uiText(localeUser, uk, en);

    if (command === 'start' || command === 'help') return false;
    if (command === 'cancel') {
      const inputKey = String(message.from.id);
      let user = localeUser;
      const promptPending = !!(user && user.pendingSystemPromptInput);
      const timeoutPending = pendingTimeoutInput.has(inputKey);
      const modelSearchPending = pendingModelCatalogSearches.has(inputKey) ||
        !!(user && user.pendingModelCatalogSearch);
      const adminInputPending = pendingAdminInput.has(inputKey);
      if (adminInputPending) pendingAdminInput.delete(inputKey);
      pendingModelCatalogSearches.delete(inputKey);
      const previousPrompt = user && user.pendingSystemPromptInput;
      const previousModelSearch = user && user.pendingModelCatalogSearch;
      if (user && promptPending) delete user.pendingSystemPromptInput;
      if (user && modelSearchPending) delete user.pendingModelCatalogSearch;
      if (user && (promptPending || modelSearchPending)) {
        try { store.save(); } catch (error) {
          if (promptPending) user.pendingSystemPromptInput = previousPrompt;
          if (modelSearchPending) user.pendingModelCatalogSearch = previousModelSearch;
          if (modelSearchPending) pendingModelCatalogSearches.set(inputKey, previousModelSearch);
          throw error;
        }
      }
      pendingTimeoutInput.delete(inputKey);
      const notice = adminInputPending
        ? t('Введення даних адмін-панелі скасовано.', 'Admin panel input cancelled.')
        : promptPending
        ? t('Введення інструкції ШІ скасовано.', 'AI instruction input cancelled.')
        : timeoutPending
          ? t('Введення тайм-ауту скасовано.', 'Timeout input cancelled.')
          : modelSearchPending
            ? t('Пошук моделі скасовано.', 'Model search cancelled.')
            : t('Наразі немає активного введення налаштувань.', 'There is no active settings input right now.');
      await sendText(chatId, notice);
      return true;
    }
    if (command === 'version') {
      await sendText(chatId, 'B3 Release');
      return true;
    }
    if (command === 'info') {
      const ukrainian = [
        '/start — почати роботу та вибрати мову',
        '/language — змінити мову',
        '/help — коротка довідка',
        '/chat — список усіх чатів',
        '/add_chat [назва] — створити й активувати чат',
        '/chat_equip [назва чату] — вибрати наявний чат',
        '/info — список команд',
        '/provider [ID] — вибрати API-постачальника',
        '/key [ключ] — зберегти API-ключ',
        '/model [ID] — вибрати модель для цієї теми або модель за замовчуванням; без аргументу відкрити каталог',
        '/test — перевірити реальний запит до API',
        '/version — версія backend',
        '/settings — налаштування ШІ',
        '/connectors — підключити GitHub до ШІ',
        '/pro — тарифи TG Nexus PRO',
        '/mypro — статус і строк PRO',
        '/promocode CODE — активувати промокод',
        '/paysupport — допомога з платежами',
        '/cancel — скасувати поточне введення',
        '',
        'Created by Mr tet0r'
      ].join('\n');
      const english = [
        '/start — begin and choose a language',
        '/language — change the language',
        '/help — short help',
        '/chat — list all chats',
        '/add_chat [name] — create and activate a chat',
        '/chat_equip [chat name] — switch to an existing chat',
        '/info — list commands',
        '/provider [ID] — select an API provider',
        '/key [key] — save an API key',
        '/model [ID] — select a model for this topic or the default model; without an argument, open the catalogue',
        '/test — test a real API request',
        '/version — backend version',
        '/settings — AI settings',
        '/connectors — connect GitHub to AI',
        '/pro — TG Nexus PRO plans',
        '/mypro — PRO status and expiry',
        '/promocode CODE — redeem a promo code',
        '/paysupport — payment support',
        '/cancel — cancel the current input',
        '',
        'Created by Mr tet0r'
      ].join('\n');
      await sendText(chatId, t(ukrainian, english));
      return true;
    }
    if (command === 'key') {
      await handleKeyCommand(message, parsed.args);
      return true;
    }
    if (command && !['chat', 'add_chat', 'chat_equip', 'model', 'settings', 'provider', 'test',
      'terms', 'pro', 'mypro', 'promocode', 'paysupport', 'refund',
      'promo_create', 'promo_disable', 'promo_list', 'connectors'].includes(command)) {
      await sendText(chatId, t('Невідома команда. Використайте /info, щоб переглянути список команд.', 'Unknown command. Use /info to view the command list.'));
      return true;
    }
    if (!store.enabled) {
      await sendText(chatId, t('Захищене сховище не налаштовано на сервері. Зверніться до адміністратора.', 'Secure storage is not configured on the server. Contact the administrator.'));
      return true;
    }

    let user;
    try {
      user = store.getUser(message.from.id);
      user.id = String(message.from.id);
    } catch {
      await sendText(chatId, t('Не вдалося відкрити зашифроване сховище. Зверніться до адміністратора.', 'Could not open encrypted storage. Contact the administrator.'));
      return true;
    }

    try {

      const pendingAdmin = pendingAdminInput.get(String(message.from.id));
      if (pendingAdmin) {
        if (!isBillingAdmin(message.from.id)) {
          pendingAdminInput.delete(String(message.from.id));
          await sendText(chatId, 'Доступ к этому действию отозван.');
          return true;
        }
        if (!Number.isFinite(Number(pendingAdmin.createdAt)) ||
            Date.now() - Number(pendingAdmin.createdAt) > 10 * 60_000) {
          pendingAdminInput.delete(String(message.from.id));
          await sendText(chatId, 'Время ввода истекло. Откройте админ-панель снова.');
          return true;
        }
        if (command) {
          pendingAdminInput.delete(String(message.from.id));
        } else if (pendingAdmin.type === 'promo_create') {
          const parts = text.trim().split(/\s+/);
          const code = parts[0] || '';
          const days = Number(parts[1]);
          const maxUses = parts[2] === undefined ? 1 : Number(parts[2]);
          const result = store.createPromoCode(code, {
            days, maxUses, createdBy: message.from.id
          });
          if (!result.ok) {
            const errors = {
              invalid_code: 'Код должен содержать 4–32 символа A–Z, 0–9, _ или -.',
              invalid_days: 'Срок должен быть целым числом от 1 до 365 дней.',
              invalid_limit: 'Лимит должен быть от 0 до 100000. Ноль означает без лимита.',
              exists: 'Такой промокод уже существует.'
            };
            await sendText(chatId, errors[result.reason] || 'Не удалось создать промокод.');
            return true;
          }
          pendingAdminInput.delete(String(message.from.id));
          store.appendAdminLog({
            actorId: message.from.id,
            action: 'promo_create',
            summary: 'Создан промокод ' + result.code + ' на ' + result.days + ' дн.'
          });
          await sendAdminPanel(chatId, message.from.id, 'promos');
          return true;
        } else if (pendingAdmin.type === 'user_search') {
          const targetId = text.trim();
          if (!/^\d{1,24}$/.test(targetId)) {
            await sendText(chatId, 'Telegram ID должен содержать только цифры. Повторите ввод или отправьте /cancel.');
            return true;
          }
          pendingAdminInput.delete(String(message.from.id));
          if (!store.getAdminUser(targetId)) {
            await sendText(chatId, 'Пользователь не найден.');
            await sendAdminPanel(chatId, message.from.id, 'users', 0);
            return true;
          }
          await sendAdminPanel(chatId, message.from.id, 'user', 0, targetId);
          return true;
        }
      }
      if (command === 'terms') {
        const appBase = String(options.webAppUrl || process.env.WEB_APP_URL ||
          'https://romangrecina2-web.github.io/TG-Nexus-/').replace(/\/+$/, '') + '/';
        const termsUrl = new URL('terms.html', appBase).toString();
        await sendText(chatId, 'Условия использования TG Nexus: ' + termsUrl);
        return true;
      }
      if (command === 'pro') { await sendProMenu(chatId, message.from.id); return true; }
      if (command === 'mypro') { await sendProStatus(chatId, message.from.id); return true; }
      if (command === 'promocode') {
        if (!parsed.args) { await sendText(chatId, 'Использование: /promocode CODE'); return true; }
        const cooldown = beginUserCommandCooldown(user, 'promocode');
        if (!cooldown.allowed) {
          await sendText(chatId,
            userCommandCooldownMessage(user, 'promocode', cooldown.remainingSeconds));
          return true;
        }
        const result = store.redeemPromoCode(parsed.args, message.from.id);
        const response = {
          not_found: 'Промокод не найден.', disabled: 'Промокод отключён.',
          expired: 'Срок действия промокода истёк.', already_used: 'Вы уже активировали этот промокод.',
          limit: 'Лимит активаций промокода исчерпан.', invalid: 'Промокод имеет некорректные настройки.'
        };
        await sendText(chatId, result.ok
          ? 'Промокод активирован: +' + result.days + ' дней PRO. Доступ до ' + formatProDate(result.expiresAt) + '.'
          : (response[result.reason] || 'Не удалось активировать промокод.'));
        return true;
      }
      if (command === 'paysupport') {
        await sendText(chatId, 'Помощь с платежами TG Nexus: ' + TG_NEXUS_BILLING_SUPPORT_URL +
          '\nНе отправляйте API-ключи или пароли. Для проверки платежа приложите чек Telegram и дату покупки.');
        return true;
      }
      if (command === 'refund') return await handleProRefundCommand(chatId, message.from.id, parsed.args);
      if (command === 'promo_create') return await handlePromoCreateCommand(chatId, message.from.id, parsed.args);
      if (command === 'promo_disable') return await handlePromoDisableCommand(chatId, message.from.id, parsed.args);
      if (command === 'promo_list') return await handlePromoListCommand(chatId, message.from.id);
      if (!command && await handlePendingModelCatalogReply(message, user, text)) return true;
      const timeoutInputKey = String(message.from.id);
      const pendingPrompt = user.pendingSystemPromptInput;
      if (pendingPrompt && !command) {
        const createdAt = Number(pendingPrompt.createdAt);
        if (!Number.isFinite(createdAt) || createdAt <= 0 || Date.now() - createdAt > 10 * 60_000) {
          delete user.pendingSystemPromptInput;
          try { store.save(); } catch (error) {
            user.pendingSystemPromptInput = pendingPrompt;
            throw error;
          }
          await sendText(chatId, 'Время ввода истекло. Откройте /settings и нажмите «Инструкция ИИ» снова.');
          return true;
        }
        const maxPromptLength = hasProAccess(message.from.id) ? MAX_SYSTEM_PROMPT_LENGTH : TG_NEXUS_FREE_PROMPT_LIMIT;
        if (text.length > maxPromptLength) {
          await sendText(chatId, t(
            'Інструкція занадто довга. Максимум — ',
            'The instructions are too long. Maximum length: '
          ) + maxPromptLength + t(
            ' символів для вашого тарифу. Надішліть коротший варіант або /cancel.',
            ' characters for your plan. Send a shorter version or /cancel.'
          ));
          return true;
        }
        const previous = user.settings || {};
        user.settings = { ...previous, systemPrompt: text };
        delete user.pendingSystemPromptInput;
        try { store.save(); } catch (error) {
          user.settings = previous;
          user.pendingSystemPromptInput = pendingPrompt;
          throw error;
        }
        await sendText(chatId, 'Инструкция ИИ сохранена (' + text.length + ' символов).');
        await sendSettings(chatId, user, message.from.id);
        return true;
      }
      if (pendingPrompt && command) {
        delete user.pendingSystemPromptInput;
        try { store.save(); } catch (error) {
          user.pendingSystemPromptInput = pendingPrompt;
          throw error;
        }
      }
      const pendingTimeout = pendingTimeoutInput.get(timeoutInputKey);
      if (pendingTimeout && !command) {
        if (Date.now() - pendingTimeout.createdAt > 10 * 60_000) {
          pendingTimeoutInput.delete(timeoutInputKey);
          await sendText(chatId, 'Время ввода истекло. Откройте /settings и нажмите «Тайм-аут» снова.');
          return true;
        }
        const maxTimeout = hasProAccess(message.from.id) ? 7_200 : 120;
        if (!/^\d{1,4}$/.test(text)) {
          await sendText(chatId, 'Нужно отправить только целое число секунд от 10 до ' + maxTimeout + '. Для отмены — /cancel.');
          return true;
        }
        const seconds = Number(text);
        if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > maxTimeout) {
          await sendText(chatId, t(
            'Значення має бути від 10 до ',
            'The value must be between 10 and '
          ) + maxTimeout + t(
            ' секунд. Поточне значення не змінено.',
            ' seconds. The current setting was not changed.'
          ));
          return true;
        }
        const previous = user.settings || {};
        user.settings = { ...previous, requestTimeoutSeconds: seconds };
        try { store.save(); } catch (error) { user.settings = previous; throw error; }
        pendingTimeoutInput.delete(timeoutInputKey);
        await sendText(chatId, t('Час очікування відповіді постачальника: ', 'Provider response timeout: ') + seconds + t(' секунд.', ' seconds.'));
        await sendSettings(chatId, user, message.from.id);
        return true;
      }
      if (pendingTimeout && command) pendingTimeoutInput.delete(timeoutInputKey);
      if (command === 'connectors') {
        await handleGitHubConnectorCommand(message, user);
        return true;
      }
      if (command === 'chat') {
        await sendText(chatId, chatListText(user));
        return true;
      }
      if (command === 'add_chat') {
        const title = parsed.args || nextChatTitle(user);
        const chat = createChat(user, title);
        let chatThreadId = null;
        try {
          chatThreadId = await ensureTelegramTopic(message.from.id, 'chat', chat.title, chat.id);
        } catch {
          // The internal chat remains usable in General if Telegram cannot create a topic.
        }
        store.save();
        const confirmation = chatThreadId
          ? 'Создан и выбран чат «' + chat.title + '». Его история будет храниться в этой теме.'
          : 'Создан и выбран чат «' + chat.title + '». Telegram пока недоступен для создания темы, поэтому используется общий чат.';
        if (chatThreadId) {
          await withMessageThread(chatThreadId, () => sendText(chatId, confirmation));
        } else {
          await sendText(chatId, confirmation);
        }
        return true;
      }
      if (command === 'chat_equip') {
        const found = user.chats.find((chat) => String(chat.title || '').toLocaleLowerCase('ru') === parsed.args.toLocaleLowerCase('ru'));
        if (!parsed.args || !found) {
          await sendText(chatId, t(
            'Помилка: чат із такою назвою не знайдено.',
            'Error: no chat with that name was found.'
          ));
          await sendText(chatId, chatListText(user));
          return true;
        }
        user.activeChatId = found.id;
        store.save();
        await sendText(chatId, t('Активний чат: «', 'Active chat: “') + found.title + '».');
        return true;
      }
      if (command === 'provider') {
        await handleProviderCommand(message, user, parsed.args);
        return true;
      }
      if (command === 'model') {
        const topicChat = findChatByTelegramThread(user, message.message_thread_id);
        await handleModelCommand(message, user, parsed.args, topicChat ? String(topicChat.id) : '');
        return true;
      }
      if (command === 'test') {
        await handleTestCommand(message, user);
        return true;
      }
      if (command === 'settings') {
        await sendSettings(chatId, user, message.from.id);
        return true;
      }
      if (parsed) {
        await sendText(chatId, t('Невідома команда. Використайте /info, щоб переглянути список команд.', 'Unknown command. Use /info to view the command list.'));
        return true;
      }
      await handleUserMessage(message, user, text, imageAttachment);
      return true;
    } catch (error) {
      if (error && error.telegramDeliveryFailure) throw error;
      await sendText(chatId, 'Не удалось выполнить команду. Повторите попытку позже.');
      return true;
    }
  }

  async function handleMessage(message) {
    if (!isPrivateUserMessage(message)) return false;
    const imageAttachment = getTelegramImageAttachment(message);
    const rawText = typeof message.text === 'string' && message.text.trim()
      ? message.text
      : (typeof message.caption === 'string' ? message.caption : '');
    const text = rawText.trim() ||
      (imageAttachment ? 'Проанализируй прикреплённое изображение.' : '');
    if (!text && !imageAttachment) return false;
    const parsed = parseCommand(text);
    try {
      const settingsCommands = new Set([
        'cancel', 'info', 'version', 'key', 'chat', 'add_chat', 'chat_equip', 'provider',
        'test', 'settings', 'connectors', 'pro', 'mypro', 'promocode', 'paysupport',
        'refund', 'promo_create', 'promo_disable', 'promo_list'
      ]);
      if (parsed && settingsCommands.has(parsed.name) && store.enabled) {
        let settingsThreadId = null;
        try {
          const user = store.getUser(message.from.id);
          const settingsTitle = uiText(user, 'Налаштування', 'Settings');
          settingsThreadId = await ensureTelegramTopic(message.from.id, 'settings', settingsTitle);
        } catch {
          // Keep commands usable in General if topic creation is unavailable.
        }
        if (settingsThreadId) {
          const routedMessage = { ...message, message_thread_id: settingsThreadId };
          return await withMessageThread(settingsThreadId, () => processMessage(routedMessage, parsed, text, imageAttachment));
        }
      }
      return await processMessage(message, parsed, text, imageAttachment);
    } catch (error) {
      if (error && error.telegramDeliveryFailure) throw error;
      await sendText(message.chat.id, 'Не удалось обработать сообщение. Повторите попытку позже.');
      return true;
    }
  }


  async function flushPendingOutbox(updateId, options = {}) {
    // runQueuedUpdate already flushes the claimed job before replaying an existing outbox.
    if (!options.storageAlreadyFlushed && typeof store.flush === 'function') await store.flush();
    const state = store.getOutboxState(updateId);
    for (const entry of state.pending) {
      if (entry.kind === 'inline_edit_message') {
        await telegramRequest('editMessageText', {
          inline_message_id: entry.inlineMessageId,
          text: entry.text,
          parse_mode: 'HTML',
          ...(entry.replyMarkup != null ? { reply_markup: entry.replyMarkup } : {})
        });
      } else if (entry.kind === 'document') {
        await rawSendTelegramDocument(entry.chatId, {
          fileName: entry.fileName,
          mimeType: entry.mimeType,
          caption: entry.caption,
          contentBase64: entry.contentBase64
        }, entry.options || {});
      } else if (entry.kind === 'rich_message') {
        await rawSendTelegramRichMessage(entry.chatId, entry.richMessage, entry.options || {});
      } else if (entry.kind === 'edit_message' || entry.kind === 'edit_rich_message') {
        const rich = entry.kind === 'edit_rich_message';
        try {
          if (rich) {
            await editTelegramRichMessage(entry.chatId, entry.messageId, entry.richMessage, entry.replyMarkup);
          } else {
            await editTelegramMessage(entry.chatId, entry.messageId, entry.text, entry.replyMarkup);
          }
        } catch (error) {
          const description = String(error && (error.telegramDescription || error.message) || error || '');
          const notModified = /message is not modified/i.test(description);
          const editUnavailable = isTelegramHtmlParseError(error) ||
            /message to edit not found|message can't be edited|message cannot be edited|message_id_invalid/i.test(description);
          if (!notModified && !editUnavailable) throw error;

          if (editUnavailable) {
            store.discardOutbox(updateId, entry.index);
            const fallback = store.appendOutbox(updateId, {
              chatId: entry.chatId,
              kind: rich ? 'rich_message' : 'message',
              text: entry.text,
              ...(rich ? { richMessage: entry.richMessage } : {}),
              options: entry.options || {}
            });
            if (typeof store.flush === 'function') await store.flush();
            if (rich) {
              await rawSendTelegramRichMessage(entry.chatId, entry.richMessage, entry.options || {});
            } else {
              await rawSendTelegramMessage(entry.chatId, entry.text, entry.options || {});
            }
            store.markOutboxDelivered(updateId, fallback.index);
            if (typeof store.flush === 'function') await store.flush();
            continue;
          }
        }
      } else {
        await rawSendTelegramMessage(entry.chatId, entry.text, entry.options || {});
      }
      store.markOutboxDelivered(updateId, entry.index);
      if (typeof store.flush === 'function') await store.flush();
    }
  }

  let workerStopped = true;
  let workerTimer = null;
  let workerHandler = null;
  let workerActive = 0;
  let workerConcurrency = DEFAULT_WORKER_CONCURRENCY;
  let workerMaxAttempts = DEFAULT_MAX_UPDATE_ATTEMPTS;
  const activeUserKeys = new Set();

  function scheduleWorker(delayMs = 0) {
    if (workerStopped || workerTimer) return;
    workerTimer = setTimeout(() => {
      workerTimer = null;
      pumpWorker();
    }, Math.max(0, delayMs));
    if (workerTimer && typeof workerTimer.unref === 'function') workerTimer.unref();
  }

  function safeTelegramUpdateErrorKind(error) {
    const code = Number(error && error.telegramErrorCode);
    if (!Number.isSafeInteger(code) || code < 400 || code > 599) return 'processing_error';

    const description = String(error && (error.telegramDescription || error.message) || '');
    if (/message thread not found|topic_id_invalid|topic not found/i.test(description)) {
      return 'private_topic_unavailable';
    }
    if (/bot_topic_wrong_home/i.test(description)) return 'private_topic_creation_rejected';
    if (/parse entities|cannot parse entities|can't parse entities|unsupported (?:start|end) tag/i.test(description)) {
      return 'telegram_message_format_rejected';
    }
    if (/message is too long/i.test(description)) return 'telegram_message_too_long';
    if (/chat not found/i.test(description)) return 'telegram_chat_not_found';
    return code === 400 ? 'telegram_bad_request' : 'telegram_api_error';
  }

  async function runQueuedUpdate(job) {
    try {
      if (typeof store.flush === 'function') await store.flush();
      const outbox = store.getOutboxState(job.updateId);
      if (outbox.exists) {
        await flushPendingOutbox(job.updateId, { storageAlreadyFlushed: true });
      } else {
        const sourceMessage = job.update && (job.update.message ||
          (job.update.callback_query && job.update.callback_query.message));
        const messageThreadId = Number(sourceMessage && sourceMessage.message_thread_id);
        const context = {
          updateId: job.updateId,
          ...(Number.isSafeInteger(messageThreadId) && messageThreadId > 0
            ? { messageThreadId } : {})
        };
        await updateContext.run(context, () => workerHandler(job.update));
        await flushPendingOutbox(job.updateId);
      }
      store.completeUpdate(job.updateId);
      if (typeof store.flush === 'function') await store.flush();
    } catch (error) {
      const errorCode = Number(error && (error.telegramErrorCode || error.status)) || null;
      const errorKind = safeTelegramUpdateErrorKind(error);
      console.warn('Telegram update processing failed.', {
        updateId: job.updateId,
        attempts: job.attempts,
        errorName: error && error.name ? error.name : 'Error',
        errorCode,
        errorKind
      });
      try {
        const result = store.retryUpdate(job.updateId, error, { maxAttempts: workerMaxAttempts });
        if (typeof store.flush === 'function') await store.flush();
        if (result.deadLettered) {
          console.error('Telegram update moved to dead-letter storage.', {
            updateId: job.updateId,
            attempts: job.attempts,
            errorCode,
            errorKind
          });
        }
      } catch (storageError) {
        console.error('Could not persist Telegram update retry state.', {
          updateId: job.updateId,
          errorName: storageError && storageError.name ? storageError.name : 'Error'
        });
      }
    } finally {
      activeUserKeys.delete(job.userKey);
      workerActive = Math.max(0, workerActive - 1);
      scheduleWorker(0);
    }
  }

  function pumpWorker() {
    if (workerStopped || typeof workerHandler !== 'function') return;
    while (workerActive < workerConcurrency) {
      let job;
      try {
        job = store.claimNextUpdate([...activeUserKeys]);
      } catch (error) {
        console.error('Telegram update queue is unavailable.', {
          errorName: error && error.name ? error.name : 'Error'
        });
        scheduleWorker(5_000);
        return;
      }
      if (!job) break;
      workerActive += 1;
      activeUserKeys.add(job.userKey);
      void runQueuedUpdate(job);
    }
    if (!workerStopped && workerActive < workerConcurrency) {
      let stats;
      try { stats = store.getQueueStats(); } catch { stats = null; }
      if (stats && stats.pending > 0) scheduleWorker(1_000);
    }
  }

  function enqueueUpdate(update) {
    const result = store.enqueueUpdate(update);
    scheduleWorker(0);
    return result;
  }

  function startUpdateWorker(handler, workerOptions = {}) {
    if (typeof handler !== 'function') throw new TypeError('A Telegram update handler is required.');
    if (!workerStopped) return false;
    if (!store.enabled) {
      console.error('Telegram update worker is disabled because encrypted storage is not configured.');
      return false;
    }
    try {
      store.recoverProcessingUpdates();
    } catch (error) {
      console.error('Telegram update worker could not recover its queue.', {
        errorName: error && error.name ? error.name : 'Error'
      });
      return false;
    }
    workerHandler = handler;
    workerConcurrency = Math.max(1, Math.min(8, Math.round(Number(workerOptions.concurrency) || DEFAULT_WORKER_CONCURRENCY)));
    workerMaxAttempts = Math.max(1, Math.min(20, Math.round(Number(workerOptions.maxAttempts) || DEFAULT_MAX_UPDATE_ATTEMPTS)));
    workerStopped = false;
    scheduleWorker(0);
    return true;
  }

  async function stopUpdateWorker(stopOptions = {}) {
    workerStopped = true;
    if (workerTimer) {
      clearTimeout(workerTimer);
      workerTimer = null;
    }
    const timeoutMs = Math.max(0, Number(stopOptions.timeoutMs) || 20_000);
    const deadline = Date.now() + timeoutMs;
    while (workerActive > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return workerActive === 0;
  }

  function getWorkerStats() {
    return {
      ...store.getQueueStats(),
      running: !workerStopped,
      activeWorkers: workerActive,
      concurrency: workerConcurrency
    };
  }

  async function sendMessage(chatId, text, sendOptions = {}) {
    return sendTelegramMessage(chatId, text, sendOptions);
  }

  async function sendRichMessage(chatId, richMessage, sendOptions = {}) {
    return sendTelegramRichMessage(chatId, richMessage, sendOptions);
  }
