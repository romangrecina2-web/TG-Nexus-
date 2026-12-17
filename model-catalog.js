'use strict';

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function cleanList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item) => typeof item === 'string')
    .map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function extractNvidiaFreeEndpointIds(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.results)) return null;
  const resources = payload.results.flatMap((group) =>
    group && Array.isArray(group.resources) ? group.resources : []);
  const resultTotal = Number(payload.resultTotal);
  if (resultTotal > 0 && resources.length === 0) return null;
  const ids = new Set();
  for (const resource of resources) {
    if (!resource || typeof resource !== 'object') continue;
    const labels = Array.isArray(resource.labels) ? resource.labels : [];
    const allLabels = labels.flatMap((label) => {
      if (!label || typeof label !== 'object') return [];
      return [
        ...(Array.isArray(label.values) ? label.values : []),
        ...(Array.isArray(label.unresolvedValues) ? label.unresolvedValues : [])
      ];
    }).filter((value) => typeof value === 'string').map((value) => value.trim().toLowerCase());
    const hasFreeEndpoint = allLabels.includes('free endpoint') || allLabels.includes('nim_type_preview');
    const supportsChat = allLabels.includes('chat') || allLabels.includes('playgroundtype_chat');
    if (!hasFreeEndpoint || !supportsChat) continue;
    const attributes = Array.isArray(resource.attributes) ? resource.attributes : [];
    const availability = attributes.find((item) =>
      item && String(item.key || '').toLowerCase() === 'available');
    if (availability && String(availability.value).toLowerCase() === 'false') continue;
    const publisherLabel = labels.find((label) =>
      label && String(label.key || '').toLowerCase() === 'publisher');
    const publisher = publisherLabel && Array.isArray(publisherLabel.values)
      ? publisherLabel.values.find((value) => typeof value === 'string' && value.trim())
      : '';
    const name = typeof resource.name === 'string' ? resource.name.trim() : '';
    if (!publisher || !name) continue;
    const id = String(publisher).trim().toLowerCase() + '/' + name.toLowerCase();
    if (id.length <= 256 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i.test(id)) ids.add(id);
  }
  return [...ids];
}

