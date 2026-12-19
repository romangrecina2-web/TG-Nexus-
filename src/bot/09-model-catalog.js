const MODEL_CATALOG_PAGE_SIZE = 8;
const MODEL_CATALOG_SESSION_TTL = 5 * 60_000;
const MODEL_CATALOG_SEARCH_TTL = 5 * 60_000;
const MODEL_CATALOG_REQUEST_TIMEOUT_MS = 18_000;
const NVIDIA_FREE_ENDPOINT_CACHE_TTL_MS = 10 * 60_000;
const NVIDIA_FREE_ENDPOINT_REQUEST_TIMEOUT_MS = 8_000;
const NARAROUTER_PRICING_CACHE_TTL_MS = 5 * 60_000;
const NARAROUTER_PRICING_REQUEST_TIMEOUT_MS = 7_000;
let nvidiaFreeEndpointCache = null;
let naraRouterPricingCache = null;

function nvidiaFreeEndpointCatalogUrl() {
  const query = {
    query: '*', page: 0, pageSize: 100, scoredSize: 100,
    filters: [{ field: 'label', value: 'nim_type_preview' }]
  };
  return 'https://api.ngc.nvidia.com/v2/search/catalog/resources/ENDPOINT?q=' +
    encodeURIComponent(JSON.stringify(query));
}

async function fetchNvidiaFreeEndpointMetadata() {
  const now = Date.now();
  if (nvidiaFreeEndpointCache && nvidiaFreeEndpointCache.expiresAt > now) {
    return { available: true, ids: new Set(nvidiaFreeEndpointCache.ids), stale: false, updatedAt: nvidiaFreeEndpointCache.updatedAt };
  }
  try {
    const response = await fetchImpl(nvidiaFreeEndpointCatalogUrl(), {
      method: 'GET', headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(NVIDIA_FREE_ENDPOINT_REQUEST_TIMEOUT_MS)
    });
    if (!response || !response.ok) throw new Error('NVIDIA NGC HTTP ' + (response && response.status || 502));
    const ids = MODEL_CATALOG.extractNvidiaFreeEndpointIds(await response.json());
    if (!ids) throw new Error('Unsupported NVIDIA NGC response shape.');
    nvidiaFreeEndpointCache = { ids, updatedAt: Date.now(), expiresAt: Date.now() + NVIDIA_FREE_ENDPOINT_CACHE_TTL_MS };
    return { available: true, ids: new Set(ids), stale: false, updatedAt: nvidiaFreeEndpointCache.updatedAt };
  } catch {
    if (nvidiaFreeEndpointCache) {
      return { available: true, ids: new Set(nvidiaFreeEndpointCache.ids), stale: true, updatedAt: nvidiaFreeEndpointCache.updatedAt };
    }
    return { available: false, ids: new Set(), stale: false, updatedAt: null };
  }
}

async function fetchNaraRouterPricingMetadata(profile) {
  const now=Date.now();
  if(naraRouterPricingCache&&naraRouterPricingCache.expiresAt>now)return{available:true,records:naraRouterPricingCache.records.map(x=>({...x})),stale:false,updatedAt:naraRouterPricingCache.updatedAt};
  try{
    const base=new URL(profile&&profile.url),url=new URL(String(profile&&profile.pricingPath||'/api/pricing'),base.origin);
    if(url.origin!==base.origin||url.protocol!=='https:')throw Error('Nara pricing URL outside provider origin');
    const response=await fetchImpl(url.toString(),{method:'GET',headers:{accept:'application/json'},signal:AbortSignal.timeout(NARAROUTER_PRICING_REQUEST_TIMEOUT_MS)});
    if(!response||!response.ok)throw Error('Nara pricing HTTP '+(response&&response.status||502));
    const payload=await response.json();if(!payload||!Array.isArray(payload.data))throw Error('Unsupported Nara pricing response');
    const records=payload.data.filter(x=>x&&typeof x==='object'&&typeof x.alias==='string'&&x.alias.trim()).slice(0,5000).map(x=>({...x}));
    naraRouterPricingCache={records,updatedAt:Date.now(),expiresAt:Date.now()+NARAROUTER_PRICING_CACHE_TTL_MS};
    return{available:true,records:records.map(x=>({...x})),stale:false,updatedAt:naraRouterPricingCache.updatedAt};
  }catch{
    if(naraRouterPricingCache)return{available:true,records:naraRouterPricingCache.records.map(x=>({...x})),stale:true,updatedAt:naraRouterPricingCache.updatedAt};
    return{available:false,records:[],stale:false,updatedAt:null};
  }
}
function applyModelCatalogMetadata(session,result={}) {
  if(!session||typeof session!=='object')return;
  session.freeMetadataAvailable=result.freeMetadataAvailable===true;session.freeMetadataStale=result.freeMetadataStale===true;session.freeMetadataUpdatedAt=result.freeMetadataUpdatedAt||null;
  session.naraPricingAvailable=result.naraPricingAvailable===true;session.naraPricingStale=result.naraPricingStale===true;session.naraPricingUpdatedAt=result.naraPricingUpdatedAt||null;
}

