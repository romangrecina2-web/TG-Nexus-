'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeSearchResults,
  parseDuckDuckGoHtml,
  searchWeb
} = require('../web-search');

test('normalizes common search API response formats and rejects unsafe URLs', () => {
  const results = normalizeSearchResults({
    web: {
      results: [
        { title: 'First', url: 'https://example.com/one', description: 'First excerpt.' },
        { title: 'Unsafe', url: 'http://example.com/two' },
        { title: 'Second', link: 'https://example.com/three', snippet: 'Second excerpt.', date: '2026-11-29' }
      ]
    }
  });
  assert.deepEqual(results, [
    { title: 'First', url: 'https://example.com/one', content: 'First excerpt.', publishedDate: '' },
    { title: 'Second', url: 'https://example.com/three', content: 'Second excerpt.', publishedDate: '2026-11-29' }
  ]);
});

test('parses DuckDuckGo HTML results and resolves redirect URLs', () => {
  const target = encodeURIComponent('https://example.com/article');
  const html = '<div class="result">' +
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=' + target + '&rut=test">A &amp; B</a>' +
    '<a class="result__snippet">A useful &quot;excerpt&quot;.</a></div>';
  const results = parseDuckDuckGoHtml(html);
  assert.equal(results.length, 1);
  assert.equal(results[0].title, 'A & B');
  assert.equal(results[0].url, 'https://example.com/article');
  assert.equal(results[0].content, 'A useful "excerpt".');
});

test('uses built-in DuckDuckGo search when no external search API is configured', async () => {
  const calls = [];
  const html = '<div class="result"><a class="result__a" href="https://example.com/today">Today</a>' +
    '<a class="result__snippet">A fresh source.</a></div>';
  const results = await searchWeb('today date', {
    endpoint: '',
    fetchImpl: async (url, request) => {
      calls.push({ url, request });
      return { ok: true, status: 200, text: async () => html };
    }
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://html.duckduckgo.com/html/');
  assert.equal(calls[0].request.method, 'POST');
  assert.match(calls[0].request.body, /q=today\+date/);
  assert.equal(results[0].url, 'https://example.com/today');
});

test('uses the configured JSON search endpoint when one is provided', async () => {
  let requestSeen;
  const results = await searchWeb('current fact', {
    endpoint: 'https://search.example/v1/search',
    apiKey: 'server-only-test-key',
    fetchImpl: async (url, request) => {
      requestSeen = { url, request };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          organic: [{ title: 'Fact', link: 'https://example.com/fact', snippet: 'Verified excerpt.' }]
        })
      };
    }
  });

  assert.equal(requestSeen.url, 'https://search.example/v1/search');
  assert.equal(requestSeen.request.headers.authorization, 'Bearer server-only-test-key');
  assert.deepEqual(JSON.parse(requestSeen.request.body), {
    query: 'current fact',
    max_results: 5
  });
  assert.equal(results[0].url, 'https://example.com/fact');
  assert.equal(results[0].content, 'Verified excerpt.');
});

test('reports a clear error when the built-in search is blocked or returns a challenge page', async () => {
  const error = await searchWeb('blocked query', {
    endpoint: '',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>challenge</html>' })
  }).then(() => null, (value) => value);

  assert.ok(error instanceof Error);
  assert.match(error.message, /встроенный поисковик/i);
  assert.match(error.message, /WEB_SEARCH_API_URL/);
});