function normalizeModel(raw, providerId = 'custom') {
  const item = typeof raw === 'string' ? { id: raw } :
    (raw && typeof raw === 'object' ? raw : {});
  const id = String(item.id || item.name || item.model || (providerId === 'nararouter' ? item.alias : '') || '').trim().replace(/^models\//, '');
  if (!id || id.length > 256) return null;

  const architecture = item.architecture && typeof item.architecture === 'object'
    ? item.architecture : {};
  const topProvider = item.top_provider && typeof item.top_provider === 'object'
    ? item.top_provider : {};
  const pricing = item.pricing && typeof item.pricing === 'object' ? item.pricing : {};
  const supportedParameters = cleanList(item.supported_parameters || item.supportedParameters);
  const inputModalities = providerId === 'nararouter' ? cleanList(['text', ...(item.supports_vision === true ? ['image'] : []), ...(item.supports_pdf_input === true ? ['file'] : []), ...(item.supports_audio_input === true ? ['audio'] : []), ...(item.supports_video_input === true ? ['video'] : [])]) : cleanList(architecture.input_modalities || item.input_modalities || item.inputModalities);
  const outputModalities = cleanList(architecture.output_modalities || item.output_modalities || item.outputModalities);
  // OpenRouter documents pricing.prompt and pricing.completion in USD per token.
  // Other providers use different or undocumented catalogue fields, so do not assume their units.
  const promptPrice = providerId === 'openrouter' ? numberOrNull(pricing.prompt) : null;
  const completionPrice = providerId === 'openrouter' ? numberOrNull(pricing.completion) : null;
  const contextLength = numberOrNull((providerId === 'nararouter' ? item.max_context_tokens : null) ?? item.context_length ?? item.contextLength ?? item.inputTokenLimit ?? item.max_input_tokens ?? item.maxInputTokens);
  const maxOutputTokens = numberOrNull(topProvider.max_completion_tokens ??
    item.max_completion_tokens ?? item.max_output_tokens ?? item.outputTokenLimit ?? item.maxOutputTokens);
  const throughput = numberOrNull(item.throughput ?? item.tokens_per_second ??
    item.tokensPerSecond ?? item.speed_tokens_per_second);
  const latency = numberOrNull(item.latency ?? item.time_to_first_token ??
    item.timeToFirstToken);

  const supportsReasoning = item.supports_reasoning === true || item.reasoning === true ||
    supportedParameters.some((value) => value.includes('reasoning'));
  const supportsTools = supportedParameters.some((value) =>
    ['tools', 'tool_choice', 'function_call', 'functions'].includes(value));
  // NaraRouter's explicit is_free flag is authoritative; missing data remains unknown.
  const isFree = providerId === 'openrouter' ? promptPrice === 0 && completionPrice === 0
    : providerId === 'nararouter' ? (typeof item.is_free === 'boolean' ? item.is_free : null)
      : item.is_free === true || item.isFree === true || item.free_endpoint === true;
  const inputCreditPer1k = providerId === 'nararouter' ? numberOrNull(item.input_credit_per_1k) : null;
  const outputCreditPer1k = providerId === 'nararouter' ? numberOrNull(item.output_credit_per_1k) : null;
  const cacheReadCreditPer1k = providerId === 'nararouter' ? numberOrNull(item.cache_read_credit_per_1k) : null;
  const priceSortValue = providerId === 'nararouter' && inputCreditPer1k !== null && outputCreditPer1k !== null ? inputCreditPer1k + outputCreditPer1k : null;

  return {
    id,
    name: String(item.name || item.displayName || item.display_name || id).trim().slice(0, 160),
    description: String(item.description || '').trim().slice(0, 1200),
    providerId: String(providerId || 'custom'),
    contextLength,
    maxOutputTokens,
    promptPrice,
    completionPrice,
    inputCreditPer1k,
    outputCreditPer1k,
    cacheReadCreditPer1k,
    priceSortValue,
    inputModalities,
    outputModalities,
    supportedParameters,
    throughput,
    latency,
    isFree,
    supportsReasoning,
    supportsTools,
    created: numberOrNull(item.created)
  };
}

function filterModels(models, filters = {}) {
  const query = String(filters.query || '').trim().toLocaleLowerCase();
  const list = Array.isArray(models) ? models : [];
  return list.filter((model) => {
    if (!model) return false;
    if (query && ![model.id, model.name, model.description].some((value) =>
      String(value || '').toLocaleLowerCase().includes(query))) return false;
    if (filters.free === true && model.isFree !== true) return false;
    if (Number(filters.minContext) > 0 &&
        !(Number.isFinite(model.contextLength) && model.contextLength >= Number(filters.minContext))) return false;
    if (filters.image === true && !model.inputModalities.includes('image')) return false;
    if (filters.file === true && !model.inputModalities.includes('file')) return false;
    if (filters.audio === true && !model.inputModalities.includes('audio')) return false;
    if (filters.reasoning === true && model.supportsReasoning !== true) return false;
    if (filters.tools === true && model.supportsTools !== true) return false;
    return true;
  });
}

function sortModels(models, sort = 'popular') {
  const list = (Array.isArray(models) ? models : []).slice();
  const knownLast = (a, b, field, direction = 1) => {
    const av = Number.isFinite(a[field]) ? a[field] : null;
    const bv = Number.isFinite(b[field]) ? b[field] : null;
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return (av - bv) * direction;
  };
  if (sort === 'context') return list.sort((a, b) => knownLast(a, b, 'contextLength', -1));
  if (sort === 'speed') return list.sort((a, b) => knownLast(a, b, 'throughput', -1));
  if (sort === 'price') {
    return list.sort((a, b) => {
      const aPrice = Number.isFinite(a.priceSortValue) ? a.priceSortValue : Number.isFinite(a.promptPrice) && Number.isFinite(a.completionPrice) ? a.promptPrice + a.completionPrice : null;
      const bPrice = Number.isFinite(b.priceSortValue) ? b.priceSortValue : Number.isFinite(b.promptPrice) && Number.isFinite(b.completionPrice) ? b.promptPrice + b.completionPrice : null;
      if (aPrice === null && bPrice === null) return 0;
      if (aPrice === null) return 1;
      if (bPrice === null) return -1;
      return aPrice - bPrice;
    });
  }
  return list;
}

function formatTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return 'Нет данных';
  return Math.round(value).toLocaleString('ru-RU');
}