const modelCatalogSessions = new Map();
const pendingModelCatalogSearches = new Map();

function modelCatalogKey(userId) {
  return String(userId);
}

function looksLikeApiKey(value) {
  const candidate = String(value || '').trim();
  if (!candidate || candidate.length > 2_048 || /\s/.test(candidate)) return false;
  return [
    /^sk-nry-[a-z0-9_-]{16,}$/i,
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
  if (/^sk-nry-/i.test(candidate)) return 'nararouter';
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
  let freeMetadataAvailable = false;
  let freeMetadataStale = false;
  let freeMetadataUpdatedAt = null;
  let naraPricingAvailable = false;
  let naraPricingStale = false;
  let naraPricingUpdatedAt = null;
  const skipFetch = options && options.skipFetch === true;
  if (!manualOnly && !skipFetch) {
    const result = await fetchModelCatalogForUser(user, String(saved.query || '').slice(0, 100), filters.sort);
    models = result.models;
    freeMetadataAvailable = result.freeMetadataAvailable === true;
    freeMetadataStale = result.freeMetadataStale === true;
    freeMetadataUpdatedAt = result.freeMetadataUpdatedAt || null;
    naraPricingAvailable = result.naraPricingAvailable === true;
    naraPricingStale = result.naraPricingStale === true;
    naraPricingUpdatedAt = result.naraPricingUpdatedAt || null;
  }
  const session = {
    providerId: profile.id,
    providerUrl: normalizeApiBase(profile.url),
    chatId,
    messageId,
    models,
    visibleModels: [],
    freeMetadataAvailable,
    freeMetadataStale,
    freeMetadataUpdatedAt,
    naraPricingAvailable,
    naraPricingStale,
    naraPricingUpdatedAt,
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
  if ((session.providerId === 'nvidia' && session.freeMetadataAvailable !== true) || (session.providerId === 'nararouter' && session.naraPricingAvailable !== true)) session.filters.free = false;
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
    const sourceCount = Array.isArray(session.models) ? session.models.length : 0;
    const emptyMessage = session.query
      ? t('За цим запитом нічого не знайдено.', 'No models matched this search.')
      : sourceCount > 0
        ? t(
          'API повернув ' + sourceCount + ' моделей, але активні фільтри приховали їх усі. Змініть або скиньте фільтри.',
          'The API returned ' + sourceCount + ' models, but the active filters excluded all of them. Change or reset the filters.'
        )
        : t('Постачальник справді повернув порожній список моделей. Спробуйте повторити запит або введіть ID вручну.', 'The provider returned an empty model list. Retry the request or enter a model ID manually.');
    blocks.push(modelCatalogBlocksParagraph(emptyMessage));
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
  if (session.providerId === 'nvidia') {
    if (session.freeMetadataAvailable) {
      const freeCount = session.models.filter((model) => model && model.isFree === true).length;
      blocks.push(modelCatalogBlocksParagraph(t(
        'Free Endpoint: ' + freeCount + ' моделей · джерело: NVIDIA NGC' + (session.freeMetadataStale ? ' · використано кешовані дані' : ''),
        'Free Endpoint: ' + freeCount + ' models · source: NVIDIA NGC' + (session.freeMetadataStale ? ' · using cached data' : '')
      )));
    } else {
      blocks.push(modelCatalogBlocksParagraph(t(
        'Не вдалося отримати позначки Free Endpoint із NVIDIA NGC. Список моделей доступний, але фільтр тимчасово вимкнений.',
        'Could not retrieve Free Endpoint labels from NVIDIA NGC. Models are listed, but the filter is temporarily unavailable.'
      )));
    }
  }
  if(session.providerId==='nararouter'){
    if(session.naraPricingAvailable){const count=session.models.filter(x=>x&&x.isFree===true).length;blocks.push(modelCatalogBlocksParagraph(t('Бесплатные модели: '+count+' · каталог NaraRouter'+(session.naraPricingStale?' · кеш':''),'Free models: '+count+' · NaraRouter catalog'+(session.naraPricingStale?' · cached':''))));}
    else blocks.push(modelCatalogBlocksParagraph(t('Публичные цены NaraRouter недоступны. Доступные по ключу модели остаются видны, фильтр бесплатных отключён.','NaraRouter public pricing is unavailable. Key-authorized models remain visible; Free filter is disabled.')));
  }
  if (session.filters.free || session.filters.minContext ||
      session.filters.image || session.filters.file || session.filters.audio ||
      session.filters.reasoning || session.filters.tools) {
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
    ))
  ];
  const noFreeMeta=(session.providerId==='nvidia'&&session.freeMetadataAvailable!==true)||(session.providerId==='nararouter'&&session.naraPricingAvailable!==true);
  if(noFreeMeta){const note=session.providerId==='nvidia'?t('Не удалось получить NVIDIA Free Endpoint метки.','Could not load NVIDIA Free Endpoint labels.'):t('Не удалось получить публичные цены NaraRouter; фильтр бесплатных временно недоступен.','Could not load NaraRouter pricing; Free filter is unavailable.');blocks.push(modelCatalogBlocksParagraph(note));blocks.push(modelCatalogBlocksButtons([modelCatalogButton(tick(f.image)+t('Зображення','Images'),'mc:toggle:image',f.image?'success':undefined)]));}
  else blocks.push(modelCatalogBlocksButtons([modelCatalogButton(tick(f.free)+t('Безкоштовні','Free'),'mc:toggle:free',f.free?'success':undefined),modelCatalogButton(tick(f.image)+t('Зображення','Images'),'mc:toggle:image',f.image?'success':undefined)]));
  if(session.providerId==='nvidia'&&session.freeMetadataStale)blocks.push(modelCatalogBlocksParagraph(t('NVIDIA cached data is being used.','NVIDIA cached data is being used.')));
  if(session.providerId==='nararouter'&&session.naraPricingStale)blocks.push(modelCatalogBlocksParagraph(t('NaraRouter cached pricing data is being used.','NaraRouter cached pricing data is being used.')));
  const remainingFilterBlocks = [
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
  blocks.push(...remainingFilterBlocks);
  return modelCatalogRich(blocks);
}

function modelCatalogCardRich(model, user, selected = false, note = '') {
  const t = (uk, en) => uiText(user, uk, en);
  const tags = MODEL_CATALOG.getTags(model);
  const isNara=model.providerId==='nararouter';
  const input=isNara?MODEL_CATALOG.formatNaraPricePerMillion(model.inputCreditPer1k):MODEL_CATALOG.formatPricePerMillion(model.promptPrice);
  const output=isNara?MODEL_CATALOG.formatNaraPricePerMillion(model.outputCreditPer1k):MODEL_CATALOG.formatPricePerMillion(model.completionPrice);
  const hasPrice=isNara?model.inputCreditPer1k!==null&&model.outputCreditPer1k!==null:model.promptPrice!==null&&model.completionPrice!==null;
  const priceText=hasPrice?input+' '+t('вхід','input')+' · '+output+' '+t('вихід','output'):t('Немає даних','No data');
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
      modelCatalogButton('✓ ' + t('Модель призначено', 'Model assigned'), 'mc:home', 'success'),
      modelCatalogButton('← ' + t('Повернутися до каталогу', 'Back to catalogue'), 'mc:home')
    ]));
  } else {
    blocks.push(modelCatalogBlocksButtons([
      modelCatalogButton(t('Використати цю модель', 'Use this model'), 'mc:assign-selected', 'success'),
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
  const request=PROVIDER_ADAPTERS.modelsRequest(profile,user.apiKey,false,options);
  const nvidiaMetadataPromise=profile.id==='nvidia'?fetchNvidiaFreeEndpointMetadata():Promise.resolve(null);
  const naraPricingPromise=profile.id==='nararouter'?fetchNaraRouterPricingMetadata(profile):Promise.resolve(null);
  const [response,nvidiaMetadata,naraPricingMetadata]=await Promise.all([fetchImpl(request.url,{method:'GET',headers:request.headers,signal:AbortSignal.timeout(MODEL_CATALOG_REQUEST_TIMEOUT_MS)}),nvidiaMetadataPromise,naraPricingPromise]);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(providerErrorSummary(response.status, extractProviderErrorMessage(payload)));
    error.status = Number(response.status) || 502;
    throw error;
  }
  const records=PROVIDER_ADAPTERS.extractModelRecords(profile,payload);
  const authorized=records.slice(0,5000);
  const enriched=profile.id==='nararouter'&&naraPricingMetadata&&naraPricingMetadata.available?MODEL_CATALOG.mergeNaraRouterPricing(authorized,naraPricingMetadata.records):authorized;
  const models=enriched.map(raw=>MODEL_CATALOG.normalizeModel(raw,profile.id)).filter(Boolean);
  if (profile.id === 'nvidia' && nvidiaMetadata && nvidiaMetadata.available) {
    for (const model of models) model.isFree = nvidiaMetadata.ids.has(model.id.toLowerCase());
  }
  const freeMetadata=profile.id==='nvidia'&&nvidiaMetadata?{freeMetadataAvailable:nvidiaMetadata.available===true,freeMetadataStale:nvidiaMetadata.stale===true,freeMetadataUpdatedAt:nvidiaMetadata.updatedAt||null}:{};
  const naraPricingState=profile.id==='nararouter'&&naraPricingMetadata?{naraPricingAvailable:naraPricingMetadata.available===true,naraPricingStale:naraPricingMetadata.stale===true,naraPricingUpdatedAt:naraPricingMetadata.updatedAt||null}:{};
  if (query && profile.id !== 'openrouter') {
    const needle = query.toLocaleLowerCase();
    return {
      profile,
      models: models.filter((model) =>
        (model.id + ' ' + model.name + ' ' + model.description).toLocaleLowerCase().includes(needle)),
      ...freeMetadata,
      ...naraPricingState
    };
  }
  return { profile, models, ...freeMetadata, ...naraPricingState };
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

function newModelCatalogSession(user, chatId, messageId, models, query = '', metadata = {}) {
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  const session = {
    providerId: profile.id,
    providerUrl: normalizeApiBase(profile.url),
    chatId,
    messageId,
    models: Array.isArray(models) ? models : [],
    visibleModels: [],
    freeMetadataAvailable: metadata.freeMetadataAvailable === true,
    freeMetadataStale: metadata.freeMetadataStale === true,
    freeMetadataUpdatedAt: metadata.freeMetadataUpdatedAt || null,
    naraPricingAvailable: metadata.naraPricingAvailable === true,
    naraPricingStale: metadata.naraPricingStale === true,
    naraPricingUpdatedAt: metadata.naraPricingUpdatedAt || null,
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
  const t = (uk, en) => uiText(user, uk, en);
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
  await safeAnswerCallback(query.id, t('Завантажую моделі…', 'Loading models…'));
  const message = query && query.message;
  if (!message || !message.chat) return false;
  const profile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
  if (!profile) {
    await editTelegramMessage(message.chat.id, message.message_id,
      t('Не вдалося визначити API-постачальника. Відкрийте налаштування й виберіть його ще раз.', 'Could not identify the API provider. Open settings and select it again.'),
      { inline_keyboard: [[{ text: '← ' + t('Назад', 'Back'), callback_data: 'tn:back' }]] });
    return true;
  }
  if (profile.modelsEndpoint === false) {
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), [], '');
    session.manualOnly = true;
    saveModelCatalogState(user, session);
    const rich = modelCatalogRich([
      modelCatalogBlocksHeading(t('Вибір ШІ', 'Choose an AI model'), 1),
      modelCatalogBlocksParagraph(t('Цей постачальник не публікує список моделей через сумісний API. Ви можете ввести ID моделі вручну.', 'This provider does not publish a model list through a compatible API. You can enter a model ID manually.')),
      modelCatalogBlocksButtons([modelCatalogButton(t('Ввести ID моделі', 'Enter model ID'), 'mc:manual', 'primary')]),
      modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад', 'Back'), 'tn:back')])
    ]);
    await editModelCatalogMessage(session, rich);
    return true;
  }
  if (!user.apiKey) {
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), [], '');
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogRich([
      modelCatalogBlocksHeading(t('Вибір ШІ', 'Choose an AI model'), 1),
      modelCatalogBlocksParagraph(t('Для завантаження списку моделей потрібен API-ключ постачальника. Його можна безпечно додати тут.', 'An API key is required to load the model list. You can safely add it here.')),
      modelCatalogBlocksButtons([modelCatalogButton(t('Додати API-ключ', 'Add API key'), 'mc:key', 'primary')]),
      modelCatalogBlocksButtons([modelCatalogButton(t('Ввести ID моделі вручну', 'Enter model ID manually'), 'mc:manual')]),
      modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад до налаштувань', 'Back to settings'), 'tn:back')])
    ]));
    return true;
  }
  try {
    await editTelegramMessage(message.chat.id, message.message_id, t('Отримую каталог від ', 'Getting catalogue from ') + currentProviderName(user) + '…',
      { inline_keyboard: [] });
    const result = await fetchModelCatalogForUser(user, '');
    const session = newModelCatalogSession(user, message.chat.id, Number(message.message_id), result.models, '', result);
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
    return true;
  } catch (error) {
    await showModelCatalogError(query, error, user);
    return true;
  }
}

