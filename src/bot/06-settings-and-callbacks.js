  const REQUIRED_TERMS_VERSION = '2026-12-02-v1';
const TERMS_SUPPORT_URL = 'https://t.me/TG_Nexus_official';
const pendingAdminInput = new Map();

  function currentProvider(user) {
    return findProviderByUrl(user.apiBaseUrl || apiBaseUrl);
  }

  function defaultModelForUser(user) {
    const provider = currentProvider(user);
    if (provider && provider.defaultModel) return provider.defaultModel;
    return normalizeApiBase(user.apiBaseUrl || apiBaseUrl) === normalizeApiBase(apiBaseUrl) ? defaultModel : '';
  }

  function currentUserModel(user) {
    return (activeChat(user) || {}).model || user.model || defaultModelForUser(user) || uiText(user, 'не вибрана', 'not selected');
  }

  const MAX_PROVIDER_API_KEYS = 15;

  function normalizedProviderCredentialId(value) {
    const id = String(value || 'custom').trim().toLowerCase();
    return id && id.length <= 64 && /^[a-z0-9][a-z0-9._-]*$/.test(id) ? id : 'custom';
  }

  function providerCredentialId(user) {
    const base = normalizeApiBase(user.apiBaseUrl || apiBaseUrl);
    const configuredId = normalizedProviderCredentialId(user.apiProviderId);
    const configuredProvider = findProviderById(configuredId);
    if (configuredProvider && normalizeApiBase(configuredProvider.url) === base) return configuredProvider.id;
    const providerByUrl = findProviderByUrl(base);
    if (providerByUrl) return providerByUrl.id;
    return customProviderCredentialId(base);
  }

  function trimProviderApiKeys(user) {
    const entries = Object.entries(user.providerApiKeys || {});
    if (entries.length <= MAX_PROVIDER_API_KEYS) return [];
    entries.sort((left, right) =>
      (Number(left[1].savedAt) || 0) - (Number(right[1].savedAt) || 0) ||
      left[0].localeCompare(right[0]));
    const removed = entries.slice(0, entries.length - MAX_PROVIDER_API_KEYS).map(([id]) => id);
    for (const id of removed) delete user.providerApiKeys[id];
    if (removed.includes(providerCredentialId(user))) user.apiKey = '';
    return removed;
  }

  function normalizeProviderApiKeys(user) {
    const source = user.providerApiKeys && typeof user.providerApiKeys === 'object' &&
      !Array.isArray(user.providerApiKeys) ? user.providerApiKeys : {};
    const activeId = providerCredentialId(user);
    const normalized = {};
    for (const [rawId, rawEntry] of Object.entries(source)) {
      const normalizedId = normalizedProviderCredentialId(rawId);
      // Legacy snapshots stored only one credential under "custom". It belongs
      // to the currently configured custom endpoint and is migrated on read.
      const id = normalizedId === 'custom' && activeId !== 'custom' ? activeId : normalizedId;
      const key = typeof rawEntry === 'string' ? rawEntry : rawEntry && rawEntry.key;
      if (typeof key !== 'string' || !key.trim() || key.length > 2_048 || /\s/.test(key)) continue;
      const savedAt = typeof rawEntry === 'object' && rawEntry
        ? Math.max(0, Number(rawEntry.savedAt) || Number(rawEntry.lastUsedAt) || Number(rawEntry.updatedAt) || 0) : 0;
      if (!normalized[id] || savedAt >= normalized[id].savedAt) {
        normalized[id] = { key, savedAt };
      }
    }

    if (typeof user.apiKey === 'string' && user.apiKey.trim() &&
        user.apiKey.length <= 2_048 && !/\s/.test(user.apiKey)) {
      const previous = normalized[activeId];
      if (!previous || previous.key !== user.apiKey) {
        normalized[activeId] = { key: user.apiKey, savedAt: Date.now() };
      }
    }
    user.apiProviderId = activeId;
    user.providerApiKeys = normalized;
    trimProviderApiKeys(user);
    if (!user.apiKey && user.providerApiKeys[activeId]) {
      user.apiKey = user.providerApiKeys[activeId].key;
    }
    return user.providerApiKeys;
  }

  function rememberProviderApiKey(user, providerId, apiKey, savedAt = Date.now()) {
    const id = normalizedProviderCredentialId(providerId);
    if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 2_048 || /\s/.test(apiKey)) {
      throw new Error('Invalid provider API key.');
    }
    const keys = normalizeProviderApiKeys(user);
    const previous = keys[id];
    keys[id] = previous && previous.key === apiKey
      ? { key: apiKey, savedAt: previous.savedAt }
      : { key: apiKey, savedAt: Math.max(0, Number(savedAt) || Date.now()) };
    trimProviderApiKeys(user);
    if (providerCredentialId(user) === id) user.apiKey = apiKey;
    return keys[id] || null;
  }

  function activateProviderApiKey(user, providerId) {
    const id = normalizedProviderCredentialId(providerId);
    const keys = normalizeProviderApiKeys(user);
    const entry = keys[id];
    user.apiKey = entry ? entry.key : '';
    trimProviderApiKeys(user);
    return user.apiKey;
  }

  function removeProviderApiKey(user, providerId) {
    const id = normalizedProviderCredentialId(providerId);
    const keys = normalizeProviderApiKeys(user);
    delete keys[id];
    user.providerApiKeys = keys;
    if (providerCredentialId(user) === id) user.apiKey = '';
  }

  function currentProviderName(user) {
    const provider = findProviderById(providerCredentialId(user)) || currentProvider(user);
    return provider ? provider.name : uiText(user, 'Власний endpoint', 'Custom endpoint');
  }

  function changeProvider(user, providerId) {
    const provider = findProviderById(providerId);
    if (!provider) return { ok: false, reason: 'unknown' };
    const nextBase = normalizeApiBase(provider.url);
    if (!nextBase) return { ok: false, reason: 'invalid' };
    const currentBase = normalizeApiBase(user.apiBaseUrl || apiBaseUrl);
    const currentId = providerCredentialId(user);
    if (currentId === provider.id && currentBase === nextBase &&
        user.apiProtocol === provider.protocol && user.apiAuthType === provider.authType &&
        user.modelsEndpoint === (provider.modelsEndpoint !== false)) {
      return { ok: true, changed: false, provider };
    }

    normalizeProviderApiKeys(user);
    const previous = {
      apiBaseUrl: user.apiBaseUrl,
      apiBaseUrlExplicit: user.apiBaseUrlExplicit,
      apiProviderId: user.apiProviderId,
      apiProtocol: user.apiProtocol,
      apiAuthType: user.apiAuthType,
      modelsEndpoint: user.modelsEndpoint,
      apiKey: user.apiKey,
      providerApiKeys: JSON.parse(JSON.stringify(user.providerApiKeys || {})),
      model: user.model,
      modelExplicit: user.modelExplicit,
      chatModels: user.chats.map((chat) => ({ chat, model: chat.model }))
    };
    if (user.apiKey) rememberProviderApiKey(user, currentId, user.apiKey);
    user.apiKey = '';
    user.apiBaseUrl = nextBase;
    user.apiBaseUrlExplicit = true;
    user.apiProviderId = provider.id;
    user.apiProtocol = provider.protocol || 'openai';
    user.apiAuthType = provider.authType || 'bearer';
    user.modelsEndpoint = provider.modelsEndpoint !== false;
    activateProviderApiKey(user, provider.id);
    if (currentBase !== nextBase) {
      user.model = provider.defaultModel || '';
      user.modelExplicit = true;
      for (const chat of user.chats) chat.model = user.model;
    }
    try {
      store.save();
    } catch (error) {
      Object.assign(user, {
        apiBaseUrl: previous.apiBaseUrl,
        apiBaseUrlExplicit: previous.apiBaseUrlExplicit,
        apiProviderId: previous.apiProviderId,
        apiProtocol: previous.apiProtocol,
        apiAuthType: previous.apiAuthType,
        modelsEndpoint: previous.modelsEndpoint,
        apiKey: previous.apiKey,
        providerApiKeys: previous.providerApiKeys,
        model: previous.model,
        modelExplicit: previous.modelExplicit
      });
      for (const item of previous.chatModels) item.chat.model = item.model;
      throw error;
    }
    return { ok: true, changed: true, provider, restoredKey: Boolean(user.apiKey) };
  }

  function currentTokenLimit(user) {
    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    return Math.max(1, Math.min(32_000, Math.round(Number(settings.maxTokens) || 1_200)));
  }

  function currentRequestTimeout(user) {
    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    return Math.max(10, Math.min(7200, Math.round(Number(settings.requestTimeoutSeconds) || 120)));
  }

  function updatePendingSystemPromptInput(user, pending) {
    const existed = Object.prototype.hasOwnProperty.call(user, 'pendingSystemPromptInput');
    const previous = user.pendingSystemPromptInput;
    if (pending) user.pendingSystemPromptInput = { createdAt: Date.now() };
    else delete user.pendingSystemPromptInput;
    try {
      store.save();
    } catch (error) {
      if (existed) user.pendingSystemPromptInput = previous;
      else delete user.pendingSystemPromptInput;
      throw error;
    }
  }

  function settingsApiEndpointLabel(user) {
    try {
      const endpoint = new URL(user.apiBaseUrl || apiBaseUrl);
      const value = endpoint.host + endpoint.pathname.replace(/\/+$/, '');
      return value.length > 76 ? value.slice(0, 73) + '…' : value;
    } catch {
      return uiText(user, 'не задано', 'not set');
    }
  }

  function settingsMessageText(user, view = 'main') {
    const t = (uk, en) => uiText(user, uk, en);
    const promptSettings = getEffectiveUserSettings(user.id, user.settings || {});
    const promptLimit = hasProAccess(user.id) ? MAX_SYSTEM_PROMPT_LENGTH : TG_NEXUS_FREE_PROMPT_LIMIT;
    if (view === 'system-prompt') {
      const prompt = String(promptSettings.systemPrompt || '').trim();
      if (!prompt || prompt === systemPrompt) return t(
        'Інструкція ШІ\n\nЗараз використовується стандартна інструкція, задана на сервері.\nВи можете задати власну або залишити стандартну.',
        'AI instructions\n\nThe default instructions configured on the server are currently in use.\nYou can set your own instructions or keep the default.'
      );
      return t('Інструкція ШІ\n\nВласна інструкція активна (', 'AI instructions\n\nCustom instructions are active (') +
        prompt.length + t(' символів).\n\n', ' characters).\n\n') +
        prompt.slice(0, 600) + (prompt.length > 600 ? '…' : '') +
        t('\n\nЩоб змінити інструкцію, натисніть кнопку нижче.', '\n\nPress the button below to change the instructions.');
    }
    if (view === 'system-prompt-input') {
      return t(
        'Надішліть одним повідомленням нову інструкцію для ШІ. Можна використовувати кілька рядків.\n\nМаксимум — ',
        'Send the new AI instructions in a single message. Multiple lines are supported.\n\nMaximum length: '
      ) + promptLimit + t(
        ' символів. Це значення застосовуватиметься до всіх нових запитів у Telegram.\n\nДля скасування надішліть /cancel. Щоб повернути стандартну інструкцію, скористайтеся кнопкою «Скинути» в попередньому меню.',
        ' characters. This setting applies to all new requests in the Telegram bot.\n\nSend /cancel to cancel. To restore the default instructions, use “Reset” in the previous menu.'
      );
    }
    if (view === 'tokens') return t('Оберіть ліміт відповіді. Поточне значення: ', 'Choose the response token limit. Current value: ') + currentTokenLimit(user) + t(' токенів.', ' tokens.');
    if (view === 'timeout') return t('Оберіть час очікування відповіді постачальника. Поточне значення: ', 'Choose the provider response timeout. Current value: ') + currentRequestTimeout(user) + t(' секунд.', ' seconds.');
    if (view === 'timeout-input') return t('Надішліть ціле число секунд від 10 до ', 'Send a whole number of seconds from 10 to ') +
      (hasProAccess(user.id) ? 7200 : 120) + t('. Для скасування надішліть /cancel.', '. Send /cancel to cancel.');
    if (view === 'reasoning') {
      const current = user.settings && user.settings.reasoning || 'auto';
      const labels = { auto: t('Авто', 'Auto'), minimal: t('Мінімальний', 'Minimal'), low: t('Низький', 'Low'), medium: t('Середній', 'Medium'), high: t('Високий', 'High'), xhigh: t('Максимальний', 'Maximum') };
      return t('Оберіть рівень міркувань. Поточне значення: ', 'Choose the reasoning effort. Current value: ') + (labels[current] || labels.auto) + '.';
    }
    if (view === 'models') {
      const entry = modelChoiceCache.get(String(user.id || ''));
      const count = entry && Array.isArray(entry.models) ? entry.models.length : 0;
      return t('Оберіть модель зі списку постачальника', 'Choose a model from the provider list') +
        (count ? ' (' + count + t(' варіантів', ' options') + ')' : '') + '.';
    }
    const providersView = String(view).match(/^providers:(\d+)$/);
    if (providersView) {
      const page = Math.max(0, Math.min(Math.ceil(PROVIDER_CATALOG.length / 10) - 1, Number(providersView[1])));
      const start = page * 10;
      const current = currentProvider(user);
      return t('Оберіть API-постачальника. Зараз: ', 'Choose an API provider. Current: ') + currentProviderName(user) + '.\n' +
        PROVIDER_CATALOG.slice(start, start + 10).map((provider) =>
          (current && current.id === provider.id ? '✓ ' : '• ') + provider.name + ' (' + provider.id + ')'
        ).join('\n') + '\n' + t('Сторінка ', 'Page ') + (page + 1) + t(' із ', ' of ') + Math.ceil(PROVIDER_CATALOG.length / 10) +
        t('. Ключі зберігаються окремо для кожного постачальника: максимум 15; першим видаляється найдавніше збережений ключ.', '. Keys are stored separately per provider: up to 15; the oldest saved key is removed when the limit is exceeded.');
    }

    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    const customPrompt = typeof settings.systemPrompt === 'string' &&
      settings.systemPrompt.trim() && settings.systemPrompt !== systemPrompt;
    return [
      t('⚙️ Налаштування TG Nexus', '⚙️ TG Nexus settings'),
      '',
      t('Підключення', 'Connection'),
      t('Постачальник: ', 'Provider: ') + currentProviderName(user),
      'API: ' + settingsApiEndpointLabel(user),
      t('Модель: ', 'Model: ') + currentUserModel(user),
      t('API-ключ: ', 'API key: ') + (user.apiKey ? t('збережено', 'saved') : t('не додано', 'not added')),
      '',
      t('Параметри відповіді', 'Response settings'),
      t('Міркування: ', 'Reasoning: ') + ({ auto: t('Авто', 'Auto'), minimal: t('Мінімальний', 'Minimal'), low: t('Низький', 'Low'), medium: t('Середній', 'Medium'), high: t('Високий', 'High'), xhigh: t('Максимальний', 'Maximum') }[settings.reasoning || 'auto'] || t('Авто', 'Auto')),
      t('Ліміт відповіді: ', 'Response limit: ') + currentTokenLimit(user) + t(' токенів', ' tokens'),
      t('Час очікування відповіді: ', 'Response timeout: ') + currentRequestTimeout(user) + t(' секунд', ' seconds'),
      t('Інструкція: ', 'Instructions: ') + (customPrompt ? t('власна', 'custom') : t('за замовчуванням', 'default')),
      '',
      t('Інструменти', 'Tools'),
      t('Пошук в інтернеті: ', 'Internet search: ') + (settings.internetSearch === true ? t('увімкнено', 'enabled') : t('вимкнено', 'disabled')),
      t('JavaScript-пісочниця для ІІ: ', 'AI JavaScript sandbox: ') + (settings.sandbox === true ? t('увімкнена', 'enabled') : t('вимкнена', 'disabled'))
    ].join('\n');
  }

  function settingsRichMessage(user) {
    const t = (uk, en) => uiText(user, uk, en);
    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    const customPrompt = typeof settings.systemPrompt === 'string' &&
      settings.systemPrompt.trim() && settings.systemPrompt !== systemPrompt;
    const model = currentUserModel(user);
    const modelLabel = model.length > 76 ? model.slice(0, 73) + '…' : model;
    const searchEnabled = settings.internetSearch === true;
    const sandboxEnabled = settings.sandbox === true;
    const sandboxConnected = Boolean(options.localSandboxAgent && typeof options.localSandboxAgent.isConnected === 'function' && options.localSandboxAgent.isConnected(user.id));
    const blocks = [
      modelCatalogBlocksHeading(t('Налаштування TG Nexus', 'TG Nexus settings'), 1),
      modelCatalogBlocksHeading(t('Підключення', 'Connection'), 2),
      modelCatalogBlocksParagraph(t('Постачальник: ', 'Provider: ') + currentProviderName(user)),
      modelCatalogBlocksParagraph('API: ' + settingsApiEndpointLabel(user)),
      modelCatalogBlocksParagraph(t('Модель: ', 'Model: ') + modelLabel),
      modelCatalogBlocksParagraph(t('API-ключ: ', 'API key: ') + (user.apiKey ? t('збережено', 'saved') : t('не додано', 'not added'))),
      modelCatalogBlocksHeading(t('Параметри відповіді', 'Response settings'), 2),
      modelCatalogBlocksParagraph(
        t('Міркування: ', 'Reasoning: ') + ({ auto: t('Авто', 'Auto'), minimal: t('Мінімальний', 'Minimal'), low: t('Низький', 'Low'), medium: t('Середній', 'Medium'), high: t('Високий', 'High'), xhigh: t('Максимальний', 'Maximum') }[settings.reasoning || 'auto'] || t('Авто', 'Auto')) +
        ' · ' + t('Ліміт: ', 'Limit: ') + currentTokenLimit(user).toLocaleString(user.language === 'en' ? 'en-US' : 'uk-UA') +
        t(' токенів · Тайм-аут: ', ' tokens · Timeout: ') + currentRequestTimeout(user) + t(' с', ' sec')
      ),
      modelCatalogBlocksParagraph(t('Інструкція: ', 'Instructions: ') + (customPrompt ? t('власна', 'custom') : t('за замовчуванням', 'default'))),
      modelCatalogBlocksHeading(t('Інструменти', 'Tools'), 2),
      modelCatalogBlocksParagraph(
        t('Пошук в інтернеті: ', 'Internet search: ') + (searchEnabled ? t('увімкнено', 'enabled') : t('вимкнено', 'disabled'))
      ),
      modelCatalogBlocksParagraph(
        t('Пісочниця для ІІ: ', 'AI sandbox: ') + (sandboxEnabled ? t('дозволена', 'allowed') : t('вимкнена', 'disabled')) +
        (sandboxEnabled ? ' · ' + (sandboxConnected ? t('пристрій підключено', 'device connected') : t('пристрій не підключено', 'device offline')) : '')
      ),
      modelCatalogBlocksButtons([
        modelCatalogButton('🤖 ' + t('Модель', 'Model'), 'tn:model', 'primary'),
        modelCatalogButton('🔌 ' + t('Постачальник', 'Provider'), 'tn:providers:0')
      ]),
      modelCatalogBlocksButtons([
        modelCatalogButton('🧠 ' + t('Міркування', 'Reasoning'), 'tn:reason'),
        modelCatalogButton('🎛 ' + t('Ліміт відповіді', 'Response limit'), 'tn:tokens')
      ]),
      modelCatalogBlocksButtons([
        modelCatalogButton('⏱ ' + t('Тайм-аут', 'Timeout'), 'tn:timeout'),
        modelCatalogButton('📝 ' + t('Інструкція', 'Instructions'), 'tn:prompt')
      ]),
      modelCatalogBlocksButtons([
        modelCatalogButton('🌐 ' + t('Пошук: ', 'Search: ') + (searchEnabled ? 'ON' : 'OFF'), 'tn:search', searchEnabled ? 'success' : 'danger'),
        modelCatalogButton('🧪 ' + t('Пісочниця ІІ: ', 'AI sandbox: ') + (sandboxEnabled ? 'ON' : 'OFF'), 'tn:sandbox', sandboxEnabled ? 'success' : 'danger')
      ]),
      modelCatalogBlocksButtons([
        modelCatalogButton('🔗 ' + t('Конектори', 'Connectors'), 'tn:connectors')
      ])
    ];
    if (isBillingAdmin(user.id)) {
      blocks.push(modelCatalogBlocksButtons([
        modelCatalogButton('🛡️ ' + t('Адмін-панель', 'Admin panel'), 'admin:home', 'primary')
      ]));
    }
    return modelCatalogRich(blocks);
  }

  function isSettingsSelectionView(view) {
    return view === 'tokens' || view === 'timeout' || view === 'reasoning' ||
      /^providers:\d+$/.test(String(view));
  }

  function settingsSelectionRichMessage(user, view) {
    const t = (uk, en) => uiText(user, uk, en);
    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    const reasoning = {
      auto: t('Авто', 'Auto'), minimal: t('Мінімальний', 'Minimal'),
      low: t('Низький', 'Low'), medium: t('Середній', 'Medium'),
      high: t('Високий', 'High'), xhigh: t('Максимальний', 'Maximum')
    };
    const blocks = [modelCatalogBlocksHeading(t('Налаштування TG Nexus', 'TG Nexus settings'), 1)];
    const appendRows = (items, perRow, createButton) => {
      for (let index = 0; index < items.length; index += perRow) {
        blocks.push(modelCatalogBlocksButtons(items.slice(index, index + perRow).map(createButton)));
      }
    };
    const appendBack = () => blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton('← ' + t('Назад до налаштувань', 'Back to settings'), 'tn:back')
    ]));

    if (view === 'timeout') {
      const current = currentRequestTimeout(user);
      const allChoices = [10, 30, 60, 120, 180, 300, 600, 1800, 3600, 7200];
      const choices = hasProAccess(user.id) ? allChoices : allChoices.filter((value) => value <= 120);
      blocks.push(
        modelCatalogBlocksHeading(t('Параметри відповіді', 'Response settings'), 2),
        modelCatalogBlocksParagraph(t('Час очікування відповіді постачальника', 'Provider response timeout')),
        modelCatalogBlocksParagraph(t('Поточне значення: ', 'Current value: ') + current + t(' секунд', ' seconds')),
        modelCatalogBlocksHeading(t('Оберіть нове значення', 'Choose a new value'), 3)
      );
      appendRows(choices, 3, (value) => modelCatalogButton((value === current ? '✓ ' : '') + value + t(' с', ' sec'),
        'tn:timeout:' + value, value === current ? 'success' : undefined));
      blocks.push(modelCatalogBlocksButtons([modelCatalogButton('✍️ ' + t('Ввести власне значення', 'Enter a custom value'), 'tn:timeout:custom')]));
      appendBack();
    } else if (view === 'tokens') {
      const current = currentTokenLimit(user);
      blocks.push(
        modelCatalogBlocksHeading(t('Параметри відповіді', 'Response settings'), 2),
        modelCatalogBlocksParagraph(t('Ліміт відповіді', 'Response limit')),
        modelCatalogBlocksParagraph(t('Поточне значення: ', 'Current value: ') + current.toLocaleString(user.language === 'en' ? 'en-US' : 'uk-UA') + t(' токенів', ' tokens')),
        modelCatalogBlocksHeading(t('Оберіть ліміт', 'Choose a limit'), 3)
      );
      appendRows(hasProAccess(user.id) ? tokenPresets : tokenPresets.filter((value) => value <= 1_200), 3,
        (value) => modelCatalogButton((value === current ? '✓ ' : '') + value.toLocaleString(user.language === 'en' ? 'en-US' : 'uk-UA'), 'tn:t:' + value,
          value === current ? 'success' : undefined));
      appendBack();
    } else if (view === 'reasoning') {
      const current = settings.reasoning || 'auto';
      blocks.push(
        modelCatalogBlocksHeading(t('Параметри відповіді', 'Response settings'), 2),
        modelCatalogBlocksParagraph(t('Рівень міркувань', 'Reasoning effort')),
        modelCatalogBlocksParagraph(t('Поточне значення: ', 'Current value: ') + (reasoning[current] || reasoning.auto)),
        modelCatalogBlocksHeading(t('Оберіть рівень', 'Choose an effort level'), 3)
      );
      appendRows(hasProAccess(user.id) ? reasoningChoices : ['auto'], 2,
        (value) => modelCatalogButton((value === current ? '✓ ' : '') + (reasoning[value] || value), 'tn:r:' + value,
          value === current ? 'success' : undefined));
      appendBack();
    } else {
      const match = String(view).match(/^providers:(\d+)$/);
      const pageCount = Math.max(1, Math.ceil(PROVIDER_CATALOG.length / 10));
      const page = Math.max(0, Math.min(pageCount - 1, Number(match && match[1]) || 0));
      const current = currentProvider(user);
      const providers = PROVIDER_CATALOG.slice(page * 10, page * 10 + 10);
      blocks.push(
        modelCatalogBlocksHeading(t('Підключення', 'Connection'), 2),
        modelCatalogBlocksParagraph(t('Поточний постачальник: ', 'Current provider: ') + currentProviderName(user)),
        modelCatalogBlocksParagraph(t('Оберіть API-постачальника · Сторінка ', 'Choose an API provider · Page ') + (page + 1) + t(' із ', ' of ') + pageCount),
        modelCatalogBlocksHeading(t('Доступні постачальники', 'Available providers'), 3)
      );
      appendRows(providers, 2, (provider) => {
        const selected = current && current.id === provider.id;
        return modelCatalogButton((selected ? '✓ ' : '') + provider.name, 'tn:provider:' + provider.id,
          selected ? 'success' : undefined);
      });
      const navigation = [];
      if (page > 0) navigation.push(modelCatalogButton('← ' + t('Попередні', 'Previous'), 'tn:providers:' + (page - 1)));
      if (page + 1 < pageCount) navigation.push(modelCatalogButton(t('Наступні', 'Next') + ' →', 'tn:providers:' + (page + 1)));
      if (navigation.length) blocks.push(modelCatalogBlocksButtons(navigation));
      blocks.push(modelCatalogBlocksParagraph(t(
        'Під час зміни постачальника попередній API-ключ і модель можуть бути скинуті.',
        'Changing providers may reset the previous API key and model.'
      )));
      appendBack();
    }
    return modelCatalogRich(blocks);
  }

  function settingsKeyboard(user, view = 'main') {
    const t = (uk, en) => uiText(user, uk, en);
    const reasoning = {
      auto: t('Авто', 'Auto'), minimal: t('Мінімальний', 'Minimal'),
      low: t('Низький', 'Low'), medium: t('Середній', 'Medium'),
      high: t('Високий', 'High'), xhigh: t('Максимальний', 'Maximum')
    };
    const back = '← ' + t('Назад', 'Back');
    if (view === 'system-prompt') {
      return { inline_keyboard: [
        [{ text: '✍️ ' + t('Змінити інструкцію', 'Edit instructions'), callback_data: 'tn:prompt:edit' }],
        [{ text: '♻️ ' + t('Скинути до стандартної', 'Reset to default'), callback_data: 'tn:prompt:reset' }],
        [{ text: back, callback_data: 'tn:back' }]
      ] };
    }
    if (view === 'system-prompt-input') return { inline_keyboard: [[{ text: back, callback_data: 'tn:back' }]] };
    if (view === 'timeout') {
      const current = currentRequestTimeout(user);
      const allChoices = [10, 30, 60, 120, 180, 300, 600, 1800, 3600, 7200];
      const choices = hasProAccess(user.id) ? allChoices : allChoices.filter((value) => value <= 120);
      const rows = [];
      for (let i = 0; i < choices.length; i += 3) rows.push(choices.slice(i, i + 3).map((value) => ({
        text: (value === current ? '✓ ' : '') + value + t(' с', ' sec'),
        callback_data: 'tn:timeout:' + value
      })));
      rows.push([{ text: '✍️ ' + t('Ввести власне значення', 'Enter a custom value'), callback_data: 'tn:timeout:custom' }]);
      rows.push([{ text: back, callback_data: 'tn:back' }]);
      return { inline_keyboard: rows };
    }
    if (view === 'timeout-input') return { inline_keyboard: [[{ text: back, callback_data: 'tn:back' }]] };
    if (view === 'tokens') {
      const current = currentTokenLimit(user);
      const rows = [];
      const availableTokens = hasProAccess(user.id) ? tokenPresets : tokenPresets.filter((value) => value <= 1_200);
      for (let i = 0; i < availableTokens.length; i += 3) rows.push(availableTokens.slice(i, i + 3).map((value) => ({
        text: (value === current ? '✓ ' : '') + value.toLocaleString(user.language === 'en' ? 'en-US' : 'uk-UA'),
        callback_data: 'tn:t:' + value
      })));
      rows.push([{ text: back, callback_data: 'tn:back' }]);
      return { inline_keyboard: rows };
    }
    if (view === 'reasoning') {
      const current = user.settings && user.settings.reasoning || 'auto';
      const rows = [];
      const availableReasoning = hasProAccess(user.id) ? reasoningChoices : ['auto'];
      for (let i = 0; i < availableReasoning.length; i += 2) rows.push(availableReasoning.slice(i, i + 2).map((value) => ({
        text: (value === current ? '✓ ' : '') + (reasoning[value] || value),
        callback_data: 'tn:r:' + value
      })));
      rows.push([{ text: back, callback_data: 'tn:back' }]);
      return { inline_keyboard: rows };
    }
    if (view === 'models') {
      const entry = modelChoiceCache.get(String(user.id || ''));
      const models = entry && entry.expiresAt > Date.now() ? entry.models : [];
      const rows = [];
      for (let i = 0; i < models.length; i += 2) rows.push(models.slice(i, i + 2).map((model, offset) => ({
        text: (model === currentUserModel(user) ? '✓ ' : '') + model.slice(0, 40),
        callback_data: 'tn:m:' + (i + offset)
      })));
      rows.push([{ text: back, callback_data: 'tn:back' }]);
      return { inline_keyboard: rows };
    }
    const providersView = String(view).match(/^providers:(\d+)$/);
    if (providersView) {
      const page = Math.max(0, Math.min(Math.ceil(PROVIDER_CATALOG.length / 10) - 1, Number(providersView[1])));
      const current = currentProvider(user);
      const providers = PROVIDER_CATALOG.slice(page * 10, page * 10 + 10);
      const rows = [];
      for (let i = 0; i < providers.length; i += 2) rows.push(providers.slice(i, i + 2).map((provider) => ({
        text: (current && current.id === provider.id ? '✓ ' : '') + provider.name.slice(0, 35),
        callback_data: 'tn:provider:' + provider.id
      })));
      const navigation = [];
      if (page > 0) navigation.push({ text: '← ' + t('Попередні', 'Previous'), callback_data: 'tn:providers:' + (page - 1) });
      if (page < Math.ceil(PROVIDER_CATALOG.length / 10) - 1) navigation.push({ text: t('Наступні', 'Next') + ' →', callback_data: 'tn:providers:' + (page + 1) });
      if (navigation.length) rows.push(navigation);
      rows.push([{ text: back, callback_data: 'tn:back' }]);
      return { inline_keyboard: rows };
    }
    const settings = getEffectiveUserSettings(user.id, user.settings || {});
    const rows = [
      [
        { text: '🤖 ' + t('Модель', 'Model'), callback_data: 'tn:model' },
        { text: '🔌 ' + t('Постачальник', 'Provider'), callback_data: 'tn:providers:0' }
      ],
      [
        { text: '🧠 ' + t('Міркування', 'Reasoning'), callback_data: 'tn:reason' },
        { text: '🎛 ' + t('Ліміт відповіді', 'Response limit'), callback_data: 'tn:tokens' }
      ],
      [
        { text: '⏱ ' + t('Тайм-аут: ', 'Timeout: ') + currentRequestTimeout(user) + t(' с', ' sec'), callback_data: 'tn:timeout' },
        { text: '📝 ' + t('Інструкція', 'Instructions'), callback_data: 'tn:prompt' }
      ],
      [{ text: '🌐 ' + t('Пошук: ', 'Search: ') + (settings.internetSearch === true ? 'ON' : 'OFF'), callback_data: 'tn:search', style: settings.internetSearch === true ? 'success' : 'danger' }],
      [{ text: '🧪 ' + t('Пісочниця для ІІ: ', 'AI sandbox: ') + (settings.sandbox === true ? 'ON' : 'OFF'), callback_data: 'tn:sandbox', style: settings.sandbox === true ? 'success' : 'danger' }],
      [{ text: '🔗 ' + t('Конекторы', 'Connectors'), callback_data: 'tn:connectors' }],
      [{ text: '↻ ' + t('Оновити', 'Refresh'), callback_data: 'tn:refresh' }]
    ];
    if (isBillingAdmin(user.id)) rows.push([{ text: '🛡️ ' + t('Адмін-панель', 'Admin panel'), callback_data: 'admin:home' }]);
    return { inline_keyboard: rows };
  }


  function createSandboxAgentUrl(userId) {
    if (!options.localSandboxAgent || typeof options.localSandboxAgent.createPairingUrl !== 'function') return '';
    const baseUrl = String(process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').trim();
    return options.localSandboxAgent.createPairingUrl(userId, baseUrl);
  }

  function settingsMainReplyMarkup(user) {
    return { inline_keyboard: [[{
      text: '↻ ' + uiText(user, 'Оновити', 'Refresh'),
      callback_data: 'tn:refresh'
    }]] };
  }

  async function safeAnswerCallback(queryId, text = '') {
    try { await answerCallbackQuery(queryId, text); } catch {}
  }


  function adminFormatDate(timestamp) {
    const value = Number(timestamp) || 0;
    return value > 0 ? new Date(value).toLocaleString('ru-RU', {
      dateStyle: 'medium', timeStyle: 'short'
    }) : 'не указана';
  }

  function buildAdminPanel(userId, view = 'home', page = 0, targetId = '') {
    const homeButton = { text: '← Админ-панель', callback_data: 'admin:home' };
    const settingsButton = { text: '← Настройки', callback_data: 'tn:back' };
    const rows = [];
    let text = 'TG Nexus · Админ-панель';

    if (view === 'home') {
      const stats = store.getAdminOverview();
      const queue = stats.queue || {};
      const worker = getWorkerStats();
      text = [
        '🛡 TG NEXUS · АДМИН-ПАНЕЛЬ',
        '',
        'Пользователи: ' + stats.totalUsers,
        'Активные PRO: ' + stats.activePro,
        'Из них пробный период: ' + stats.activeTrials,
        'Промокоды: ' + stats.enabledPromoCodes + '/' + stats.promoCodes + ' активны',
        '',
        'Очередь: ' + (queue.pending || 0) + ' ожидают · ' +
          (queue.processing || 0) + ' обрабатываются',
        'Воркеры: ' + (worker.running ? 'работают' : 'остановлены')
      ].join('\n');
      rows.push([
        { text: '👥 Пользователи', callback_data: 'admin:users:0' },
        { text: '💎 Подписки', callback_data: 'admin:subs:0' }
      ]);
      rows.push([
        { text: '🎟 Промокоды', callback_data: 'admin:promos' },
        { text: '⚙️ Система', callback_data: 'admin:system' }
      ]);
      rows.push([{ text: '📋 Журнал действий', callback_data: 'admin:logs' }]);
      rows.push([settingsButton]);
    } else if (view === 'users' || view === 'subs') {
      const onlyPro = view === 'subs';
      const result = store.listAdminUsers({ page, pageSize: 8, onlyPro });
      text = (onlyPro ? '💎 АКТИВНЫЕ PRO-ПОДПИСКИ' : '👥 ПОЛЬЗОВАТЕЛИ') +
        '\nВсего: ' + result.total + '\nСтраница: ' + (result.page + 1) + '/' + result.pageCount;
      if (!result.users.length) text += '\n\nСписок пока пуст.';
      for (const item of result.users) {
        const status = item.proActive
          ? 'PRO до ' + adminFormatDate(item.proExpiresAt)
          : (item.hasApiKey ? 'API подключён' : 'без API-ключа');
        text += '\n\n' + item.id + ' · ' + status + ' · чатов: ' + item.chatCount;
        rows.push([{ text: '👤 ' + item.id + (item.proActive ? ' · PRO' : ''), callback_data: 'admin:user:' + item.id }]);
      }
      if (!onlyPro) rows.push([{ text: '🔎 Найти по Telegram ID', callback_data: 'admin:users:search' }]);
      const navigation = [];
      if (result.hasPrevious) navigation.push({ text: '← Назад', callback_data: 'admin:' + (onlyPro ? 'subs:' : 'users:') + (result.page - 1) });
      if (result.hasNext) navigation.push({ text: 'Далее →', callback_data: 'admin:' + (onlyPro ? 'subs:' : 'users:') + (result.page + 1) });
      if (navigation.length) rows.push(navigation);
      rows.push([homeButton]);
    } else if (view === 'user') {
      const item = store.getAdminUser(targetId);
      if (!item) {
        text = 'Пользователь ' + targetId + ' не найден.';
        rows.push([{ text: '← К пользователям', callback_data: 'admin:users:0' }], [homeButton]);
      } else {
        text = [
          '👤 ПРОФИЛЬ ПОЛЬЗОВАТЕЛЯ',
          '',
          'Telegram ID: ' + item.id,
          'PRO: ' + (item.proActive ? 'активен' : 'не активен'),
          'Действует до: ' + adminFormatDate(item.proExpiresAt),
          'Осталось дней: ' + item.remainingDays,
          'Пробный период: ' + (item.trialActive ? 'да' : 'нет'),
          'Платежей: ' + item.paymentCount,
          'Активаций промокодов: ' + item.promoRedemptionCount,
          '',
          'API-ключ: ' + (item.hasApiKey ? 'сохранён' : 'не добавлен'),
          'Провайдер: ' + item.providerId,
          'Модель: ' + (item.model || 'не выбрана'),
          'Чатов: ' + item.chatCount,
          'Условия приняты: ' + (item.termsAccepted ? 'да' : 'нет')
        ].join('\n');
        rows.push([
          { text: '+7 дней PRO', callback_data: 'admin:userpro:' + item.id + ':7' },
          { text: '+30 дней PRO', callback_data: 'admin:userpro:' + item.id + ':30' }
        ]);
        rows.push([{ text: 'Отозвать PRO', callback_data: 'admin:userpro:' + item.id + ':revoke' }]);
        rows.push([{ text: '← К пользователям', callback_data: 'admin:users:0' }, homeButton]);
      }
    } else if (view === 'promos') {
      const list = store.listPromoCodes().slice(-12).reverse();
      text = '🎟 ПРОМОКОДЫ\nВсего: ' + store.listPromoCodes().length;
      if (!list.length) text += '\n\nПромокодов пока нет.';
      for (const promo of list) {
        text += '\n\n' + promo.code + ' · +' + promo.days + ' дн. · ' +
          (promo.enabled ? 'активен' : 'отключён') + ' · ' +
          promo.uses + '/' + (promo.maxUses || '∞');
        if (promo.enabled) rows.push([{ text: 'Отключить ' + promo.code, callback_data: 'admin:promo:off:' + promo.code }]);
      }
      rows.push([{ text: '➕ Создать промокод', callback_data: 'admin:promo:new' }]);
      rows.push([homeButton]);
    } else if (view === 'system') {
      const queue = store.getQueueStats();
      const worker = getWorkerStats();
      text = [
        '⚙️ СОСТОЯНИЕ СИСТЕМЫ',
        '',
        'Зашифрованное хранилище: ' + (store.enabled ? 'доступно' : 'недоступно'),
        'Время работы процесса: ' + Math.floor(process.uptime() / 60) + ' мин.',
        'Telegram worker: ' + (worker.running ? 'работает' : 'остановлен'),
        'Активных worker: ' + worker.activeWorkers + '/' + worker.concurrency,
        'Очередь: ' + queue.total + '/' + queue.capacity,
        'Ожидают: ' + queue.pending,
        'Обрабатываются: ' + queue.processing,
        'Отложенные ошибки: ' + queue.deadLettered,
        'Старейшая задача: ' + Math.round((queue.oldestPendingAgeMs || 0) / 1000) + ' сек.',
        'Восстановлено из резервной копии: ' + (queue.recoveredFromBackup ? 'да' : 'нет')
      ].join('\n');
      rows.push([{ text: '↻ Обновить', callback_data: 'admin:system' }], [homeButton]);
    } else if (view === 'logs') {
      const logs = store.listAdminLogs(15);
      text = '📋 ЖУРНАЛ ДЕЙСТВИЙ\nПоследние записи: ' + logs.length;
      if (!logs.length) text += '\n\nДействий пока нет.';
      for (const entry of logs) {
        text += '\n\n' + adminFormatDate(entry.at) + '\n' +
          entry.action + (entry.targetId ? ' · пользователь ' + entry.targetId : '') +
          '\n' + entry.summary + '\nАдминистратор: ' + (entry.actorId || 'неизвестен');
      }
      rows.push([{ text: '↻ Обновить', callback_data: 'admin:logs' }], [homeButton]);
    } else if (view === 'input-promo') {
      text = '➕ СОЗДАНИЕ ПРОМОКОДА\n\nОтправьте одним сообщением: CODE DAYS MAX_USES\nНапример: NEXUS7 7 10\n\nMAX_USES = 0 означает без ограничения. Для отмены нажмите кнопку ниже или отправьте /cancel.';
      rows.push([{ text: 'Отмена', callback_data: 'admin:input:cancel' }]);
    } else if (view === 'input-search') {
      text = '🔎 ПОИСК ПОЛЬЗОВАТЕЛЯ\n\nОтправьте Telegram ID пользователя. Поиск выполняется только по точному числовому ID.';
      rows.push([{ text: 'Отмена', callback_data: 'admin:input:cancel' }]);
    } else {
      text = 'Раздел не найден.';
      rows.push([homeButton]);
    }

    return { text, replyMarkup: { inline_keyboard: rows } };
  }

  async function sendAdminPanel(chatId, userId, view = 'home', page = 0, targetId = '') {
    if (!isBillingAdmin(userId)) return false;
    const panel = buildAdminPanel(userId, view, page, targetId);
    await sendTelegramMessage(chatId, panel.text, { reply_markup: panel.replyMarkup });
    return true;
  }

  async function renderAdminPanel(query, userId, view = 'home', page = 0, targetId = '', notice = 'Админ-панель обновлена.') {
    const message = query && query.message;
    if (!message || !message.chat || !Number.isSafeInteger(Number(message.message_id))) {
      await safeAnswerCallback(query.id, 'Сообщение панели недоступно. Откройте настройки ещё раз.');
      return false;
    }
    const panel = buildAdminPanel(userId, view, page, targetId);
    try {
      await editTelegramMessage(message.chat.id, message.message_id, panel.text, panel.replyMarkup);
    } catch (error) {
      const description = String(error && (error.telegramDescription || error.message) || '');
      if (!/message is not modified/i.test(description)) {
        await safeAnswerCallback(query.id, 'Не удалось обновить админ-панель.');
        return false;
      }
    }
    await safeAnswerCallback(query.id, notice);
    return true;
  }

  async function handleAdminCallback(query, userId, data) {
    if (!isBillingAdmin(userId)) {
      await safeAnswerCallback(query.id, 'Доступ запрещён.');
      return true;
    }
    if (data === 'admin:home') return renderAdminPanel(query, userId, 'home');
    if (data === 'admin:users:search') {
      pendingAdminInput.set(String(userId), { type: 'user_search', createdAt: Date.now() });
      return renderAdminPanel(query, userId, 'input-search', 0, '', 'Отправьте Telegram ID.');
    }
    if (data === 'admin:promo:new') {
      pendingAdminInput.set(String(userId), { type: 'promo_create', createdAt: Date.now() });
      return renderAdminPanel(query, userId, 'input-promo', 0, '', 'Отправьте параметры промокода.');
    }
    if (data === 'admin:input:cancel') {
      pendingAdminInput.delete(String(userId));
      return renderAdminPanel(query, userId, 'home', 0, '', 'Ввод отменён.');
    }
    const pageMatch = data.match(/^admin:(users|subs):(\d{1,4})$/);
    if (pageMatch) return renderAdminPanel(query, userId, pageMatch[1], Number(pageMatch[2]));
    if (data === 'admin:promos') return renderAdminPanel(query, userId, 'promos');
    if (data === 'admin:system') return renderAdminPanel(query, userId, 'system');
    if (data === 'admin:logs') return renderAdminPanel(query, userId, 'logs');
    const userMatch = data.match(/^admin:user:(\d{1,24})$/);
    if (userMatch) return renderAdminPanel(query, userId, 'user', 0, userMatch[1]);

    const proMatch = data.match(/^admin:userpro:(\d{1,24}):(7|30|revoke)$/);
    if (proMatch) {
      const targetId = proMatch[1];
      const action = proMatch[2];
      if (!store.getAdminUser(targetId)) {
        await safeAnswerCallback(query.id, 'Пользователь не найден.');
        return true;
      }
      const target = store.getUser(targetId);
      const previous = target.pro ? JSON.parse(JSON.stringify(target.pro)) : null;
      const pro = normalizeProState(target);
      const now = Date.now();
      if (action === 'revoke') {
        pro.expiresAt = 0;
        pro.revokedAt = now;
      } else {
        pro.expiresAt = Math.max(now, Number(pro.expiresAt) || 0) + Number(action) * 86_400_000;
      }
      try {
        store.save();
        store.appendAdminLog({
          actorId: userId,
          action: action === 'revoke' ? 'pro_revoke' : 'pro_grant',
          targetId,
          summary: action === 'revoke' ? 'PRO-доступ отозван' : 'Выдано +' + action + ' дней PRO'
        });
      } catch {
        if (previous) target.pro = previous;
        else delete target.pro;
        await safeAnswerCallback(query.id, 'Не удалось сохранить изменение подписки.');
        return true;
      }
      return renderAdminPanel(query, userId, 'user', 0, targetId,
        action === 'revoke' ? 'PRO-доступ отозван.' : 'PRO продлён на ' + action + ' дней.');
    }

    const promoMatch = data.match(/^admin:promo:off:([A-Z0-9_-]{4,32})$/);
    if (promoMatch) {
      const code = promoMatch[1];
      const disabled = store.disablePromoCode(code);
      if (disabled) {
        store.appendAdminLog({ actorId: userId, action: 'promo_disable', summary: 'Отключён промокод ' + code });
      }
      return renderAdminPanel(query, userId, 'promos', 0, '', disabled ? 'Промокод отключён.' : 'Промокод не найден.');
    }

    await safeAnswerCallback(query.id, 'Эта кнопка админ-панели устарела.');
    return true;
  }


  async function renderSettingsCallback(query, user, view = 'main', answerText = '') {
    const t = (uk, en) => uiText(user, uk, en);
    const message = query && query.message;
    if (!message || !message.chat || !Number.isSafeInteger(Number(message.message_id))) {
      await safeAnswerCallback(query.id, t('Повідомлення налаштувань недоступне. Надішліть /settings ще раз.', 'The settings message is unavailable. Send /settings again.'));
      return false;
    }
    try {
      if (view === 'main') {
        await editTelegramRichMessage(
          message.chat.id,
          message.message_id,
          settingsRichMessage(user),
          settingsMainReplyMarkup(user)
        );
      } else if (isSettingsSelectionView(view)) {
        await editTelegramRichMessage(
          message.chat.id,
          message.message_id,
          settingsSelectionRichMessage(user, view),
          settingsMainReplyMarkup(user)
        );
      } else {
        await editTelegramMessage(
          message.chat.id,
          message.message_id,
          settingsMessageText(user, view),
          settingsKeyboard(user, view)
        );
      }
    } catch (error) {
      const description = String(error && (error.telegramDescription || error.message) || '');
      if (!/message is not modified/i.test(description)) {
        await safeAnswerCallback(query.id, t('Не вдалося оновити панель. Надішліть /settings ще раз.', 'Could not update the panel. Send /settings again.'));
        return false;
      }
    }
    await safeAnswerCallback(query.id, answerText || t('Налаштування оновлено.', 'Settings updated.'));
    return true;
  }

  async function handleCallbackQuery(query) {
    if (!query || typeof query.id !== 'string' || typeof query.data !== 'string' ||
        (!query.data.startsWith('tn:') && !query.data.startsWith('mc:') &&
         !query.data.startsWith('terms:') && !query.data.startsWith('pro:') &&
         !query.data.startsWith('regen:') && !query.data.startsWith('admin:') &&
         !query.data.startsWith('gh:'))) return false;

    const message = query.message;
    const userId = query.from && query.from.id;
    if (!message || !message.chat || message.chat.type !== 'private' ||
        userId == null || Number(message.chat.id) !== Number(userId)) {
      await safeAnswerCallback(query.id, 'Эти настройки доступны только в личном чате.');
      return false;
    }
    if (!store.enabled) {
      await safeAnswerCallback(query.id, 'Защищённое хранилище недоступно.');
      return true;
    }

    let user;
    try {
      user = store.getUser(userId);
      user.id = String(userId);
    } catch {
      await safeAnswerCallback(query.id, 'Не удалось открыть хранилище настроек.');
      return true;
    }

    const t = (uk, en) => uiText(user, uk, en);
    const data = query.data;
    if (data === 'tn:connectors') {
      await sendGitHubConnectorPanel(message.chat.id, user, query);
      return true;
    }
    if (data.startsWith('gh:')) {
      return await handleGitHubConnectorCallback(query, user, data);
    }
    const premiumCallback = data === 'tn:search' || data === 'tn:sandbox' || data === 'tn:timeout:custom' ||
      /^tn:t:(2000|4000|8000|16000|32000)$/.test(data) ||
      /^tn:timeout:(180|300|600|1800|3600|7200)$/.test(data) ||
      /^tn:r:(minimal|low|medium|high|xhigh)$/.test(data);
    if (!hasProAccess(userId) && premiumCallback) {
      await safeAnswerCallback(query.id, t('Придбайте TG Nexus PRO, щоб скористатися цією функцією.', 'Upgrade to TG Nexus PRO to use this feature.'));
      return true;
    }
    if (data === 'tn:sandbox') {
      const previous = user.settings || {};
      const enabled = previous.sandbox !== true;
      if (enabled) {
        const pairingUrl = createSandboxAgentUrl(userId);
        if (!pairingUrl) {
          await safeAnswerCallback(query.id, t('Не вдалося створити посилання підключення. Спробуйте пізніше.', 'Could not create a device pairing link. Try again later.'));
          return true;
        }
        user.settings = { ...previous, sandbox: true, sandboxInternet: false };
        try { store.save(); } catch (error) {
          user.settings = previous;
          throw error;
        }
        await renderSettingsCallback(query, user, 'main', t('Інструмент пісочниці дозволено для ІІ.', 'AI sandbox tool enabled.'));
        await sendTelegramMessage(message.chat.id,
          t('Пісочницю дозволено для ІІ. Відкрийте посилання, щоб підключити цей пристрій як локальний виконавець. Тримайте вкладку відкритою, поки ІІ має запускати код.', 'The AI sandbox is enabled. Open the link to connect this device as a local executor. Keep the tab open while you want the AI to run code.'),
          { reply_markup: { inline_keyboard: [[{ text: t('📱 Підключити пристрій', '📱 Connect device'), url: pairingUrl }]] } });
      } else {
        user.settings = { ...previous, sandbox: false, sandboxInternet: false };
        try { store.save(); } catch (error) {
          user.settings = previous;
          throw error;
        }
        if (options.localSandboxAgent && typeof options.localSandboxAgent.disconnectUser === 'function') {
          options.localSandboxAgent.disconnectUser(userId);
        }
        await renderSettingsCallback(query, user, 'main', t('Інструмент пісочниці для ІІ вимкнено.', 'AI sandbox tool disabled.'));
      }
      return true;
    }
    const termsMatch = data.match(/^terms:(accept|decline):([A-Za-z0-9._-]{1,40})$/);
    if (data.startsWith('terms:')) {
      if (!termsMatch || termsMatch[2] !== REQUIRED_TERMS_VERSION) {
        await safeAnswerCallback(query.id, 'This consent button is outdated. Send /start to get the current version.');
        return true;
      }
      if (termsMatch[1] === 'decline') {
        await safeAnswerCallback(query.id, 'You declined the current terms.');
        await sendTelegramMessage(message.chat.id,
          'Access to TG Nexus is not enabled because the Terms of Service and Privacy Policy were declined. You can review them and send /start again.');
        return true;
      }

      const previousVersion = user.termsAcceptedVersion;
      const previousAcceptedAt = user.termsAcceptedAt;
      user.termsAcceptedVersion = REQUIRED_TERMS_VERSION;
      if (previousVersion !== REQUIRED_TERMS_VERSION || !previousAcceptedAt) {
        user.termsAcceptedAt = new Date().toISOString();
      }
      try {
        store.save();
      } catch {
        if (previousVersion === undefined) delete user.termsAcceptedVersion;
        else user.termsAcceptedVersion = previousVersion;
        if (previousAcceptedAt === undefined) delete user.termsAcceptedAt;
        else user.termsAcceptedAt = previousAcceptedAt;
        await safeAnswerCallback(query.id, 'Could not save your acceptance. Please try again.');
        return true;
      }

      try { ensureProTrial(userId); } catch {
        await safeAnswerCallback(query.id, 'Terms saved, but the free PRO trial could not be activated yet. Send /pro to retry.');
        return true;
      }
      await safeAnswerCallback(query.id, 'Acceptance saved. Your 12-day PRO trial is active.');
      const rows = [];
      rows.push([{ text: '📩 Support: Nexus Telegram Channel', url: TERMS_SUPPORT_URL }]);
      await sendTelegramMessage(message.chat.id, [
        '<b>Terms accepted!</b>',
        '',
        'Welcome to TG Nexus. Your acceptance has been saved.',
        '',
        `📩 Support: <a href="${TERMS_SUPPORT_URL}">Nexus Telegram Channel</a>`,
        '',
        '<b>Created by Mr tet0r</b>'
      ].join('\n'), {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: rows }
      });
      return true;
    }

    let view = 'main';
    let notice = t('Налаштування оновлено.', 'Settings updated.');
    try {
      if (data.startsWith('admin:')) return await handleAdminCallback(query, userId, data);
      if (data.startsWith('regen:')) return await handleRegenerateCallback(query, user, data);
      if (data.startsWith('pro:')) return await handleProCallback(query, user);
      if (data.startsWith('mc:')) {
        return await handleModelCatalogCallback(query, user, data);
      }
      if (data === 'tn:model') {
        return await openModelCatalog(query, user);
      }
      const providersPageMatch = data.match(/^tn:providers:(\d)$/);
      const providerSelectMatch = data.match(/^tn:provider:([a-z0-9_-]{1,40})$/i);
      if (providersPageMatch) {
        view = 'providers:' + providersPageMatch[1];
        notice = t('Оберіть API-постачальника.', 'Choose an API provider.');
      } else if (providerSelectMatch) {
        const result = changeProvider(user, providerSelectMatch[1].toLowerCase());
        if (!result.ok) {
          await safeAnswerCallback(query.id, t('Невідомий постачальник. Оновіть панель налаштувань.', 'Unknown provider. Refresh the settings panel.'));
          return true;
        }
        if (result.changed) clearModelCatalogState(user, true, userId);
        notice = result.changed
          ? t('Постачальника змінено на ', 'Provider changed to ') + result.provider.name + t('. Додайте API-ключ і виберіть модель.', '. Add an API key and choose a model.')
          : result.provider.name + t(' уже вибрано.', ' is already selected.');
      } else if (data === 'tn:prompt') {
        pendingTimeoutInput.delete(String(userId));
        if (Object.prototype.hasOwnProperty.call(user, 'pendingSystemPromptInput')) {
          updatePendingSystemPromptInput(user, false);
        }
        view = 'system-prompt';
        notice = t('Налаштування інструкцій ШІ.', 'AI instruction settings.');
      } else if (data === 'tn:prompt:edit') {
        pendingTimeoutInput.delete(String(userId));
        updatePendingSystemPromptInput(user, true);
        view = 'system-prompt-input';
        notice = t('Надішліть нову інструкцію одним повідомленням.', 'Send the new instructions in one message.');
      } else if (data === 'tn:prompt:reset') {
        const previous = user.settings || {};
        const hadPending = Object.prototype.hasOwnProperty.call(user, 'pendingSystemPromptInput');
        const previousPending = user.pendingSystemPromptInput;
        user.settings = { ...previous, systemPrompt };
        delete user.pendingSystemPromptInput;
        try { store.save(); } catch (error) {
          user.settings = previous;
          if (hadPending) user.pendingSystemPromptInput = previousPending;
          throw error;
        }
        pendingTimeoutInput.delete(String(userId));
        view = 'system-prompt';
        notice = t('Стандартну інструкцію відновлено.', 'Default instructions restored.');
      } else if (data === 'tn:search') {
        const previous = user.settings || {};
        user.settings = { ...previous, internetSearch: previous.internetSearch !== true };
        try { store.save(); } catch (error) { user.settings = previous; throw error; }
        notice = t('Пошук в інтернеті ', 'Internet search ') + (user.settings.internetSearch ? t('увімкнено.', 'enabled.') : t('вимкнено.', 'disabled.'));
      } else if (data === 'tn:reason') {
        view = 'reasoning';
        notice = t('Оберіть рівень міркувань.', 'Choose the reasoning effort.');
      } else if (data === 'tn:tokens') {
        view = 'tokens';
        notice = t('Оберіть ліміт відповіді.', 'Choose the response limit.');
      } else if (data === 'tn:timeout') {
        pendingTimeoutInput.delete(String(userId));
        view = 'timeout';
        notice = t('Оберіть час очікування відповіді постачальника.', 'Choose the provider response timeout.');
      } else if (data === 'tn:timeout:custom') {
        pendingTimeoutInput.set(String(userId), { createdAt: Date.now() });
        view = 'timeout-input';
        notice = t('Очікую на значення в секундах.', 'Waiting for your value in seconds.');
      } else if (data === 'tn:back' || data === 'tn:refresh') {
        pendingTimeoutInput.delete(String(userId));
        clearModelCatalogState(user, true, userId);
        if (Object.prototype.hasOwnProperty.call(user, 'pendingSystemPromptInput')) {
          updatePendingSystemPromptInput(user, false);
        }
        view = 'main';
      } else {
        const reasoningMatch = data.match(/^tn:r:(auto|minimal|low|medium|high|xhigh)$/);
        const tokenMatch = data.match(/^tn:t:(512|1200|2000|4000|8000|16000|32000)$/);
        const timeoutMatch = data.match(/^tn:timeout:(10|30|60|120|180|300|600|1800|3600|7200)$/);
        const modelMatch = data.match(/^tn:m:(\d{1,2})$/);
        if (timeoutMatch) {
          const previous = user.settings || {};
          user.settings = { ...previous, requestTimeoutSeconds: Number(timeoutMatch[1]) };
          try { store.save(); } catch (error) { user.settings = previous; throw error; }
          notice = t('Час очікування відповіді постачальника: ', 'Provider response timeout: ') + timeoutMatch[1] + t(' секунд.', ' seconds.');
        } else if (reasoningMatch) {
          const previous = user.settings || {};
          user.settings = { ...previous, reasoning: reasoningMatch[1] };
          try { store.save(); } catch (error) { user.settings = previous; throw error; }
          notice = t('Рівень міркувань: ', 'Reasoning effort: ') + uiText(user, reasoningLabels[reasoningMatch[1]], ({ auto: 'Auto', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Maximum' })[reasoningMatch[1]]) + '.';
        } else if (tokenMatch) {
          const previous = user.settings || {};
          user.settings = { ...previous, maxTokens: Number(tokenMatch[1]) };
          try { store.save(); } catch (error) { user.settings = previous; throw error; }
          notice = t('Ліміт відповіді: ', 'Response limit: ') + tokenMatch[1] + t(' токенів.', ' tokens.');
        } else if (modelMatch) {
          const entry = modelChoiceCache.get(String(userId));
          const index = Number(modelMatch[1]);
          const model = entry && entry.expiresAt > Date.now() && entry.models[index];
          if (!model) {
            await safeAnswerCallback(query.id, t('Список моделей застарів. Натисніть «Модель» ще раз.', 'The model list is outdated. Press “Model” again.'));
            return true;
          }
          const previousModel = user.model;
          const previousExplicit = user.modelExplicit;
          const chat = activeChat(user);
          const previousChatModel = chat && chat.model;
          user.model = model;
          user.modelExplicit = true;
          if (chat) { chat.model = model; chat.updatedAt = Date.now(); }
          try { store.save(); } catch (error) {
            user.model = previousModel;
            user.modelExplicit = previousExplicit;
            if (chat) chat.model = previousChatModel;
            throw error;
          }
          notice = t('Модель вибрано: ', 'Model selected: ') + model;
        } else {
          await safeAnswerCallback(query.id, t('Ця кнопка застаріла. Надішліть /settings ще раз.', 'This button is outdated. Send /settings again.'));
          return true;
        }
      }
      return await renderSettingsCallback(query, user, view, notice);
    } catch {
      await safeAnswerCallback(query.id, t('Не вдалося зберегти налаштування. Спробуйте ще раз.', 'Could not save the setting. Please try again.'));
      return true;
    }
  }

  async function sendSettings(chatId, user, userId) {
    user.id = String(userId == null ? (user.id || '') : userId);
    const sent = await sendTelegramMessage(chatId, settingsMessageText(user), {
      reply_markup: settingsKeyboard(user)
    });
    const messageId = sent && Number(sent.message_id);
    if (Number.isSafeInteger(messageId)) {
      try {
        await editTelegramRichMessage(
          chatId,
          messageId,
          settingsRichMessage(user),
          settingsMainReplyMarkup(user)
        );
      } catch {
        // Keep the compact text version and its keyboard if rich messages are unavailable.
      }
    }
  }
