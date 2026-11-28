'use strict';

const DEFAULT_RESULT_LIMIT = 5;
const REQUEST_TIMEOUT_MS = 12_000;
const DUCKDUCKGO_HTML_URL = 'https://html.duckduckgo.com/html/';
const DUCKDUCKGO_LITE_URL = 'https://lite.duckduckgo.com/lite/';

function normalizeText(value, maxLength = 1_600) {
  return String(value == null ? '' : value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
      const key = entity.toLowerCase();
      if (key === 'amp') return '&';
      if (key === 'lt') return '<';
      if (key === 'gt') return '>';
      if (key === 'quot') return '"';
      if (key === 'apos') return "'";
      if (key === 'nbsp') return ' ';
      const code = key.startsWith('#x')
        ? parseInt(key.slice(2), 16)
        : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/&#x([\da-f]+);/gi, (match, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function getAttribute(attributes, name) {
  const escaped = name.replace(/[.*+?^{}()|[\]\\]/g, '\\$&');
  const pattern = "(?:^|\\s)" + escaped +
    "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))";
  const match = String(attributes || '').match(new RegExp(pattern, 'i'));
  return match ? (match[1] || match[2] || match[3] || '') : '';
}
function safeHttpsUrl(rawValue) {
  try {
    let url = new URL(String(rawValue || '').trim(), 'https://html.duckduckgo.com/');
    if (url.protocol !== 'https:') return '';
    if (/(^|\.)duckduckgo\.com$/i.test(url.hostname)) {
      const redirected = url.searchParams.get('uddg');
      if (!redirected) return '';
      url = new URL(redirected);
    }
    if (url.protocol !== 'https:' || !url.hostname || /(^|\.)duckduckgo\.com$/i.test(url.hostname)) return '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function normalizeSearchResults(payload, limit = DEFAULT_RESULT_LIMIT) {
  let source = Array.isArray(payload) ? payload : null;
  if (!source && payload && typeof payload === 'object') {
    const candidates = [
      payload.results,
      payload.data,
      payload.organic,
      payload.items,
      payload.web && payload.web.results,
      payload.webPages && payload.webPages.value,
      payload.data && payload.data.results
    ];
    source = candidates.find(Array.isArray) || [];
  }

  const results = [];
  const seen = new Set();
  for (const item of source.slice(0, Math.max(limit * 4, limit))) {
    if (!item || typeof item !== 'object') continue;
    const url = safeHttpsUrl(item.url || item.link || item.href);
    if (!url || seen.has(url)) continue;
    const title = normalizeText(item.title || item.name || item.heading || 'Источник', 200);
    const content = normalizeText(
      item.content || item.snippet || item.description || item.body || item.text || '',
      1_600
    );
    const publishedDate = normalizeText(
      item.published_date || item.publishedAt || item.published_at ||
      item.date || item.age || item.dateLastCrawled || '',
      60
    );
    results.push({ title, url, content, publishedDate });
    seen.add(url);
    if (results.length >= limit) break;
  }
  return results;
}

function parseDuckDuckGoHtml(html, limit = DEFAULT_RESULT_LIMIT) {
  const source = String(html || '');
  const links = [];
  const anchorPattern = /<a\b([^>]*class=["'][^"']*\b(?:result__a|result-link)\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(source)) && links.length < limit * 3) {
    const href = getAttribute(match[1], 'href');
    const url = safeHttpsUrl(href);
    const title = normalizeText(match[2], 200);
    if (!url || !title) continue;
    if (!links.some((item) => item.url === url)) {
      links.push({ title, url, index: match.index + match[0].length });
    }
  }

  const snippets = [];
  const snippetPattern = /<(?:div|a|td)\b([^>]*class=["'][^"']*\b(?:result__snippet|result-snippet)\b[^"']*["'][^>]*)>([\s\S]*?)<\/(?:div|a|td)>/gi;
  while ((match = snippetPattern.exec(source))) {
    snippets.push({ index: match.index, text: normalizeText(match[2], 1_600) });
  }

  return links.slice(0, limit).map((item) => {
    const snippet = snippets.find((entry) => entry.index >= item.index);
    return {
      title: item.title,
      url: item.url,
      content: snippet ? snippet.text : '',
      publishedDate: ''
    };
  });
}

function validateConfiguredEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(String(value || '').trim());
  } catch {
    throw new Error('WEB_SEARCH_API_URL должен быть корректным HTTPS-адресом.');
  }
  const host = endpoint.hostname.toLowerCase();
  const ipLiteral = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || host === 'localhost' ||
      host.endsWith('.localhost') || host.endsWith('.local') || ipLiteral) {
    throw new Error('WEB_SEARCH_API_URL должен быть публичным HTTPS endpoint без учётных данных и query-параметров.');
  }
  return endpoint;
}

async function readResponseText(response) {
  if (response && typeof response.text === 'function') return response.text();
  if (response && typeof response.json === 'function') return JSON.stringify(await response.json());
  return '';
}

async function searchWithDuckDuckGo(query, fetchImpl) {
  const headers = {
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.8,uk;q=0.6,ru;q=0.5',
    referer: 'https://html.duckduckgo.com/'
  };
  const form = new URLSearchParams({ q: query, kl: 'wt-wt' });
  const endpoints = [DUCKDUCKGO_HTML_URL, DUCKDUCKGO_LITE_URL];
  for (const endpoint of endpoints) {
    let response;
    let html;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      html = await readResponseText(response);
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      if (timedOut) throw new Error('Встроенный поисковик не ответил за 12 секунд. Повторите запрос позже.');
      continue;
    }
    if (!response || !response.ok) continue;
    const results = parseDuckDuckGoHtml(html, DEFAULT_RESULT_LIMIT);
    if (results.length) return results;
  }
  throw new Error(
    'Встроенный поисковик временно не вернул результаты (возможна защита от автоматических запросов). ' +
    'Для стабильной работы настройте WEB_SEARCH_API_URL и, при необходимости, WEB_SEARCH_API_KEY в Render.'
  );
}

async function searchWeb(query, options = {}) {
  const normalized = String(query || '').trim();
  if (normalized.length < 2 || normalized.length > 500) {
    throw new Error('Поисковый запрос должен содержать от 2 до 500 символов.');
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const endpointValue = String(
    options.endpoint !== undefined ? options.endpoint : process.env.WEB_SEARCH_API_URL || ''
  ).trim();

  if (!endpointValue) {
    return searchWithDuckDuckGo(normalized, fetchImpl);
  }

  const endpoint = validateConfiguredEndpoint(endpointValue);
  const apiKey = String(
    options.apiKey !== undefined ? options.apiKey : process.env.WEB_SEARCH_API_KEY || ''
  ).trim();
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (apiKey) headers.authorization = 'Bearer ' + apiKey;

  let response;
  let payload;
  try {
    response = await fetchImpl(endpoint.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: normalized, max_results: DEFAULT_RESULT_LIMIT }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    payload = response && typeof response.json === 'function'
      ? await response.json().catch(() => ({}))
      : {};
  } catch (error) {
    const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new Error(timedOut
      ? 'Поисковый сервис не ответил вовремя.'
      : 'Не удалось связаться с поисковым сервисом.');
  }

  if (!response || !response.ok) {
    if (response && response.status === 429) {
      throw new Error('Поисковый сервис временно ограничил запросы. Попробуйте позже.');
    }
    if (response && (response.status === 401 || response.status === 403)) {
      throw new Error('Поисковый сервис не принял ключ. Проверьте WEB_SEARCH_API_KEY в Render.');
    }
    throw new Error('Поисковый сервис вернул ошибку HTTP ' + Number(response && response.status || 502) + '.');
  }

  const results = normalizeSearchResults(payload);
  if (!results.length) {
    throw new Error('Поисковый сервис ответил без подходящих HTTPS-источников. Проверьте формат его JSON-ответа.');
  }
  return results;
}

function formatSearchResults(query, results) {
  const safeResults = normalizeSearchResults(results);
  if (!safeResults.length) return 'Поиск выполнен, но безопасных HTTPS-источников не найдено.';
  const formatted = safeResults.map((item, index) =>
    (index + 1) + '. ' + item.title + '\nURL: ' + item.url +
    (item.publishedDate ? '\nДата: ' + item.publishedDate : '') +
    (item.content ? '\n' + item.content : '')
  );
  return ('Веб-поиск по запросу: ' + String(query || '').trim() + '\n\n' + formatted.join('\n\n')).slice(0, 6_000);
}

module.exports = {
  formatSearchResults,
  normalizeSearchResults,
  parseDuckDuckGoHtml,
  safeHttpsUrl,
  searchWeb,
  validateConfiguredEndpoint
};
