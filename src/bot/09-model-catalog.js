const MODEL_CATALOG_PAGE_SIZE = 8;
const MODEL_CATALOG_SESSION_TTL = 5 * 60_000;
const MODEL_CATALOG_SEARCH_TTL = 5 * 60_000;
const MODEL_CATALOG_REQUEST_TIMEOUT_MS = 18_000;
const modelCatalogSessions = new Map();
const pendingModelCatalogSearches = new Map();

function modelCatalogKey(userId) {
  return String(userId);
}

function looksLikeApiKey(value) {
  const candidate = String(value || '').trim();
  if (!candidate || candidate.length > 2_048 || /\s/.test(candidate)) return false;
  return [
    /^sk-(?:or-v1-|ant-api\d+-|proj-)?[a-z0-9_-]{12,}$/i,
    /^gsk_[a-z0-9_-]{16,}$/i,
    /^AIza[a-z0-9_-]{20,}$/i,
    /^AQ\.[a-z0-9_-]{16,}$/i,
    /^xai-[a-z0-9_-]{16,}$/i,
    /^pplx-[a-z0-9_-]{16,}$/i,
    /^voyage-[a-z0-9_-]{16,}$/i
  ].some((pattern) => pattern.test(candidate));
}

function identifyApiKeyProviderId(value) {
  const candidate = String(value || '').trim();
  if (/^sk-or-v1-/i.test(candidate)) return 'openrouter';
  if (/^(?:AQ\.|AIza)/i.test(candidate)) return 'gemini';
  if (/^sk-ant-api\d+-/i.test(candidate)) return 'anthropic';
  if (/^gsk_/i.test(candidate)) return 'groq';
  if (/^xai-/i.test(candidate)) return 'xai';
  if (/^pplx-/i.test(candidate)) return 'perplexity';
  if (/^voyage-/i.test(candidate)) return 'voyage';
  return '';
}

function getModelCatalogSession(userId) {
  const key = modelCatalogKey(userId);
  const session = modelCatalogSessions.get(key);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    modelCatalogSessions.delete(key);
    return null;
  }
  session.expiresAt = Date.now() + MODEL_CATALOG_SESSION_TTL;
  return session;
}

function trimModelCatalogSessions() {
  for (const [key, value] of modelCatalogSessions) {
    if (!value || value.expiresAt <= Date.now()) modelCatalogSessions.delete(key);
  }
  while (modelCatalogSessions.size > 100) {
    modelCatalogSessions.delete(modelCatalogSessions.keys().next().value);
  }
  for (const [key, value] of pendingModelCatalogSearches) {
    if (!value || value.expiresAt <= Date.now()) pendingModelCatalogSearches.delete(key);
  }
  while (pendingModelCatalogSearches.size > 100) {
    pendingModelCatalogSearches.delete(pendingModelCatalogSearches.keys().next().value);
  }
}

function modelProviderFromSession(user, session) {
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  return profile && session && profile.id === session.providerId &&
    normalizeApiBase(profile.url) === session.providerUrl;
}

function normalizeSavedModelCatalogFilters(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const validSorts = ['popular', 'price', 'context', 'speed'];
  return {
    free: source.free === true,
    minContext: [0, 131072, 262144, 1000000].includes(Number(source.minContext))
      ? Number(source.minContext) : 0,
    image: source.image === true,
    file: source.file === true,
    audio: source.audio === true,
    reasoning: source.reasoning === true,
    tools: source.tools === true,
    sort: validSorts.includes(source.sort) ? source.sort : 'popular'
  };
}

function saveModelCatalogState(user, session) {
  const previous = user.modelCatalogState;
  const next = {
    providerId: String(session.providerId || ''),
    providerUrl: String(session.providerUrl || ''),
    chatId: Number(session.chatId),
    messageId: Number(session.messageId),
    query: String(session.query || '').slice(0, 100),
    page: Math.max(0, Math.min(999, Math.round(Number(session.page) || 0))),
    filters: normalizeSavedModelCatalogFilters(session.filters),
    selectedModelId: session.selected && typeof session.selected.id === 'string'
      ? session.selected.id.slice(0, 256) : '',
    manualOnly: session.manualOnly === true,
    expiresAt: Date.now() + MODEL_CATALOG_SESSION_TTL
  };
  user.modelCatalogState = next;
  try {
    store.save();
  } catch (error) {
    if (previous === undefined) delete user.modelCatalogState;
    else user.modelCatalogState = previous;
    throw error;
  }
  session.expiresAt = next.expiresAt;
  return next;
}

function clearModelCatalogState(user, clearPending = true, userId = user.id) {
  const previousState = user.modelCatalogState;
  const previousPending = user.pendingModelCatalogSearch;
  if (previousState !== undefined) delete user.modelCatalogState;
  if (clearPending && previousPending !== undefined) delete user.pendingModelCatalogSearch;
  const key = modelCatalogKey(userId);
  modelCatalogSessions.delete(key);
  if (clearPending) pendingModelCatalogSearches.delete(key);
  if (previousState === undefined && (!clearPending || previousPending === undefined)) return false;
  try {
    store.save();
  } catch (error) {
    if (previousState !== undefined) user.modelCatalogState = previousState;
    if (previousPending !== undefined) user.pendingModelCatalogSearch = previousPending;
    throw error;
  }
  return true;
}

