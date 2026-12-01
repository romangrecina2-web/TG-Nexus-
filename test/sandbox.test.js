'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');

async function withServer(server, callback) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    await callback('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('serves a standalone sandbox with client-side isolated execution', async () => {
  const server = createServer();
  await withServer(server, async (baseUrl) => {
    const pageResponse = await fetch(baseUrl + '/sandbox');
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get('content-type'), /text\/html/i);
    assert.match(pageResponse.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.match(pageResponse.headers.get('content-security-policy'), /frame-src 'self'/);
    assert.equal(pageResponse.headers.get('x-frame-options'), 'DENY');

    const page = await pageResponse.text();
    assert.match(page, /Код JavaScript/);
    assert.match(page, /не отправляет введённый код на Render/);
    assert.match(page, /sandbox-ui\.js/);

    const runtimeResponse = await fetch(baseUrl + '/sandbox-runtime.html');
    assert.equal(runtimeResponse.status, 200);
    assert.match(runtimeResponse.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.match(runtimeResponse.headers.get('content-security-policy'), /worker-src blob:/);
    const runtime = await runtimeResponse.text();
    assert.match(runtime, /event\.source!==window\.parent/);
    assert.match(runtime, /new Worker\(objectUrl\)/);
    assert.match(runtime, /worker\.terminate\(\)/);
    assert.match(runtime, /blocked\('fetch'\)/);

    const scriptResponse = await fetch(baseUrl + '/sandbox-ui.js');
    assert.equal(scriptResponse.status, 200);
    assert.match(scriptResponse.headers.get('content-type'), /javascript/i);
    const script = await scriptResponse.text();
    assert.match(script, /setAttribute\('sandbox','allow-scripts'\)/);
    assert.match(script, /MessageChannel/);
    assert.match(script, /sandbox-runtime\.html/);
    assert.doesNotMatch(script, /fetch\s*\(/);
    assert.doesNotMatch(script, /\/api\//);
  });
});
