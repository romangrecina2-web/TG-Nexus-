'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalSandboxAgent } = require('../local-sandbox-agent');

function getTicket(url) {
  return new URLSearchParams(new URL(url).hash.replace(/^#/, '')).get('ticket');
}

test('pairs a device with a one-time expiring ticket', () => {
  let now = 10_000;
  const agent = createLocalSandboxAgent({ now: () => now });
  const url = agent.createPairingUrl(123456, 'https://service.example');
  assert.match(url, /^https:\/\/service\.example\/sandbox-agent#ticket=/);
  const ticket = getTicket(url);
  assert.ok(ticket);
  assert.equal(agent.connect('invalid-ticket'), null);

  const connection = agent.connect(ticket);
  assert.ok(connection && connection.sessionToken);
  assert.equal(agent.connect(ticket), null);
  assert.equal(agent.isConnected(123456), true);
  assert.equal(agent.isSessionValid(connection.sessionToken), true);

  agent.disconnect(connection.sessionToken);
  assert.equal(agent.isConnected(123456), false);
  assert.equal(agent.isSessionValid(connection.sessionToken), false);

  const expiringUrl = agent.createPairingUrl(123456, 'https://service.example');
  now += 5 * 60_000 + 1;
  assert.equal(agent.connect(getTicket(expiringUrl)), null);
});

test('delivers JavaScript to the connected device and resolves the model tool result', async () => {
  const agent = createLocalSandboxAgent();
  const url = agent.createPairingUrl('700001', 'https://service.example');
  const connection = agent.connect(getTicket(url));
  const pending = agent.execute('700001', 'console.log(6 * 7); return 42;', { timeoutMs: 5_000 });
  const delivery = await agent.waitForTask(connection.sessionToken, 1_000);
  assert.ok(delivery && delivery.job);
  assert.equal(delivery.job.code, 'console.log(6 * 7); return 42;');
  assert.equal(delivery.job.timeoutMs, 5_000);

  assert.equal(agent.complete(connection.sessionToken, delivery.job.id, {
    status: 'ok',
    output: '42'
  }), true);
  assert.deepEqual(await pending, { status: 'ok', output: '42' });
  assert.equal(agent.complete(connection.sessionToken, delivery.job.id, {
    status: 'ok', output: 'duplicate'
  }), false);
});

test('refuses unconnected execution and resolves pending tasks when a device disconnects', async () => {
  const agent = createLocalSandboxAgent();
  assert.equal((await agent.execute('700002', '1 + 1')).status, 'offline');

  const url = agent.createPairingUrl('700002', 'https://service.example');
  const connection = agent.connect(getTicket(url));
  const pending = agent.execute('700002', 'while (true) {}');
  assert.equal(agent.disconnectUser('700002'), true);
  assert.deepEqual(await pending, {
    status: 'offline',
    output: 'Локальный исполнитель отключён.'
  });
  assert.equal(agent.isSessionValid(connection.sessionToken), false);
});

test('resolves an in-flight AI task when the browser executor stops sending heartbeats', async () => {
  let now = 10_000;
  const agent = createLocalSandboxAgent({
    now: () => now,
    leaseTimeoutMs: 10_000,
    leaseCheckMs: 5
  });
  const url = agent.createPairingUrl('700004', 'https://service.example');
  const connection = agent.connect(getTicket(url));
  const pending = agent.execute('700004', 'while (true) {}', { timeoutMs: 60_000 });
  const task = await agent.waitForTask(connection.sessionToken, 1_000);
  assert.ok(task && task.job);

  now += 10_001;
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.deepEqual(await pending, {
    status: 'offline',
    output: 'Связь с локальным устройством потеряна.'
  });
  assert.equal(agent.isSessionValid(connection.sessionToken), false);
});

test('enforces JavaScript size and pending task limits', async () => {
  const agent = createLocalSandboxAgent();
  const url = agent.createPairingUrl('700003', 'https://service.example');
  const connection = agent.connect(getTicket(url));
  assert.equal((await agent.execute('700003', 'x'.repeat(50_001))).status, 'error');

  const first = agent.execute('700003', 'first');
  const second = agent.execute('700003', 'second');
  const third = agent.execute('700003', 'third');
  const fourth = await agent.execute('700003', 'fourth');
  assert.equal(fourth.status, 'busy');

  agent.disconnect(connection.sessionToken);
  assert.equal((await first).status, 'offline');
  assert.equal((await second).status, 'offline');
  assert.equal((await third).status, 'offline');
});