async function restoreModelCatalogSession(user, message, userId = user.id, options = {}) {
  const saved = user && user.modelCatalogState;
  if (!saved || typeof saved !== 'object' || Number(saved.expiresAt) <= Date.now()) {
    if (saved) clearModelCatalogState(user, false, userId);
    return null;
  }
  const messageId = Number(message && message.message_id);
  const chatId = Number(message && message.chat && message.chat.id);
  if (!Number.isSafeInteger(messageId) || !Number.isSafeInteger(chatId) ||
      messageId !== Number(saved.messageId) || chatId !== Number(saved.chatId)) return null;

  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  if (!profile || profile.id !== saved.providerId ||
      normalizeApiBase(profile.url) !== saved.providerUrl) return null;

  const filters = normalizeSavedModelCatalogFilters(saved.filters);
  const manualOnly = saved.manualOnly === true || profile.modelsEndpoint === false;
  let models = [];
  const skipFetch = options && options.skipFetch === true;
  if (!manualOnly && !skipFetch) {
    const result = await fetchModelCatalogForUser(user, String(saved.query || '').slice(0, 100), filters.sort);
    models = result.models;
  }
  const session = {
    providerId: profile.id,
    providerUrl: normalizeApiBase(profile.url),
    chatId,
    messageId,
    models,
    visibleModels: [],
    query: String(saved.query || '').slice(0, 100),
    page: Math.max(0, Math.min(999, Math.round(Number(saved.page) || 0))),
    filters,
    selected: null,
    manualOnly,
    expiresAt: Date.now() + MODEL_CATALOG_SESSION_TTL
  };
  if (!skipFetch && saved.selectedModelId && typeof saved.selectedModelId === 'string') {
    const fallback = models.find((item) => item.id === saved.selectedModelId) ||
      MODEL_CATALOG.normalizeModel({ id: saved.selectedModelId }, profile.id);
    session.selected = await fetchModelDetailsForUser(user, saved.selectedModelId, fallback);
  }
  prepareModelCatalogView(session);
  modelCatalogSessions.set(modelCatalogKey(userId), session);
  trimModelCatalogSessions();
  saveModelCatalogState(user, session);
  return session;
}

function prepareModelCatalogView(session) {
  const source = Array.isArray(session.models) ? session.models : [];
  const filtered = MODEL_CATALOG.filterModels(source, {
    query: session.query,
    free: session.filters.free,
    minContext: session.filters.minContext,
    image: session.filters.image,
    file: session.filters.file,
    audio: session.filters.audio,
    reasoning: session.filters.reasoning,
    tools: session.filters.tools
  });
  session.visibleModels = MODEL_CATALOG.sortModels(filtered, session.filters.sort);
  const maxPage = Math.max(0, Math.ceil(session.visibleModels.length / MODEL_CATALOG_PAGE_SIZE) - 1);
  session.page = Math.max(0, Math.min(maxPage, Number(session.page) || 0));
  return session.visibleModels;
}

function modelCatalogButton(text, callbackData, style) {
  const button = { text: String(text).slice(0, 48), callback_data: callbackData };
  if (style) button.style = style;
  return button;
}

function modelCatalogBlocksParagraph(text) {
  return { type: 'paragraph', text: String(text || '') };
}

function modelCatalogBlocksHeading(text, size = 2) {
  return { type: 'heading', text: String(text || ''), size };
}

function modelCatalogBlocksButtons(buttons, align = 'center') {
  return { type: 'buttons', buttons: buttons.slice(0, 8), align };
}

function modelCatalogRich(blocks) {
  return { blocks };
}

function modelCatalogHomeRich(session, user) {
  const t = (uk, en) => uiText(user, uk, en);
  const models = prepareModelCatalogView(session);
  const providerLabel = currentProviderName(user);
  const popularLabel = session.providerId === 'openrouter' ? t('Популярні моделі', 'Popular models') : t('Моделі постачальника', 'Provider models');
  const blocks = [
    modelCatalogBlocksHeading(t('Вибір ШІ', 'Choose an AI model'), 1),
    modelCatalogBlocksParagraph(t('Постачальник: ', 'Provider: ') + providerLabel),
    modelCatalogBlocksButtons([
      modelCatalogButton(t('Пошук', 'Search'), 'mc:search', 'primary'),
      modelCatalogButton(t('Фільтри', 'Filters'), 'mc:filters')
    ]),
    modelCatalogBlocksHeading(popularLabel, 2)
  ];
  const popular = models.slice(0, 4);
  if (!popular.length) {
    blocks.push(modelCatalogBlocksParagraph(session.query
      ? t('За цим запитом нічого не знайдено.', 'No models matched this search.')
      : t('Постачальник не повернув список моделей. Спробуйте пошук або введіть ID вручну.', 'The provider returned no model list. Try searching or enter a model ID manually.')));
  } else {
    for (let index = 0; index < popular.length; index += 2) {
      blocks.push(modelCatalogBlocksButtons(popular.slice(index, index + 2).map((model) => {
        const absoluteIndex = popular.indexOf(model);
        const marker = model.id === currentUserModel(user) ? '✓ ' : '';
        return modelCatalogButton(marker + (model.name || model.id), 'mc:model:' + absoluteIndex);
      })));
    }
  }
  if (session.query) {
    blocks.push(modelCatalogBlocksParagraph(t('Пошук: ', 'Search: ') + session.query));
    blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton(t('Усі результати', 'All results') + ' (' + models.length + ')', 'mc:all'),
      modelCatalogButton(t('Очистити пошук', 'Clear search'), 'mc:clear-search')
    ]));
  } else {
    blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton(t('Усі моделі', 'All models') + ' (' + models.length + ')', 'mc:all')
    ]));
  }
  if (session.filters.free || session.filters.minContext || session.filters.image ||
      session.filters.file || session.filters.audio || session.filters.reasoning || session.filters.tools) {
    blocks.push(modelCatalogBlocksParagraph(t('Фільтри активні. Знайдено моделей: ', 'Filters are active. Models found: ') + models.length + '.'));
  }
  blocks.push(modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Налаштування', 'Settings'), 'tn:back')]));
  blocks.push({ type: 'footer', text: t(
    'Дані отримано через API вибраного постачальника. Відомості можуть відрізнятися залежно від сервісу.',
    'Data is provided by the selected provider API. Details may vary by service.'
  ) });
  return modelCatalogRich(blocks);
}

