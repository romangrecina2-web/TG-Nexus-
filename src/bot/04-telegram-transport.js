function createBotChat(options = {}) {
  const botToken = String(options.botToken || '');
  const apiBaseUrl = normalizeApiBase(options.apiBaseUrl || process.env.AI_API_BASE_URL || DEFAULT_API_BASE_URL);
  const defaultModel = String(options.defaultModel || process.env.AI_DEFAULT_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const configuredSystemPrompt = String(options.systemPrompt || process.env.AI_SYSTEM_PROMPT ||
    'Ты полезный и дружелюбный ИИ-ассистент. Отвечай ясно и по делу, на языке пользователя.');
  const formattingInstruction = 'Отвечай без таблиц и заголовков #. Используй короткие абзацы, простые списки и жирный шрифт только для важного.';
  const systemPrompt = configuredSystemPrompt.includes(formattingInstruction)
    ? configuredSystemPrompt
    : configuredSystemPrompt + '\n\n' + formattingInstruction;
  const fetchImpl = options.fetchImpl || global.fetch;
  const rawSendTelegramMessage = options.sendTelegramMessage || defaultSendTelegramMessage;
  const rawSendTelegramDocument = options.sendTelegramDocument || defaultSendTelegramDocument;
  const rawSendTelegramRichMessage = options.sendTelegramRichMessage || defaultSendTelegramRichMessage;
  const deleteTelegramMessage = options.deleteTelegramMessage || defaultDeleteTelegramMessage;
  const store = options.store || createEncryptedStore({
    encryptionKey: options.encryptionKey || process.env.BOT_DATA_ENCRYPTION_KEY,
    dataDir: options.dataDir || process.env.DATA_DIR,
    defaultModel,
    apiBaseUrl
  });
  const updateContext = new AsyncLocalStorage();
  let telegramTopicsEnabled = options.telegramTopicsEnabled === true;

  function setTelegramTopicsEnabled(enabled) {
    telegramTopicsEnabled = enabled === true;
    return telegramTopicsEnabled;
  }

  function optionsForCurrentTopic(sendOptions = {}) {
    const result = { ...sendOptions };
    const context = updateContext.getStore();
    const threadId = Number(context && context.messageThreadId);
    if (Number.isSafeInteger(threadId) && threadId > 0 && result.message_thread_id == null) {
      result.message_thread_id = threadId;
    }
    return result;
  }

  async function withMessageThread(messageThreadId, callback) {
    const threadId = Number(messageThreadId);
    if (!Number.isSafeInteger(threadId) || threadId <= 0 || typeof callback !== 'function') {
      throw new TypeError('A valid Telegram message thread ID and callback are required.');
    }
    const current = updateContext.getStore() || {};
    return updateContext.run({ ...current, messageThreadId: threadId }, callback);
  }

  async function sendTelegramMessage(chatId, text, sendOptions = {}) {
    const context = updateContext.getStore();
    const transient = sendOptions && sendOptions._transient === true;
    const telegramOptions = { ...(sendOptions || {}) };
    delete telegramOptions._transient;
    const effectiveOptions = optionsForCurrentTopic(telegramOptions);
    if (transient || !context || !Number.isSafeInteger(context.updateId)) {
      return rawSendTelegramMessage(chatId, text, effectiveOptions);
    }
    const queued = store.appendOutbox(context.updateId, { chatId, text, options: effectiveOptions });
    if (typeof store.flush === 'function') await store.flush();
    let sent;
    try {
      sent = await rawSendTelegramMessage(chatId, text, effectiveOptions);
    } catch (error) {
      // Telegram may reject malformed HTML. The formatter immediately retries as plain text;
      // discard the rejected variant so the worker does not retry invalid markup forever.
      if (isTelegramHtmlParseError(error)) {
        store.discardOutbox(context.updateId, queued.index);
        if (typeof store.flush === 'function') await store.flush();
      }
      error.telegramDeliveryFailure = true;
      throw error;
    }
    store.markOutboxDelivered(context.updateId, queued.index);
    if (typeof store.flush === 'function') await store.flush();
    return sent;
  }

  async function sendTelegramRichMessage(chatId, richMessage, sendOptions = {}) {
    const context = updateContext.getStore();
    const effectiveOptions = optionsForCurrentTopic(sendOptions);
    if (!context || !Number.isSafeInteger(context.updateId)) {
      return rawSendTelegramRichMessage(chatId, richMessage, effectiveOptions);
    }
    const queued = store.appendOutbox(context.updateId, {
      chatId,
      kind: 'rich_message',
      richMessage,
      options: effectiveOptions
    });
    if (typeof store.flush === 'function') await store.flush();
    let sent;
    try {
      sent = await rawSendTelegramRichMessage(chatId, richMessage, effectiveOptions);
    } catch (error) {
      error.telegramDeliveryFailure = true;
      throw error;
    }
    store.markOutboxDelivered(context.updateId, queued.index);
    if (typeof store.flush === 'function') await store.flush();
    return sent;
  }
  const rateBuckets = new Map();
  const GLOBAL_AI_LIMIT_PER_MINUTE = Math.max(10, Number(options.globalAiLimitPerMinute) || 90);
  let lastRateSweep = Date.now();
  let globalRateStartedAt = lastRateSweep;
  let globalRateCount = 0;

  async function telegramRequest(method, payload, requestOptions = {}) {
    if (typeof options.telegramApiCall === 'function') {
      return options.telegramApiCall(method, payload, requestOptions);
    }
    if (!botToken) throw new Error('Telegram bot token is not configured.');
    const timeoutMs = Math.max(1_000, Math.min(15_000, Number(requestOptions.timeoutMs) || 15_000));
    const response = await fetchImpl('https://api.telegram.org/bot' + botToken + '/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      const error = new Error(result.description || 'Telegram request failed.');
      error.telegramDescription = result.description || '';
      error.telegramErrorCode = result.error_code || response.status;
      error.retryAfterSeconds = Number(result.parameters && result.parameters.retry_after) || 0;
      throw error;
    }
    return result.result;
  }

  const MAX_TELEGRAM_IMAGE_BYTES = 5 * 1024 * 1024;
  const SUPPORTED_TELEGRAM_IMAGE_TYPES = new Set([
    'image/jpeg', 'image/png', 'image/webp', 'image/gif'
  ]);

  async function downloadTelegramImage(fileId, fallbackMimeType = '') {
    const normalizedFileId = String(fileId || '').trim();
    if (!normalizedFileId) throw new Error('Telegram image is missing a file ID.');

    const file = await telegramRequest('getFile', { file_id: normalizedFileId }, { timeoutMs: 15_000 });
    const filePath = String(file && file.file_path || '');
    const pathSegments = filePath.split('/');
    if (!filePath || pathSegments.some((segment) =>
      !segment || segment === '.' || segment === '..' || !/^[A-Za-z0-9._-]+$/.test(segment))) {
      throw new Error('Telegram returned an invalid image file path.');
    }

    const declaredSize = Number(file && file.file_size) || 0;
    if (declaredSize > MAX_TELEGRAM_IMAGE_BYTES) {
      throw new Error('Изображение слишком большое. Максимальный размер — 5 МБ.');
    }

    const encodedPath = pathSegments.map(encodeURIComponent).join('/');
    const fileUrl = 'https://api.telegram.org/file/bot' + botToken + '/' + encodedPath;
    const response = await fetchImpl(fileUrl, {
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) {
      throw new Error('Не удалось скачать изображение из Telegram (HTTP ' + response.status + ').');
    }

    const responseMimeType = String(
      response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-type') || ''
        : ''
    ).split(';')[0].trim().toLowerCase();
    const extension = filePath.toLowerCase().split('.').pop();
    const extensionMimeType = ({
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif'
    })[extension] || '';
    const fallback = String(fallbackMimeType || '').split(';')[0].trim().toLowerCase();
    const mimeType = SUPPORTED_TELEGRAM_IMAGE_TYPES.has(responseMimeType)
      ? responseMimeType
      : (!responseMimeType || responseMimeType === 'application/octet-stream')
        ? (SUPPORTED_TELEGRAM_IMAGE_TYPES.has(fallback) ? fallback : extensionMimeType)
        : '';
    if (!SUPPORTED_TELEGRAM_IMAGE_TYPES.has(mimeType)) {
      throw new Error('Telegram вернул неподдерживаемый формат изображения.');
    }
    if (typeof response.arrayBuffer !== 'function') {
      throw new Error('Telegram image response did not contain readable file data.');
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) throw new Error('Telegram returned an empty image file.');
    if (bytes.length > MAX_TELEGRAM_IMAGE_BYTES) {
      throw new Error('Изображение слишком большое. Максимальный размер — 5 МБ.');
    }

    return 'data:' + mimeType + ';base64,' + bytes.toString('base64');
  }

  async function defaultSendTelegramMessage(chatId, text, sendOptions = {}) {
    return telegramRequest('sendMessage', { chat_id: chatId, text, ...sendOptions });
  }

  async function defaultSendTelegramRichMessage(chatId, richMessage, sendOptions = {}) {
    return telegramRequest('sendRichMessage', {
      chat_id: chatId,
      rich_message: richMessage,
      ...sendOptions
    });
  }

  async function defaultSendTelegramDocument(chatId, document, sendOptions = {}) {
    if (!botToken) throw new Error('Telegram bot token is not configured.');
    const bytes = Buffer.from(String(document.contentBase64 || ''), 'base64');
    const form = new FormData();
    form.set('chat_id', String(chatId));
    const threadId = Number(sendOptions.message_thread_id);
    if (Number.isSafeInteger(threadId) && threadId > 0) form.set('message_thread_id', String(threadId));
    if (document.caption) form.set('caption', String(document.caption).slice(0, 900));
    form.set('document', new Blob([bytes], { type: document.mimeType || 'text/plain; charset=utf-8' }), document.fileName || 'code.txt');
    const response = await fetchImpl('https://api.telegram.org/bot' + botToken + '/sendDocument', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) {
      const error = new Error(result.description || 'Telegram document upload failed.');
      error.telegramDescription = result.description || '';
      error.telegramErrorCode = result.error_code || response.status;
      error.retryAfterSeconds = Number(result.parameters && result.parameters.retry_after) || 0;
      throw error;
    }
    return result.result;
  }

  async function defaultDeleteTelegramMessage(chatId, messageId) {
    return telegramRequest('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  const answerCallbackQuery = options.answerCallbackQuery || ((callbackQueryId, text = '') =>
    telegramRequest('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {}),
      show_alert: false
    }));
  const editTelegramMessage = options.editTelegramMessage || ((chatId, messageId, text, replyMarkup) =>
    telegramRequest('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      reply_markup: replyMarkup
    }));
  const editTelegramRichMessage = options.editTelegramRichMessage || ((chatId, messageId, richMessage, replyMarkup) =>
    telegramRequest('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      rich_message: richMessage,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    }));

  async function editInlineTelegramMessage(inlineMessageId, text, replyMarkup) {
    const normalizedId = String(inlineMessageId || '').trim();
    if (!normalizedId || normalizedId.length > 512) throw new TypeError('A valid Telegram inline message ID is required.');
    const normalizedText = markdownToTelegramHtml(String(text == null ? '' : text));
    const context = updateContext.getStore();
    if (context && Number.isSafeInteger(context.updateId)) {
      store.appendOutbox(context.updateId, {
        kind: 'inline_edit_message',
        inlineMessageId: normalizedId,
        text: normalizedText,
        ...(replyMarkup != null ? { replyMarkup } : {})
      });
      if (typeof store.flush === 'function') await store.flush();
      return true;
    }
    await telegramRequest('editMessageText', {
      inline_message_id: normalizedId,
      text: normalizedText,
      parse_mode: 'HTML',
      ...(replyMarkup != null ? { reply_markup: replyMarkup } : {})
    });
    return true;
  }

  function isTelegramMessageNotModified(error) {
    return /message is not modified/i.test(String(error && error.message || error || ''));
  }

  function isTelegramEditUnavailable(error) {
    const description = String(error && (error.telegramDescription || error.message) || error || '');
    return isTelegramHtmlParseError(error) ||
      /message to edit not found|message can't be edited|message cannot be edited|message_id_invalid/i.test(description);
  }

  async function persistTelegramEdit(chatId, messageId, content, replyMarkup, rich = false) {
    const context = updateContext.getStore();
    const edit = () => rich
      ? editTelegramRichMessage(chatId, messageId, content, replyMarkup)
      : editTelegramMessage(chatId, messageId, content, replyMarkup);
    if (!context || !Number.isSafeInteger(context.updateId)) {
      await edit();
      return true;
    }

    const queued = store.appendOutbox(context.updateId, {
      chatId,
      kind: rich ? 'edit_rich_message' : 'edit_message',
      messageId,
      text: rich ? '' : String(content == null ? '' : content),
      ...(rich ? { richMessage: content } : {}),
      ...(replyMarkup ? { replyMarkup } : {})
    });
    if (typeof store.flush === 'function') await store.flush();
    try {
      await edit();
    } catch (error) {
      if (isTelegramMessageNotModified(error)) {
        // Telegram already applied this exact edit before the previous attempt was interrupted.
      } else if (isTelegramEditUnavailable(error)) {
        store.discardOutbox(context.updateId, queued.index);
        if (typeof store.flush === 'function') await store.flush();
        return false;
      } else {
        error.telegramDeliveryFailure = true;
        throw error;
      }
    }
    store.markOutboxDelivered(context.updateId, queued.index);
    if (typeof store.flush === 'function') await store.flush();
    return true;
  }

  async function clearGenerationIndicatorForCurrentUpdate() {
    const context = updateContext.getStore();
    if (!context || !Number.isSafeInteger(context.updateId) ||
        typeof store.clearGenerationIndicator !== 'function') return;
    store.clearGenerationIndicator(context.updateId);
    if (typeof store.flush === 'function') await store.flush();
  }

  async function sendTelegramDocument(chatId, document) {
    const packet = {
      fileName: String(document.fileName || 'code.txt').slice(0, 120),
      mimeType: String(document.mimeType || 'text/plain; charset=utf-8').slice(0, 100),
      caption: String(document.caption || '').slice(0, 900),
      contentBase64: Buffer.from(document.content || '').toString('base64')
    };
    const context = updateContext.getStore();
    const effectiveOptions = optionsForCurrentTopic();
    if (!context || !Number.isSafeInteger(context.updateId)) return rawSendTelegramDocument(chatId, packet, effectiveOptions);
    const queued = store.appendOutbox(context.updateId, { chatId, kind: 'document', options: effectiveOptions, ...packet });
    if (typeof store.flush === 'function') await store.flush();
    let sent;
    try {
      sent = await rawSendTelegramDocument(chatId, packet, effectiveOptions);
    } catch (error) {
      error.telegramDeliveryFailure = true;
      throw error;
    }
    store.markOutboxDelivered(context.updateId, queued.index);
    if (typeof store.flush === 'function') await store.flush();
    return sent;
  }

  async function sendText(chatId, text) {
    const chunks = splitTelegramText(text);
    for (const chunk of chunks) await sendTelegramMessage(chatId, chunk);
  }

  function escapeAssistantRichButtonTags(value) {
    return String(value == null ? '' : value).replace(/<\/?tg-button(?:-row)?\b[^>]*>/gi, (tag) =>
      tag.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  }

  function buildAssistantRichMessage(text, requestId, buttonText) {
    const safeText = escapeAssistantRichButtonTags(text).trim() || ' ';
    const id = String(requestId || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { markdown: safeText };

    const label = buttonText === '🔄 Повторить запрос'
      ? '🔄 Повторить запрос'
      : '🔄 Перегенерировать ответ';
    return {
      markdown: safeText + '\n\n' +
        '<tg-button-row align="center"><tg-button type="callback_data" style="success" data="regen:' +
        id + '">' + label + '</tg-button></tg-button-row>'
    };
  }

  function splitAssistantRichMarkdown(value, maxLength = 30_000) {
    let remaining = String(value == null ? '' : value).trim();
    if (!remaining) return [' '];
    const chunks = [];
    while (remaining.length > maxLength) {
      let cut = remaining.lastIndexOf('\n\n', maxLength);
      if (cut < Math.floor(maxLength * 0.6)) cut = remaining.lastIndexOf('\n', maxLength);
      if (cut < Math.floor(maxLength * 0.6)) cut = remaining.lastIndexOf(' ', maxLength);
      if (cut < 1) cut = maxLength;
      chunks.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining) chunks.push(remaining);
    return chunks.length ? chunks : [' '];
  }

  async function sendAssistantText(chatId, text, requestId, buttonText) {
    const chunks = splitAssistantRichMarkdown(text);
    let lastSent = null;
    for (let index = 0; index < chunks.length; index += 1) {
      const isLast = index === chunks.length - 1;
      lastSent = await sendTelegramRichMessage(
        chatId,
        buildAssistantRichMessage(chunks[index], isLast ? requestId : null, buttonText)
      );
    }
    return lastSent;
  }

  async function startGenerationIndicator(chatId, language = 'ru') {
    const english = String(language || '').toLowerCase() === 'en';
    const generatingLabel = english ? 'Generating response...' : 'Генерируем ответ...';
    const continuationLabel = english ? '\n\n…Still generating…' : '\n\n…Продолжаю генерацию…';
    const initialStatusText = generatingLabel + ' (' + formatElapsedDuration(0, language) + ')';
    const startedAt = process.hrtime.bigint();
    const context = updateContext.getStore();
    const previous = context && Number.isSafeInteger(context.updateId) &&
      typeof store.getGenerationIndicator === 'function'
      ? store.getGenerationIndicator(context.updateId)
      : null;
    let messageId = null;

    if (previous && String(previous.chatId) === String(chatId)) {
      try {
        await editTelegramMessage(chatId, previous.messageId, initialStatusText);
        messageId = previous.messageId;
      } catch (error) {
        if (isTelegramMessageNotModified(error)) messageId = previous.messageId;
      }
    }

    if (!messageId) {
      const sent = await sendTelegramMessage(chatId, initialStatusText, { _transient: true });
      messageId = sent && Number.isSafeInteger(Number(sent.message_id))
        ? Number(sent.message_id)
        : null;
    }

    if (messageId && context && Number.isSafeInteger(context.updateId) &&
        typeof store.setGenerationIndicator === 'function') {
      try {
        store.setGenerationIndicator(context.updateId, { chatId, messageId });
        if (typeof store.flush === 'function') await store.flush();
      } catch {
        try { await deleteTelegramMessage(chatId, messageId); } catch {}
        messageId = null;
      }
    }

    let stopped = false;
    let nextStatusEditAt = 0;
    let consecutiveStatusEditFailures = 0;
    let streamedText = '';
    let desiredStatusText = initialStatusText;
    let lastSentStatusText = desiredStatusText;
    let statusEditInFlight = false;
    let statusEditPromise = null;
    let statusFlushTimer = null;
    const previewLimit = 3_800;

    const elapsedSeconds = () => Math.max(0, Number((process.hrtime.bigint() - startedAt) / 1_000_000_000n));
    const editStatus = async (text, replyMarkup) => {
      if (!messageId) return false;
      const requestStartedAt = Date.now();
      try {
        await editTelegramMessage(chatId, messageId, text, replyMarkup);
        const durationMs = Math.max(0, Date.now() - requestStartedAt);
        consecutiveStatusEditFailures = 0;
        if (nextStatusEditAt <= Date.now()) nextStatusEditAt = 0;
        if (durationMs >= 1_500) {
          console.warn('Telegram generation timer edit was slow.', {
            durationMs,
            elapsedSeconds: elapsedSeconds()
          });
        }
        return true;
      } catch (error) {
        if (isTelegramMessageNotModified(error)) {
          consecutiveStatusEditFailures = 0;
          nextStatusEditAt = 0;
          return true;
        }
        const errorCode = Number(error && (error.telegramErrorCode || error.status)) || null;
        const retryAfterMs = Math.max(0, Number(error && error.retryAfterSeconds) || 0) * 1_000;
        consecutiveStatusEditFailures += 1;
        const exponentialBackoffMs = Math.min(
          10_000,
          1_000 * (2 ** Math.min(consecutiveStatusEditFailures - 1, 3))
        );
        const backoffMs = Math.max(retryAfterMs, exponentialBackoffMs);
        nextStatusEditAt = Math.max(nextStatusEditAt, Date.now() + backoffMs);
        console.warn('Telegram generation timer edit failed.', {
          errorCode,
          retryAfterMs,
          backoffMs,
          elapsedSeconds: elapsedSeconds()
        });
        return false;
      }
    };
    const buildLiveText = () => {
      const elapsedLabel = formatElapsedDuration(elapsedSeconds(), language);
      if (!streamedText) return generatingLabel + ' (' + elapsedLabel + ')';
      const preview = streamedText.slice(0, previewLimit);
      const continuation = streamedText.length > previewLimit
        ? continuationLabel
        : '';
      return preview + continuation + '\n\n⏳ ' + elapsedLabel;
    };

    const flushStatusEditQueue = async () => {
      if (stopped || !messageId || statusEditInFlight ||
          !desiredStatusText || desiredStatusText === lastSentStatusText) return;
      if (Date.now() < nextStatusEditAt) return;

      const textToSend = desiredStatusText;
      statusEditInFlight = true;
      try {
        if (await editStatus(textToSend)) lastSentStatusText = textToSend;
      } finally {
        statusEditInFlight = false;
      }
    };

    const scheduleStatusEdit = () => {
      if (stopped || !messageId || statusEditPromise || statusFlushTimer ||
          !desiredStatusText || desiredStatusText === lastSentStatusText) return;

      const delayMs = Math.max(0, nextStatusEditAt - Date.now());
      statusFlushTimer = setTimeout(() => {
        statusFlushTimer = null;
        if (stopped) return;

        statusEditPromise = flushStatusEditQueue().finally(() => {
          statusEditPromise = null;
          if (!stopped && desiredStatusText !== lastSentStatusText) {
            scheduleStatusEdit();
          }
        });
      }, delayMs);
      if (typeof statusFlushTimer.unref === 'function') statusFlushTimer.unref();
    };

    const timer = setInterval(() => {
      if (stopped || !messageId) return;
      desiredStatusText = buildLiveText();
      scheduleStatusEdit();
    }, 5_000);
    if (typeof timer.unref === 'function') timer.unref();

    return {
      elapsedSeconds,
      update(delta, reset = false) {
        if (reset) {
          streamedText = '';
          return;
        }
        const text = String(delta == null ? '' : delta);
        if (text) streamedText = (streamedText + text).slice(0, MAX_MESSAGE_LENGTH);
      },
      async finish(finalText) {
        stopped = true;
        clearInterval(timer);
        if (statusFlushTimer) {
          clearTimeout(statusFlushTimer);
          statusFlushTimer = null;
        }
        if (statusEditPromise) await statusEditPromise;
        const seconds = elapsedSeconds();
        if (!messageId) {
          if (finalText) await sendText(chatId, finalText);
          await clearGenerationIndicatorForCurrentUpdate();
          return seconds;
        }
        if (finalText) {
          const edited = await persistTelegramEdit(chatId, messageId, finalText, null, false);
          if (!edited) await sendText(chatId, finalText);
        } else {
          try {
            await deleteTelegramMessage(chatId, messageId);
          } catch {
            await editStatus((english ? 'Answer ready in ' : 'Ответ готов за ') + formatElapsedDuration(seconds, language) + '.');
          }
        }
        await clearGenerationIndicatorForCurrentUpdate();
        return seconds;
      },
      async finishRich(richMessage) {
        stopped = true;
        clearInterval(timer);
        if (statusFlushTimer) {
          clearTimeout(statusFlushTimer);
          statusFlushTimer = null;
        }
        if (statusEditPromise) await statusEditPromise;
        const seconds = elapsedSeconds();
        if (!messageId) {
          await sendTelegramRichMessage(chatId, richMessage);
          await clearGenerationIndicatorForCurrentUpdate();
          return seconds;
        }
        const edited = await persistTelegramEdit(chatId, messageId, richMessage, null, true);
        if (!edited) {
          try { await deleteTelegramMessage(chatId, messageId); } catch {}
          await sendTelegramRichMessage(chatId, richMessage);
        }
        await clearGenerationIndicatorForCurrentUpdate();
        return seconds;
      }
    };
  }