async function requestModelCatalogSearch(message, user, session, mode = 'search', promptOverride = '') {
  const t = (uk, en) => uiText(user, uk, en);
  const isSelectedModelAssignment = mode === 'assign-selected';
  const selectedModel = isSelectedModelAssignment && session.selected && typeof session.selected.id === 'string'
    ? session.selected
    : null;
  if (isSelectedModelAssignment && (!selectedModel || !selectedModel.id.trim())) {
    throw new Error(t('Спочатку виберіть модель у результатах пошуку.', 'Select a model from the search results first.'));
  }

  saveModelCatalogState(user, session);
  const selectedProviderLabel = currentProviderName(user) + ' (' + settingsApiEndpointLabel(user) + ')';
  if (isSelectedModelAssignment) {
    await sendText(
      message.chat.id,
      t('Знайдено модель: ', 'Model found: ') + (selectedModel.name || selectedModel.id) +
        '.\n' + t('Щоб призначити її, надішліть назву потрібного чату в наступному повідомленні.', 'To assign it, send the target chat title in the next message.')
    );
  }

  const promptText = promptOverride || (
    isSelectedModelAssignment
      ? t('Назва чату:', 'Chat title:')
      : mode === 'assign'
        ? t(
          'Введіть ID або точну назву моделі на першому рядку, а точну назву чату — на наступному рядку. Надішліть саме два рядки.\nПриклад:\ntest/model-b\nРобочий чат\nДля скасування використайте /cancel.',
          'Enter the model ID or exact model name on the first line, and the exact chat name on the next line. Send two separate lines.\nExample:\ntest/model-b\nWork chat\nUse /cancel to cancel.'
        )
        : mode === 'manual'
          ? t('Надішліть ID моделі одним повідомленням. Для скасування використайте /cancel.', 'Send the model ID in one message. Use /cancel to cancel.')
          : mode === 'key'
            ? t('Надішліть API-ключ для вибраного постачальника: ', 'Send the API key for the selected provider: ') + selectedProviderLabel +
              t('. Перед надсиланням перевірте, що ключ виданий саме цим сервісом. Після отримання повідомлення з ключем буде видалено. Для скасування використайте /cancel.',
                '. Make sure the key was issued by this provider. The message containing the key will be deleted after it is received. Use /cancel to cancel.')
            : t('Надішліть назву або ID моделі для пошуку. Для скасування використайте /cancel.', 'Send a model name or ID to search. Use /cancel to cancel.')
  );
  const prompt = await sendTelegramMessage(message.chat.id, promptText, {
    reply_markup: {
      force_reply: true,
      input_field_placeholder: isSelectedModelAssignment
        ? t('Точна назва чату', 'Exact chat title')
        : mode === 'assign'
          ? t('Модель на 1-му рядку, чат на 2-му', 'Model on line 1, chat on line 2')
          : mode === 'key'
            ? 'API-ключ'
            : mode === 'manual'
              ? t('ID моделі', 'Model ID')
              : t('Назва або ID моделі', 'Model name or ID')
    }
  });
  const pending = {
    mode,
    chatId: Number(message.chat.id),
    promptMessageId: Number(prompt && prompt.message_id),
    menuMessageId: Number(session.messageId),
    ...(isSelectedModelAssignment ? {
      modelId: String(selectedModel.id),
      modelName: String(selectedModel.name || selectedModel.id),
      providerId: String(session.providerId || '')
    } : {}),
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

function selectCatalogModel(user, modelId, targetChatId = '') {
  const scopedChatId = String(targetChatId || '').trim();
  const chat = scopedChatId
    ? (Array.isArray(user.chats) ? user.chats.find((item) => item && String(item.id) === scopedChatId) : null)
    : activeChat(user);
  if (scopedChatId && !chat) throw new Error('The requested chat was not found.');

  const previousModel = user.model;
  const previousExplicit = user.modelExplicit;
  const previousChatModel = chat && chat.model;
  const previousChatUpdatedAt = chat && chat.updatedAt;
  if (!scopedChatId) {
    user.model = modelId;
    user.modelExplicit = true;
  }
  if (chat) {
    chat.model = modelId;
    chat.updatedAt = Date.now();
  }
  try {
    store.save();
  } catch (error) {
    if (!scopedChatId) {
      user.model = previousModel;
      user.modelExplicit = previousExplicit;
    }
    if (chat) {
      chat.model = previousChatModel;
      chat.updatedAt = previousChatUpdatedAt;
    }
    throw error;
  }
  return chat;
}

async function handlePendingModelCatalogReply(message, user, text) {
  const t = (uk, en) => uiText(user, uk, en);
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
    await sendText(message.chat.id, t('Пошук застарів. Відкрийте /settings і натисніть «Модель» ще раз.', 'The search has expired. Open /settings and press “Model” again.'));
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
    await sendText(message.chat.id, t('Каталог застарів. Відкрийте вибір моделі знову.', 'The catalogue is outdated. Open model selection again.'));
    return true;
  }

  if (pending.mode === 'key') {
    try {
      await deleteTelegramMessage(message.chat.id, message.message_id);
    } catch {
      await sendText(message.chat.id,
        t('Telegram не підтвердив видалення повідомлення з ключем. Я не зберігатиму його. Додайте ключ через Mini App і відкрийте каталог знову.', 'Telegram did not confirm deletion of the message containing the key. I will not save it. Add the key through the Mini App and reopen the catalogue.'));
      return true;
    }

    const apiKey = String(text || '').trim();
    if (!apiKey || apiKey.length > 2_048 || /\s/.test(apiKey)) {
      await sendText(message.chat.id, t('Ключ має бути одним рядком довжиною до 2048 символів. Натисніть «Додати ключ» і повторіть введення.', 'The key must be a single line of up to 2048 characters. Press “Add key” and try again.'));
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading(t('Потрібен API-ключ', 'API key required'), 1),
        modelCatalogBlocksParagraph(t('Без ключа постачальник не дозволяє завантажувати каталог. Введіть ключ за допомогою кнопки нижче.', 'The provider does not allow catalogue access without a key. Enter it using the button below.')),
        modelCatalogBlocksButtons([modelCatalogButton(t('Додати ключ', 'Add key'), 'mc:key', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад', 'Back'), 'tn:back')])
      ]));
      return true;
    }

    const inferredProviderId = identifyApiKeyProviderId(apiKey);
    const selectedProfile = providerProfile(user, user.apiBaseUrl || apiBaseUrl);
    if (inferredProviderId && selectedProfile && inferredProviderId !== selectedProfile.id) {
      const inferredProvider = findProviderById(inferredProviderId);
      await sendText(message.chat.id,
        t('За форматом ключ схожий на ключ ', 'This key format looks like a key for ') + (inferredProvider ? inferredProvider.name : inferredProviderId) +
        t(', але в налаштуваннях вибрано ', ', but the selected provider is ') + currentProviderName(user) +
        t('. Ключ не збережено й не надіслано. Спочатку змініть постачальника в налаштуваннях.', '. The key was not saved or sent. Switch providers in settings first.'));
      await editModelCatalogMessage(session, modelCatalogRich([
        modelCatalogBlocksHeading(t('Вибрано іншого постачальника', 'A different provider is selected'), 1),
        modelCatalogBlocksParagraph(
          t('Отриманий ключ схожий на ключ ', 'The received key looks like a key for ') + (inferredProvider ? inferredProvider.name : inferredProviderId) +
          t(', а зараз вибрано ', ', but the selected provider is ') + currentProviderName(user) + t('. З міркувань безпеки ключ не зберігався.', '. The key was not saved for security reasons.')
        ),
        modelCatalogBlocksButtons([modelCatalogButton('🔌 ' + t('Вибрати постачальника', 'Choose provider'), 'tn:providers:0', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад', 'Back'), 'tn:back')])
      ]));
      return true;
    }

    const previousKey = user.apiKey;
    user.apiKey = apiKey;
    try {
      store.save();
    } catch (error) {
      user.apiKey = previousKey;
      await sendText(message.chat.id, t('Не вдалося безпечно зберегти ключ. Повторіть введення.', 'Could not save the key securely. Please try again.'));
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
        const reason = sanitizeProviderError(reasonText || t('Постачальник відхилив API-ключ.', 'The provider rejected the API key.'));
        await editModelCatalogMessage(session, modelCatalogRich([
          modelCatalogBlocksHeading(t('Не вдалося перевірити ключ', 'Could not verify key'), 1),
          modelCatalogBlocksParagraph(reason),
          modelCatalogBlocksParagraph(t('Постачальник відхилив ключ. Перевірте його та повторіть введення. Повідомлення з ключем уже видалено.', 'The provider rejected the key. Check it and try again. The message containing the key has been deleted.')),
          modelCatalogBlocksButtons([modelCatalogButton(t('Додати ключ ще раз', 'Add key again'), 'mc:key', 'primary')]),
          modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад', 'Back'), 'tn:back')])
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
        modelCatalogBlocksHeading(t('Ключ збережено', 'Key saved'), 1),
        modelCatalogBlocksParagraph(
          t('Ключ збережено для ', 'The key was saved for ') + currentProviderName(user) +
          t(', але каталог моделей наразі недоступний.', ', but the model catalogue is currently unavailable.') + statusNote
        ),
        modelCatalogBlocksParagraph(
          t('Це не означає, що ключ недійсний. Введіть ID моделі вручну, а потім виконайте /test, щоб перевірити реальний запит.', 'This does not mean the key is invalid. Enter a model ID manually, then run /test to verify a real request.')
        ),
        modelCatalogBlocksButtons([modelCatalogButton(t('Ввести ID моделі', 'Enter model ID'), 'mc:manual', 'primary')]),
        modelCatalogBlocksButtons([modelCatalogButton('← ' + t('Назад', 'Back'), 'tn:back')])
      ]));
      return true;
    }

    session.models = result.models;
    applyModelCatalogMetadata(session, result);
    session.query = '';
    session.page = 0;
    session.selected = null;
    session.manualOnly = false;
    prepareModelCatalogView(session);
    saveModelCatalogState(user, session);
    await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
    return true;
  }

  if (pending.mode === 'assign-selected') {
    const chatName = String(text || '').trim();
    const modelId = String(pending.modelId || session.selected && session.selected.id || '').trim();
    const modelName = String(pending.modelName || session.selected && (session.selected.name || session.selected.id) || modelId).trim();
    const retryAssignment = async (reason) => {
      if (reason) await sendText(message.chat.id, reason);
      if (session.selected && session.selected.id === modelId) {
        await requestModelCatalogSearch(message, user, session, 'assign-selected');
      } else {
        await sendText(message.chat.id, t(
          'Картка вибраної моделі застаріла. Знайдіть модель у каталозі ще раз.',
          'The selected model card is outdated. Find the model in the catalogue again.'
        ));
      }
      return true;
    };

    if (!modelId || modelId.length > 256 || /\s/.test(modelId) ||
        pending.providerId && pending.providerId !== String(session.providerId || '')) {
      await sendText(message.chat.id, t(
        'Вибрана модель або постачальник змінилися. Знайдіть модель у каталозі ще раз.',
        'The selected model or provider has changed. Find the model in the catalogue again.'
      ));
      return true;
    }
    if (!chatName || chatName.length > 100 || /[\r\n]/.test(chatName)) {
      return await retryAssignment(t(
        'Надішліть лише точну назву чату одним рядком.',
        'Send only the exact chat title on one line.'
      ));
    }

    const normalizeName = (value) => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
    const matchingChats = (Array.isArray(user.chats) ? user.chats : [])
      .filter((chat) => chat && normalizeName(chat.title) === normalizeName(chatName));
    if (matchingChats.length !== 1) {
      const explanation = matchingChats.length > 1
        ? t('Знайдено кілька чатів із такою назвою. Вкажіть унікальну назву.', 'Several chats have that title. Enter a unique title.')
        : t('Чат із такою назвою не знайдено. Перевірте список командою /chat.', 'No chat with that title was found. Check the list with /chat.');
      return await retryAssignment(explanation + '\n' + chatListText(user));
    }

    let selectedChat;
    try {
      selectedChat = selectCatalogModel(user, modelId, String(matchingChats[0].id));
    } catch {
      await sendText(message.chat.id, t(
        'Не вдалося зберегти модель для вказаного чату. Модель за замовчуванням та інші чати не змінено.',
        'Could not save the model for that chat. The default model and other chats were not changed.'
      ));
      return true;
    }

    session.selected = null;
    saveModelCatalogState(user, session);
    await sendText(
      message.chat.id,
      t('Модель «', 'Model “') + modelName +
        t('» призначено чату «', '” was assigned to chat “') + selectedChat.title +
        t('». Модель за замовчуванням та інші чати не змінено.', '”. The default model and other chats were not changed.')
    );
    await editModelCatalogMessage(session, modelCatalogHomeRich(session, user));
    return true;
  }

  if (pending.mode === 'assign') {
    const input = String(text || '').trim();
    const separator = input.indexOf('|');
    const lines = input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    let modelInput = '';
    let chatName = '';

    if (separator > 0 && separator < input.length - 1) {
      modelInput = input.slice(0, separator).trim();
      chatName = input.slice(separator + 1).trim();
    } else if (lines.length === 2) {
      [modelInput, chatName] = lines;
    }

    const retryAssignment = async (reason) => {
      if (reason) await sendText(message.chat.id, reason);
      await requestModelCatalogSearch(message, user, session, 'assign');
      return true;
    };
    if (!modelInput || !chatName || input.length > 600 ||
        modelInput.length > 256 || chatName.length > 100) {
      return await retryAssignment(t(
        'Невірний формат. Введіть ID моделі на першому рядку, а назву чату — на другому.',
        'Invalid format. Enter the model ID on the first line and the chat name on the second.'
      ));
    }

    const normalizeName = (value) => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
    const matchingChats = (Array.isArray(user.chats) ? user.chats : [])
      .filter((chat) => chat && normalizeName(chat.title) === normalizeName(chatName));
    if (matchingChats.length !== 1) {
      const explanation = matchingChats.length > 1
        ? t('Знайдено кілька чатів із такою назвою. Вкажіть унікальну назву.', 'Several chats have that name. Enter a unique title.')
        : t('Чат із такою назвою не знайдено. Перевірте назву командою /chat.', 'No chat with that title was found. Check the title with /chat.');
      return await retryAssignment(explanation + '\n' + chatListText(user));
    }

    const records = Array.isArray(session.models) ? session.models : [];
    const normalizedModelInput = normalizeName(modelInput);
    const idMatches = records.filter((model) =>
      model && typeof model.id === 'string' && normalizeName(model.id) === normalizedModelInput);
    const nameMatches = records.filter((model) =>
      model && typeof model.name === 'string' && normalizeName(model.name) === normalizedModelInput);

    let modelId = '';
    let displayModelName = modelInput;
    if (idMatches.length === 1) {
      modelId = idMatches[0].id;
      displayModelName = idMatches[0].name || idMatches[0].id;
    } else if (idMatches.length > 1 || nameMatches.length > 1) {
      return await retryAssignment(t(
        'Модель має неоднозначну назву. Введіть точний ID моделі з каталогу.',
        'The model name is ambiguous. Enter its exact ID from the catalogue.'
      ));
    } else if (nameMatches.length === 1) {
      modelId = nameMatches[0].id;
      displayModelName = nameMatches[0].name || nameMatches[0].id;
    } else if (!looksLikeApiKey(modelInput) && !/\s/.test(modelInput)) {
      modelId = modelInput;
    }

    if (!modelId) {
      return await retryAssignment(t(
        'Не вдалося визначити модель. Введіть її точний ID або назву з каталогу.',
        'Could not identify the model. Enter its exact ID or a name from the catalogue.'
      ));
    }

    let selectedChat;
    try {
      selectedChat = selectCatalogModel(user, modelId, String(matchingChats[0].id));
    } catch {
      await sendText(message.chat.id, t(
        'Не вдалося зберегти модель для вказаного чату. Модель за замовчуванням та інші чати не змінено.',
        'Could not save the model for that chat. The default model and other chats were not changed.'
      ));
      return true;
    }

    session.selected = null;
    saveModelCatalogState(user, session);
    await sendText(message.chat.id,
      t('Модель «', 'Model “') + displayModelName +
      t('» призначено чату «', '” was assigned to chat “') + selectedChat.title +
      t('». Модель за замовчуванням та інші чати не змінено.', '”. The default model and other chats were not changed.'));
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
    applyModelCatalogMetadata(session, result);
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
  const t = (uk, en) => uiText(user, uk, en);
  const message = query && query.message;
  if (!message || !message.chat || !Number.isSafeInteger(Number(message.message_id))) {
    await safeAnswerCallback(query.id, t('Повідомлення каталогу недоступне. Відкрийте вибір моделі знову.', 'The catalogue message is unavailable. Open model selection again.'));
    return true;
  }

  // Confirm the click immediately; restoring a sleeping server may need a provider request.
  await safeAnswerCallback(query.id, t('Відкриваю каталог…', 'Opening catalogue…'));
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
      t('Каталог застарів. Відкрийте «Модель» у налаштуваннях ще раз.', 'The catalogue is outdated. Open “Model” in settings again.'),
      { inline_keyboard: [[{ text: '↻ ' + t('Відкрити каталог', 'Open catalogue'), callback_data: 'tn:model' }]] });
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
        applyModelCatalogMetadata(session, result);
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
      if (key === 'free' && session.providerId === 'nvidia' && session.freeMetadataAvailable !== true) {
        session.filters.free = false;
        saveModelCatalogState(user, session);
        await editModelCatalogMessage(session, modelCatalogFiltersRich(session, user));
        return true;
      }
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
        applyModelCatalogMetadata(session, result);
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
      applyModelCatalogMetadata(session, result);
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
    if (data === 'mc:assign-selected') {
      await requestModelCatalogSearch(message, user, session, 'assign-selected');
      return true;
    }
    // Backwards compatibility for catalog messages and pending prompts from
    // the previous two-line "model + chat" assignment flow.
    if (data === 'mc:assign' || data === 'mc:choose') {
      await requestModelCatalogSearch(message, user, session, 'assign');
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