function modelCatalogResultsRich(session, user) {
  const t = (uk, en) => uiText(user, uk, en);
  const models = prepareModelCatalogView(session);
  const start = session.page * MODEL_CATALOG_PAGE_SIZE;
  const visible = models.slice(start, start + MODEL_CATALOG_PAGE_SIZE);
  const maxPage = Math.max(1, Math.ceil(models.length / MODEL_CATALOG_PAGE_SIZE));
  const blocks = [
    modelCatalogBlocksHeading(t('Моделі', 'Models'), 1),
    modelCatalogBlocksParagraph(t('Постачальник: ', 'Provider: ') + currentProviderName(user) +
      ' · ' + t('Знайдено: ', 'Found: ') + models.length + (session.query ? ' · ' + t('Пошук: ', 'Search: ') + session.query : ''))
  ];
  if (!visible.length) {
    blocks.push(modelCatalogBlocksParagraph(t('Немає моделей, що відповідають вибраним умовам.', 'No models match the selected filters.')));
  } else {
    for (let index = 0; index < visible.length; index += 2) {
      blocks.push(modelCatalogBlocksButtons(visible.slice(index, index + 2).map((model) => {
        const absoluteIndex = start + index + visible.slice(index, index + 2).indexOf(model);
        const marker = model.id === currentUserModel(user) ? '✓ ' : '';
        return modelCatalogButton(marker + (model.name || model.id), 'mc:model:' + absoluteIndex);
      })));
    }
  }
  const navigation = [];
  if (session.page > 0) navigation.push(modelCatalogButton('← ' + t('Назад', 'Previous'), 'mc:page:' + (session.page - 1)));
  navigation.push(modelCatalogButton((session.page + 1) + ' / ' + maxPage, 'mc:filters'));
  if (session.page + 1 < maxPage) navigation.push(modelCatalogButton(t('Далі', 'Next') + ' →', 'mc:page:' + (session.page + 1)));
  if (navigation.length) blocks.push(modelCatalogBlocksButtons(navigation));
  blocks.push(modelCatalogBlocksButtons([
    modelCatalogButton(t('Пошук', 'Search'), 'mc:search'),
    modelCatalogButton(t('Фільтри', 'Filters'), 'mc:filters'),
    modelCatalogButton(t('На початок', 'Home'), 'mc:home')
  ]));
  blocks.push(modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Налаштування', 'Settings'), 'tn:back')]));
  return modelCatalogRich(blocks);
}

function modelCatalogFiltersRich(session, user) {
  const t = (uk, en) => uiText(user, uk, en);
  const f = session.filters;
  const tick = (active) => active ? '✓ ' : '';
  const blocks = [
    modelCatalogBlocksHeading(t('Фільтри моделей', 'Model filters'), 1),
    modelCatalogBlocksParagraph(t(
      'Можна ввімкнути кілька фільтрів одночасно. Невідомі характеристики не вважаються підтвердженими.',
      'You can enable multiple filters at once. Unknown capabilities are not treated as confirmed.'
    )),
    modelCatalogBlocksButtons([
      modelCatalogButton(tick(f.free) + t('Безкоштовні', 'Free'), 'mc:toggle:free', f.free ? 'success' : undefined),
      modelCatalogButton(tick(f.image) + t('Зображення', 'Images'), 'mc:toggle:image', f.image ? 'success' : undefined)
    ]),
    modelCatalogBlocksButtons([
      modelCatalogButton(tick(f.file) + t('Файли', 'Files'), 'mc:toggle:file', f.file ? 'success' : undefined),
      modelCatalogButton(tick(f.audio) + t('Аудіо', 'Audio'), 'mc:toggle:audio', f.audio ? 'success' : undefined)
    ]),
    modelCatalogBlocksButtons([
      modelCatalogButton(tick(f.reasoning) + t('Міркування', 'Reasoning'), 'mc:toggle:reasoning', f.reasoning ? 'success' : undefined),
      modelCatalogButton(tick(f.tools) + t('Інструменти', 'Tools'), 'mc:toggle:tools', f.tools ? 'success' : undefined)
    ]),
    modelCatalogBlocksHeading(t('Мінімальний контекст', 'Minimum context'), 2),
    modelCatalogBlocksButtons([
      modelCatalogButton((f.minContext === 131072 ? '✓ ' : '') + '128K+', 'mc:context:131072', f.minContext === 131072 ? 'success' : undefined),
      modelCatalogButton((f.minContext === 262144 ? '✓ ' : '') + '256K+', 'mc:context:262144', f.minContext === 262144 ? 'success' : undefined),
      modelCatalogButton((f.minContext === 1000000 ? '✓ ' : '') + '1M+', 'mc:context:1000000', f.minContext === 1000000 ? 'success' : undefined)
    ]),
    modelCatalogBlocksHeading(t('Сортування', 'Sorting'), 2),
    modelCatalogBlocksButtons([
      modelCatalogButton((f.sort === 'popular' ? '✓ ' : '') +
        (session.providerId === 'openrouter' ? t('Популярність', 'Popularity') : t('Порядок API', 'API order')), 'mc:sort:popular'),
      modelCatalogButton((f.sort === 'price' ? '✓ ' : '') + t('Ціна', 'Price'), 'mc:sort:price')
    ]),
    modelCatalogBlocksButtons([
      modelCatalogButton((f.sort === 'context' ? '✓ ' : '') + t('Контекст', 'Context'), 'mc:sort:context'),
      modelCatalogButton((f.sort === 'speed' ? '✓ ' : '') + t('Швидкість', 'Speed'), 'mc:sort:speed')
    ]),
    modelCatalogBlocksButtons([
      modelCatalogButton(t('Скинути фільтри', 'Reset filters'), 'mc:reset-filters'),
      modelCatalogButton(t('Показати результати', 'Show results'), 'mc:all', 'primary')
    ]),
    modelCatalogBlocksButtons([
      modelCatalogButton('← ' + t('Назад до каталогу', 'Back to catalogue'), 'mc:home'),
      modelCatalogButton(t('Налаштування', 'Settings'), 'tn:back')
    ])
  ];
  return modelCatalogRich(blocks);
}

function modelCatalogCardRich(model, user, selected = false, note = '') {
  const t = (uk, en) => uiText(user, uk, en);
  const tags = MODEL_CATALOG.getTags(model);
  const input = MODEL_CATALOG.formatPricePerMillion(model.promptPrice);
  const output = MODEL_CATALOG.formatPricePerMillion(model.completionPrice);
  const priceText = model.promptPrice !== null && model.completionPrice !== null
    ? input + ' ' + t('вхід', 'input') + ' · ' + output + ' ' + t('вихід', 'output')
    : t('Немає даних', 'No data');
  const modalities = model.inputModalities.length
    ? model.inputModalities.map((item) => ({
      text: ({ text: t('Текст', 'Text'), image: t('Зображення', 'Images'), audio: t('Аудіо', 'Audio'), file: t('Файли', 'Files'), video: t('Відео', 'Video') })[item] || item
    }).text).join(', ')
    : t('Немає офіційних даних', 'No official data');
  const capabilities = [
    modalities,
    model.supportsReasoning ? t('Міркування', 'Reasoning') : '',
    model.supportsTools ? t('Інструменти', 'Tools') : ''
  ].filter(Boolean).join(', ') || t('Немає офіційних даних', 'No official data');
  const speed = Number.isFinite(model.throughput) && model.throughput > 0
    ? Math.round(model.throughput).toLocaleString(user.language === 'en' ? 'en-US' : 'uk-UA') + t(' токенів/с', ' tokens/s')
    : t('Не виміряно', 'Not measured');
  const blocks = [
    modelCatalogBlocksHeading(model.name || model.id, 1),
    modelCatalogBlocksParagraph(model.description || t('Постачальник API не надав опис.', 'The API provider did not supply a description.')),
    { type: 'table', is_compact: true, cells: [
      [
        { text: t('Контекст\n', 'Context\n') + MODEL_CATALOG.formatTokens(model.contextLength) + '\n' + t('токенів', 'tokens') },
        { text: t('Вартість\n', 'Cost\n') + priceText + '\n' + t('за 1 млн токенів', 'per 1M tokens') }
      ],
      [
        { text: t('Швидкість\n', 'Speed\n') + speed },
        { text: t('Можливості\n', 'Capabilities\n') + capabilities }
      ]
    ] },
    { type: 'divider' },
    modelCatalogBlocksHeading(t('Позначки', 'Tags'), 2),
    modelCatalogBlocksParagraph(tags.length ? tags.join(' · ') : t('Немає підтверджених позначок', 'No verified tags')),
    { type: 'footer', text: t('Джерело: API ', 'Source: API ') + currentProviderName(user) + ' · ' + t('Перевірено: ', 'Checked: ') + new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC' }
  ];
  if (note) blocks.push(modelCatalogBlocksParagraph(note));
  if (selected) {
    blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton('✓ ' + t('Модель вибрано', 'Model selected'), 'mc:choose', 'success'),
      modelCatalogButton('← ' + t('Повернутися до каталогу', 'Back to catalogue'), 'mc:home')
    ]));
  } else {
    blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton(t('Вибрати модель', 'Select model'), 'mc:choose', 'success'),
      modelCatalogButton('← ' + t('Назад до моделей', 'Back to models'), 'mc:all')
    ]));
  }
  blocks.push(modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Налаштування', 'Settings'), 'tn:back')]));
  return modelCatalogRich(blocks);
}