function formatPricePerMillion(value) {
  if (!Number.isFinite(value)) return 'Нет данных';
  const scaled = value * 1_000_000;
  if (scaled === 0) return '$0';
  if (scaled < 0.01) return '

function getTags(model) {
  const tags = [];
  if (model.isFree === true) tags.push('Бесплатная');
  if (Number.isFinite(model.contextLength) && model.contextLength >= 100_000) tags.push('Глубокий контекст');
  if (model.supportsReasoning) tags.push('Рассуждения');
  if (model.inputModalities.includes('image')) tags.push('Изображения');
  if (model.inputModalities.includes('file')) tags.push('Файлы');
  if (model.inputModalities.includes('audio')) tags.push('Аудио');
  if (model.supportsTools) tags.push('Инструменты');
  return tags;
}

module.exports = {
  extractNvidiaFreeEndpointIds,
  filterModels,
  formatPricePerMillion,
  formatTokens,
  getTags,
  normalizeModel,
  sortModels
};
 + scaled.toFixed(5);
  if (scaled < 1) return '

function getTags(model) {
  const tags = [];
  if (model.isFree === true) tags.push('Бесплатная');
  if (Number.isFinite(model.contextLength) && model.contextLength >= 100_000) tags.push('Глубокий контекст');
  if (model.supportsReasoning) tags.push('Рассуждения');
  if (model.inputModalities.includes('image')) tags.push('Изображения');
  if (model.inputModalities.includes('file')) tags.push('Файлы');
  if (model.inputModalities.includes('audio')) tags.push('Аудио');
  if (model.supportsTools) tags.push('Инструменты');
  return tags;
}

module.exports = {
  extractNvidiaFreeEndpointIds,
  filterModels,
  formatPricePerMillion,
  formatTokens,
  getTags,
  normalizeModel,
  sortModels
};
 + scaled.toFixed(3);
  return '

function getTags(model) {
  const tags = [];
  if (model.isFree === true) tags.push('Бесплатная');
  if (Number.isFinite(model.contextLength) && model.contextLength >= 100_000) tags.push('Глубокий контекст');
  if (model.supportsReasoning) tags.push('Рассуждения');
  if (model.inputModalities.includes('image')) tags.push('Изображения');
  if (model.inputModalities.includes('file')) tags.push('Файлы');
  if (model.inputModalities.includes('audio')) tags.push('Аудио');
  if (model.supportsTools) tags.push('Инструменты');
  return tags;
}

module.exports = {
  extractNvidiaFreeEndpointIds,
  filterModels,
  formatPricePerMillion,
  formatTokens,
  getTags,
  normalizeModel,
  sortModels
};
 + scaled.toFixed(2);
}

function formatNaraPricePerMillion(valuePer1k) {
  if (!Number.isFinite(valuePer1k)) return 'Нет данных';
  return 'Rp ' + Math.round(valuePer1k * 1000).toLocaleString('ru-RU');
}

function mergeNaraRouterPricing(authorizedRecords, pricingRecords) {
  const byAlias = new Map();
  for (const item of Array.isArray(pricingRecords) ? pricingRecords : []) {
    if (!item || typeof item !== 'object') continue;
    const alias = String(item.alias || item.id || '').trim().toLowerCase();
    if (alias && !byAlias.has(alias)) byAlias.set(alias, item);
  }
  // Authenticated /v1/models is the allow-list; public pricing only enriches it.
  return (Array.isArray(authorizedRecords) ? authorizedRecords : []).flatMap((record) => {
    if (!record || typeof record !== 'object') return [];
    const id = String(record.id || record.alias || record.name || record.model || '').trim();
    if (!id || id.length > 256) return [];
    const pricing = byAlias.get(id.toLowerCase());
    const merged = pricing ? { ...pricing, ...record } : { ...record };
    merged.id = id;
    merged.name = String(record.name || record.display_name || (pricing && (pricing.display_name || pricing.name)) || id).trim();
    return [merged];
  });
}

function getTags(model) {
  const tags = [];
  if (model.isFree === true) tags.push('Бесплатная');
  if (Number.isFinite(model.contextLength) && model.contextLength >= 100_000) tags.push('Глубокий контекст');
  if (model.supportsReasoning) tags.push('Рассуждения');
  if (model.inputModalities.includes('image')) tags.push('Изображения');
  if (model.inputModalities.includes('file')) tags.push('Файлы');
  if (model.inputModalities.includes('audio')) tags.push('Аудио');
  if (model.supportsTools) tags.push('Инструменты');
  return tags;
}

module.exports = {
  extractNvidiaFreeEndpointIds, filterModels, formatNaraPricePerMillion,
  formatPricePerMillion, mergeNaraRouterPricing, formatTokens, getTags,
  normalizeModel, sortModels
};