async function fetchModelCatalogForUser(user, query = '', sort = 'popular') {
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  if (!profile.url) throw new Error('Адрес API-провайдера не настроен.');
  if (profile.modelsEndpoint === false) {
    throw new Error('Этот провайдер не предоставляет список моделей через API. Можно ввести ID модели вручную.');
  }
  const openRouterSort = ({
    popular: 'most-popular',
    price: 'pricing-low-to-high',
    context: 'context-high-to-low',
    speed: 'throughput-high-to-low'
  })[sort] || 'most-popular';
  const options = profile.id === 'openrouter' ? { query, sort: openRouterSort } : {};
  const request = PROVIDER_ADAPTERS.modelsRequest(profile, user.apiKey, false, options);
  const response = await fetchImpl(request.url, {
    method: 'GET',
    headers: request.headers,
    signal: AbortSignal.timeout(MODEL_CATALOG_REQUEST_TIMEOUT_MS)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(providerErrorSummary(response.status, extractProviderErrorMessage(payload)));
    error.status = Number(response.status) || 502;
    throw error;
  }
  const records = PROVIDER_ADAPTERS.extractModelRecords(profile, payload);
  const models = records.slice(0, 5_000)
    .map((raw) => MODEL_CATALOG.normalizeModel(raw, profile.id))
    .filter(Boolean);
  if (query && profile.id !== 'openrouter') {
    const needle = query.toLocaleLowerCase();
    return {
      profile,
      models: models.filter((model) =>
        (model.id + ' ' + model.name + ' ' + model.description).toLocaleLowerCase().includes(needle))
    };
  }
  return { profile, models };
}

async function fetchModelDetailsForUser(user, selectedModel, fallbackRecord) {
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  if (profile.id === 'openrouter') {
    try {
      const request = PROVIDER_ADAPTERS.modelDetailsRequest(profile, user.apiKey, selectedModel, false);
      const response = await fetchImpl(request.url, {
        method: 'GET',
        headers: request.headers,
        signal: AbortSignal.timeout(MODEL_CATALOG_REQUEST_TIMEOUT_MS)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(providerErrorSummary(response.status, extractProviderErrorMessage(payload)));
      }
      const raw = payload && payload.data && typeof payload.data === 'object' ? payload.data : payload;
      const normalized = MODEL_CATALOG.normalizeModel(raw, profile.id);
      if (normalized) return normalized;
    } catch (error) {
      if (!fallbackRecord) throw error;
      return fallbackRecord;
    }
  } else {
    try {
      const result = await fetchModelCatalogForUser(user, '');
      const found = result.models.find((item) => item.id === selectedModel);
      if (found) return found;
    } catch (error) {
      if (!fallbackRecord) throw error;
    }
  }
  return fallbackRecord || MODEL_CATALOG.normalizeModel({ id: selectedModel }, profile.id);
}

function newModelCatalogSession(user, chatId, messageId, models, query = '') {
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  const session = {
    providerId: profile.id,
    providerUrl: normalizeApiBase(profile.url),
    chatId,
    messageId,
    models: Array.isArray(models) ? models : [],
    visibleModels: [],
    query: String(query || '').slice(0, 100),
    page: 0,
    filters: {
      free: false, minContext: 0, image: false, file: false, audio: false,
      reasoning: false, tools: false, sort: 'popular'
    },
    selected: null,
    expiresAt: Date.now() + MODEL_CATALOG_SESSION_TTL
  };
  modelCatalogSessions.set(modelCatalogKey(user.id), session);
  trimModelCatalogSessions();
  prepareModelCatalogView(session);
  return session;
}

async function editModelCatalogMessage(session, richMessage) {
  if (!session || !Number.isSafeInteger(Number(session.messageId))) {
    throw new Error('Сообщение каталога недоступно. Откройте выбор модели заново.');
  }
  return editTelegramRichMessage(session.chatId, session.messageId, richMessage, { inline_keyboard: [] });
}

async function showModelCatalogError(query, error, user) {
  const message = query && query.message;
  const text = 'Не удалось загрузить каталог моделей.\nПричина: ' +
    sanitizeProviderError(error && error.message || 'Неизвестная ошибка') +
    '\n\nМожно повторить попытку.';
  if (message && message.chat) {
    try {
      await editTelegramMessage(message.chat.id, message.message_id, text, {
        inline_keyboard: [[{ text: '↻ Повторить', callback_data: 'tn:model' }],
          [{ text: '← Назад', callback_data: 'tn:back' }]]
      });
      return;
    } catch {}
  }
  await safeAnswerCallback(query.id, text.slice(0, 180));
}

async function openModelCatalog(query, user) {
  pendingTimeoutInput.delete(modelCatalogKey(user.id));
  if (Object.prototype.hasOwnProperty.call(user, 'pendingSystemPromptInput')) {
    const previousPrompt = user.pendingSystemPromptInput;
    delete user.pendingSystemPromptInput;
    try { store.save(); } catch (error) {
      user.pendingSystemPromptInput = previousPrompt;
      throw error;
    }
  }
  clearModelCatalogState(user, true);
  await safeAnswerCallback(query.id, 'Загружаю модели…');
  const message = query && query.message;
  if (!message || !message.chat) return false;
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  if (!profile) {
    await editTelegramMessage(message.chat.id, message.message_id,
      'Не удалось определить API-провайдера. Откройте настройки и выберите его ещё раз.',
      { inline_keyboard: [[{ text: '← Назад', callback_data: 'tn:back' }]] });
    return true;
  }
  if (profile.modelsEndpoint === false) {
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), [], '');
    session.manualOnly = true;
    saveModelCatalogState(user, session);
    const rich = modelCatalogRich([
      modelCatalogBlocksHeading('Выбор ИИ', 1),
      modelCatalogBlocksParagraph('Этот провайдер не публикует список моделей через совместимый API. Можно ввести ID модели вручную.'),
      modelCatalogBlocksButtons([modelCatalogButton('Ввести ID модели', 'mc:manual', 'primary')]),
      modelCatalogBlocksButtons([modelCatalogButton('← Назад', 'tn:back')])
    ]);
    await editModelCatalogMessage(session, rich);
    return true;
  }
  if (!user.apiKey) {
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), [], '');
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogRich([
      modelCatalogBlocksHeading('Выбор ИИ', 1),
      modelCatalogBlocksParagraph('Для загрузки списка моделей нужен API-ключ провайдера. Его можно безопасно добавить прямо здесь.'),
      modelCatalogBlocksButtons([modelCatalogButton('Добавить API-ключ', 'mc:key', 'primary')]),
      modelCatalogBlocksButtons([modelCatalogButton('Ввести ID модели вручную', 'mc:manual')]),
      modelCatalogBlocksButtons([modelCatalogButton('← Назад к настройкам', 'tn:back')])
    ]));
    return true;
  }
  try {
    await editTelegramMessage(message.chat.id, message.message_id, 'Получаю каталог от ' + currentProviderName(user) + '…',
      { inline_keyboard: [] });
    const result = await fetchModelCatalogForUser(user, '');
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), result.models, '');
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
    return true;
  } catch (error) {
    await showModelCatalogError(query, error, user);
    return true;
  }
}

async function requestModelCatalogSearch(message, user, session, mode = 'search', promptOverride = '') {
  saveModelCatalogState(user, session);
  const selectedProviderLabel = currentProviderName(user) + ' (' + settingsApiEndpointLabel(user) + ')';
  const promptText = promptOverride || (
    mode === 'manual'
      ? 'Отправьте ID модели одним сообщением. Для отмены используйте /cancel.'
      : mode === 'key'
        ? 'Отправьте API-ключ для выбранного провайдера: ' + selectedProviderLabel +
          '. Перед отправкой проверьте, что ключ выпущен именно этим сервисом. Сообщение с ключом будет удалено после получения. Для отмены используйте /cancel.'
        : 'Отправьте название или ID модели для поиска. Для отмены используйте /cancel.'
  );
  const prompt = await sendTelegramMessage(message.chat.id, promptText, {
    reply_markup: {
      force_reply: true,
      input_field_placeholder: mode === 'key' ? 'API-ключ' : mode === 'manual' ? 'ID модели' : 'Название или ID модели'
    }
  });
  const pending = {
    mode,
    chatId: Number(message.chat.id),
    promptMessageId: Number(prompt && prompt.message_id),
    menuMessageId: Number(session.messageId),
    createdAt: Date.now(),
    expiresAt: Date.now() + MODEL_CATALOG_SEARCH_TTL
  };
  if (!Number.isSafeInteger(pending.promptMessageId)) {
    throw new Error('Telegram не вернул ID сообщения для поиска.');
  }
  const previous = user.pendingModelCatalogSearch;
  user.pendingModelCatalogSearch = pending;
  try {
    store.save();
  } catch (error) {
    if (previous === undefined) delete user.pendingModelCatalogSearch;
    else user.pendingModelCatalogSearch = previous;
    throw error;
  }
  pendingModelCatalogSearches.set(modelCatalogKey(user.id), pending);
  trimModelCatalogSessions();
}

function selectCatalogModel(user, modelId) {
  const previousModel = user.model;
  const previousExplicit = user.modelExplicit;
  const chat = activeChat(user);
  const previousChatModel = chat && chat.model;
  user.model = modelId;
  user.modelExplicit = true;
  if (chat) {
    chat.model = modelId;
    chat.updatedAt = Date.now();
  }
  try {
    store.save();
  } catch (error) {
    user.model = previousModel;
    user.modelExplicit = previousExplicit;
    if (chat) chat.model = previousChatModel;
    throw error;
  }
}

async function handlePendingModelCatalogReply(message, user, text) {
  const userId = message && message.from && message.from.id;
  const key = modelCatalogKey(userId);
  const pending = pendingModelCatalogSearches.get(key) || user.pendingModelCatalogSearch;
  if (!pending || Number(pending.chatId) !== Number(message.chat.id)) return false;
  const replyId = message && message.reply_to_message && Number(message.reply_to_message.message_id);
  if (!replyId || replyId !== Number(pending.promptMessageId)) return false;

  pendingModelCatalogSearches.delete(key);
  const previousPending = user.pendingModelCatalogSearch;
  delete user.pendingModelCatalogSearch;
  try {
    store.save();
  } catch (error) {
    user.pendingModelCatalogSearch = previousPending;
    pendingModelCatalogSearches.set(key, pending);
    throw error;
  }
  if (pending.expiresAt <= Date.now()) {
    await sendText(message.chat.id, 'Поиск устарел. Откройте /settings и нажмите «Модель» ещё раз.');
    return true;
  }
  let session = getModelCatalogSession(userId);
  if (!session || Number(session.messageId) !== Number(pending.menuMessageId) ||
      !modelProviderFromSession(user, session)) {
    session = await restoreModelCatalogSession(user, {
      message_id: Number(pending.menuMessageId),
      chat: { id: Number(pending.chatId) }
    }, userId, { skipFetch: pending.mode === 'key' });
  }
  if (!session || Number(session.messageId) !== Number(pending.menuMessageId) ||
      !modelProviderFromSession(user, session)) {
    await sendText(message.chat.id, 'Каталог устарел. Откройте выбор модели заново.');
    return true;
  }

  if (pending.mode === 'key') {
    try {
      await deleteTelegramMessage(message.chat.id, message.message_id);
    } catch {
      await sendText(message.chat.id,
        'Telegram не подтвердил удаление сообщения с ключом. Я не сохраняю его. Добавьте ключ через Mini App и повторите открытие каталога.');
      return true;
    }

    const apiKey = String(text || '').trim();
    if (!apiKey || apiKey.length > 2_048 || /\s/.test(apiKey)) {
      await sendText(message.chat.id, 'Ключ должен быть одной строкой длиной до 2048 символов. Нажмите «Добавить ключ» и повторите ввод.');
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading('Нужен API-ключ', 1),
        modelCatalogBlocksParagraph('Без ключа провайдер не разрешает загружать каталог. Введите ключ через кнопку ниже.'),
        modelCatalogBlocksButtons([modelCatalogButton('Добавить ключ', 'mc:key', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← Назад', 'tn:back')])
      ]));
      return true;
    }

    const inferredProviderId = identifyApiKeyProviderId(apiKey);
    const selectedProfile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
    if (inferredProviderId && selectedProfile && inferredProviderId !== selectedProfile.id) {
      const inferredProvider = findProviderById(inferredProviderId);
      await sendText(message.chat.id,
        'Ключ по формату похож на ключ ' + (inferredProvider ? inferredProvider.name : inferredProviderId) +
        ', но в настройках выбран ' + currentProviderName(user) +
        '. Ключ не сохранён и не отправлен. Сначала переключите провайдера в настройках.');
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading('Выбран другой провайдер', 1),
        modelCatalogBlocksParagraph(
          'Полученный ключ похож на ключ ' + (inferredProvider ? inferredProvider.name : inferredProviderId) +
          ', а сейчас выбран ' + currentProviderName(user) + '. Для безопасности ключ не сохранялся.'
        ),
        modelCatalogBlocksButtons([modelCatalogButton('🔌 Выбрать провайдера', 'tn:providers:0', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← Назад', 'tn:back')])
      ]));
      return true;
    }

    const previousKey = user.apiKey;
    user.apiKey = apiKey;
    try {
      store.save();
    } catch (error) {
      user.apiKey = previousKey;
      await sendText(message.chat.id, 'Не удалось безопасно сохранить ключ. Повторите ввод.');
      return true;
    }

    let result;
    try {
      result = await fetchModelCatalogForUser(user, '', session.filters.sort);
    } catch (error) {
      const status = Number(error && error.status) || 0;
      const reasonText = String(error && error.message || '');
      const authRejected = status === 401 ||
        /incorrect api key|invalid api key|api[_ ]key[_ ]invalid|api key is invalid|unauthenticated/i.test(reasonText);

      if (authRejected) {
        user.apiKey = previousKey;
        try { store.save(); } catch {}
        const reason = sanitizeProviderError(reasonText || 'Провайдер отклонил API-ключ.');
        await editModelCatalogMessage(session, modelCatalogRich([
          modelCatalogBlocksHeading('Не удалось проверить ключ', 1),
          modelCatalogBlocksParagraph(reason),
          modelCatalogBlocksParagraph('Провайдер отклонил ключ. Проверьте его и повторите ввод. Сообщение с ключом уже удалено.'),
          modelCatalogBlocksButtons([modelCatalogButton('Добавить ключ ещё раз', 'mc:key', 'primary')]),
          modelCatalogBlocksButtons([modelCatalogButton('← Назад', 'tn:back')])
        ]));
        return true;
      }

      // A temporary or unsupported /models endpoint is not proof that the
      // credential cannot call chat completions. Keep the encrypted key and
      // let the user choose a model manually, then verify it with /test.
      session.models = [];
      session.query = '';
      session.page = 0;
      session.selected = null;
      session.manualOnly = true;
      saveModelCatalogState(user, session);
      const statusNote = status ? ' HTTP ' + status + '.' : '';
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading('Ключ сохранён', 1),
        modelCatalogBlocksParagraph(
          'Ключ сохранён для ' + currentProviderName(user) +
          ', но каталог моделей сейчас недоступен.' + statusNote
        ),
        modelCatalogBlocksParagraph(
          'Это не подтверждает ошибку ключа. Введите ID модели вручную, затем выполните /test для проверки реального запроса.'
        ),
        modelCatalogBlocksButtons([modelCatalogButton('Ввести ID модели', 'mc:manual', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← Назад', 'tn:back')])
      ]));
      return true;
    }

    session.models = result.models;
    session.query = '';
    session.page = 0;
    session.selected = null;
    session.manualOnly = false;
    prepareModelCatalogView(session);
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
    return true;
  }

  if (pending.mode === 'manual') {
    const modelId = String(text || '').trim();
    if (looksLikeApiKey(modelId)) {
      try {
        await deleteTelegramMessage(message.chat.id, message.message_id);
      } catch {
        await sendText(message.chat.id,
          'Похоже, вы отправили API-ключ, а не ID модели. Telegram не подтвердил удаление сообщения, поэтому я не буду обрабатывать или сохранять его. Удалите сообщение вручную и повторите ввод через кнопку «Ввести ID модели вручную».');
        return true;
      }

      await requestModelCatalogSearch(
        message,
        user,
        session,
        'manual',
        'Похоже, вы отправили API-ключ, а не ID модели. Мне нужен именно ID модели (обычно в формате provider/model). API-ключ используется отдельно для подключения к провайдеру. Отправьте ID модели ответом на это сообщение.'
      );
      return true;
    }

    if (!modelId || modelId.length > 256 || /\s/.test(modelId)) {
      await sendText(message.chat.id, 'ID модели должен быть одной строкой без пробелов. Повторите ввод через кнопку каталога.');
      return true;
    }
    try {
      const fallback = MODEL_CATALOG.normalizeModel({ id: modelId }, session.providerId);
      session.selected = await fetchModelDetailsForUser(user, modelId, fallback);
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogCardRich(session.selected, user, false));
    } catch (error) {
      await sendText(message.chat.id, 'Не удалось получить данные модели: ' +
        sanitizeProviderError(error && error.message || 'ошибка API'));
    }
    return true;
  }

  const query = String(text || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
  if (!query) {
    await sendText(message.chat.id, 'Пустой поисковый запрос. Нажмите «Поиск» и введите название модели.');
    return true;
  }
  try {
    const result = await fetchModelCatalogForUser(user, query, session.filters.sort);
    session.models = result.models;
    session.query = query;
    session.page = 0;
    session.selected = null;
    prepareModelCatalogView(session);
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogResultsRich(session, user));
  } catch (error) {
    await sendText(message.chat.id, 'Не удалось выполнить поиск: ' +
      sanitizeProviderError(error && error.message || 'ошибка API'));
  }
  return true;
}

async function handleModelCatalogCallback(query, user, data) {
  const message = query && query.message;
  if (!message || !message.chat || !Number.isSafeInteger(Number(message.message_id))) {
    await safeAnswerCallback(query.id, 'Сообщение каталога недоступно. Откройте выбор модели заново.');
    return true;
  }

  // Confirm the click immediately; restoring a sleeping server may need a provider request.
  await safeAnswerCallback(query.id, 'Открываю каталог…');
  let session = getModelCatalogSession(user.id);
  if (!session || Number(session.messageId) !== Number(message.message_id) ||
      Number(session.chatId) !== Number(message.chat.id) || !modelProviderFromSession(user, session)) {
    try {
      session = await restoreModelCatalogSession(user, message, user.id, {
        skipFetch: data === 'mc:key'
      });
    } catch (error) {
      await showModelCatalogError(query, error, user);
      return true;
    }
  }
  if (!session || Number(session.messageId) !== Number(message.message_id) ||
      Number(session.chatId) !== Number(message.chat.id) || !modelProviderFromSession(user, session)) {
    await editTelegramMessage(message.chat.id, message.message_id,
      'Каталог устарел. Откройте «Модель» в настройках ещё раз.',
      { inline_keyboard: [[{ text: '↻ Открыть каталог', callback_data: 'tn:model' }]] });
    return true;
  }

  try {
    if (data === 'mc:search' || data === 'mc:manual' || data === 'mc:key') {
      const mode = data === 'mc:key' ? 'key' : (data === 'mc:manual' ? 'manual' : 'search');
      await requestModelCatalogSearch(message, user, session, mode);
      return true;
    }
    if (data === 'mc:filters') {
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
      return true;
    }
    if (data === 'mc:home' || data === 'mc:clear-search') {
      if (data === 'mc:clear-search') {
        session.query = '';
        const result = await fetchModelCatalogForUser(user, '', session.filters.sort);
        session.models = result.models;
      }
      session.page = 0;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
      return true;
    }
    if (data === 'mc:all') {
      session.page = 0;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogResultsRich(session, user));
      return true;
    }

    const pageMatch = data.match(/^mc:page:(\d{1,3})$/);
    if (pageMatch) {
      session.page = Number(pageMatch[1]);
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogResultsRich(session, user));
      return true;
    }
    const toggleMatch = data.match(/^mc:toggle:(free|image|file|audio|reasoning|tools)$/);
    if (toggleMatch) {
      const key = toggleMatch[1];
      session.filters[key] = !session.filters[key];
      session.page = 0;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
      return true;
    }
    const contextMatch = data.match(/^mc:context:(0|131072|262144|1000000)$/);
    if (contextMatch) {
      const value = Number(contextMatch[1]);
      session.filters.minContext = session.filters.minContext === value ? 0 : value;
      session.page = 0;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
      return true;
    }
    const sortMatch = data.match(/^mc:sort:(popular|price|context|speed)$/);
    if (sortMatch) {
      session.filters.sort = sortMatch[1];
      session.page = 0;
      if (session.providerId === 'openrouter') {
        await editModelCatalogMessage(session, modelCatalogRich([
          modelCatalogBlocksHeading('Обновляю порядок моделей…', 1),
          modelCatalogBlocksParagraph('Запрашиваю каталог у OpenRouter.')
        ]));
        const result = await fetchModelCatalogForUser(user, session.query, session.filters.sort);
        session.models = result.models;
      }
      prepareModelCatalogView(session);
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
      return true;
    }
    if (data === 'mc:reset-filters') {
      session.filters = {
        free: false, minContext: 0, image: false, file: false, audio: false,
        reasoning: false, tools: false, sort: 'popular'
      };
      session.page = 0;
      const result = await fetchModelCatalogForUser(user, session.query, 'popular');
      session.models = result.models;
      prepareModelCatalogView(session);
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
      return true;
    }
    const modelMatch = data.match(/^mc:model:(\d{1,4})$/);
    if (modelMatch) {
      const index = Number(modelMatch[1]);
      const models = prepareModelCatalogView(session);
      const chosen = models[index];
      if (!chosen) {
        await safeAnswerCallback(query.id, 'Эта модель больше не находится в списке. Обновите каталог.');
        return true;
      }
      session.selected = chosen;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading('Получаю информацию о модели…', 1),
        modelCatalogBlocksParagraph(chosen.name || chosen.id),
        modelCatalogBlocksParagraph('Запрашиваю подробности у API ' + currentProviderName(user) + '.')
      ]));
      const details = await fetchModelDetailsForUser(user, chosen.id, chosen);
      session.selected = details;
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogCardRich(details, user, false));
      return true;
    }
    if (data === 'mc:choose') {
      if (!session.selected || !session.selected.id) {
        await safeAnswerCallback(query.id, 'Сначала откройте карточку модели.');
        return true;
      }
      selectCatalogModel(user, session.selected.id);
      saveModelCatalogState(user, session);
      await editModelCatalogMessage(session, modelCatalogCardRich(session.selected, user, true,
        'Модель установлена для текущего чата.'));
      return true;
    }
    await safeAnswerCallback(query.id, 'Эта кнопка устарела. Откройте каталог заново.');
    return true;
  } catch (error) {
    const safe = sanitizeProviderError(error && error.message || 'Ошибка каталога');
    try {
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading('Не удалось выполнить действие', 1),
        modelCatalogBlocksParagraph(safe),
        modelCatalogBlocksButtons([
          modelCatalogButton('Повторить', 'mc:home', 'primary'),
          modelCatalogButton('Фильтры', 'mc:filters')
        ])
      ]));
    } catch {
      await sendText(message.chat.id, 'Ошибка каталога моделей: ' + safe);
    }
    return true;
  }
}
