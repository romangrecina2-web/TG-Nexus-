'use strict';

const crypto = require('node:crypto');

function createLocalSandboxAgent(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const randomToken = () => crypto.randomBytes(32).toString('base64url');
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
  const tickets = new Map();
  const sessions = new Map();
  const sessionsByUser = new Map();
  const maxCodeLength = 50_000;
  const maxOutputLength = 10_000;
  const maxQueuedJobs = 3;
  const leaseTimeoutMs = Math.max(10_000, Math.min(10 * 60_000, Number(options.leaseTimeoutMs) || 120_000));
  const leaseCheckMs = Math.max(10, Math.min(60_000, Number(options.leaseCheckMs) || 15_000));

  function cleanupTickets() {
    const time = now();
    for (const [key, value] of tickets) {
      if (value.expiresAt <= time) tickets.delete(key);
    }
  }

  function createPairingUrl(userId, baseUrl) {
    const id = String(userId || '');
    if (!/^\d{1,20}$/.test(id)) return '';
    let base;
    try {
      base = new URL(String(baseUrl || options.publicBaseUrl || ''));
    } catch {
      return '';
    }
    if (base.protocol !== 'https:' || base.username || base.password) return '';

    cleanupTickets();
    for (const [key, value] of tickets) {
      if (value.userId === id) tickets.delete(key);
    }
    const ticket = randomToken();
    tickets.set(digest(ticket), { userId: id, expiresAt: now() + 5 * 60_000 });
    const url = new URL('/sandbox-agent', base);
    url.hash = 'ticket=' + encodeURIComponent(ticket);
    return url.toString();
  }

  function closeSession(session, reason = 'Локальный исполнитель отключён.') {
    if (!session || session.closed) return;
    session.closed = true;
    clearTimeout(session.waiter && session.waiter.timer);
    if (session.waiter) {
      session.waiter.resolve(null);
      session.waiter = null;
    }
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      clearInterval(pending.leaseTimer);
      pending.resolve({ status: 'offline', output: reason });
    }
    session.pending.clear();
    session.queue.length = 0;
    sessions.delete(session.tokenHash);
    if (sessionsByUser.get(session.userId) === session.tokenHash) {
      sessionsByUser.delete(session.userId);
    }
  }

  function connect(ticket) {
    const raw = String(ticket || '');
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(raw)) return null;
    cleanupTickets();
    const key = digest(raw);
    const entry = tickets.get(key);
    if (!entry || entry.expiresAt <= now()) return null;
    tickets.delete(key);

    const previousKey = sessionsByUser.get(entry.userId);
    if (previousKey) closeSession(sessions.get(previousKey), 'Исполнитель был переподключён с другого окна.');
    const token = randomToken();
    const tokenHash = digest(token);
    sessions.set(tokenHash, {
      tokenHash,
      userId: entry.userId,
      connectedAt: now(),
      lastSeenAt: now(),
      expiresAt: now() + 24 * 60 * 60_000,
      queue: [],
      pending: new Map(),
      waiter: null,
      closed: false
    });
    sessionsByUser.set(entry.userId, tokenHash);
    return { sessionToken: token };
  }

  function getSession(token) {
    const raw = String(token || '');
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(raw)) return null;
    const session = sessions.get(digest(raw));
    if (!session || session.closed) return null;
    if (session.expiresAt <= now()) {
      closeSession(session, 'Срок сессии локального исполнителя истёк.');
      return null;
    }
    session.lastSeenAt = now();
    session.expiresAt = now() + 24 * 60 * 60_000;
    return session;
  }

  function isSessionValid(token) {
    return Boolean(getSession(token));
  }

  function isConnected(userId) {
    const key = sessionsByUser.get(String(userId));
    const session = key && sessions.get(key);
    return Boolean(session && !session.closed && now() - session.lastSeenAt <= leaseTimeoutMs);
  }

  function waitForTask(token, waitMs = 20_000) {
    const session = getSession(token);
    if (!session) return Promise.resolve(null);
    if (session.queue.length) return Promise.resolve({ job: session.queue.shift() });
    if (session.waiter) return Promise.resolve(null);

    const duration = Math.max(1_000, Math.min(25_000, Math.round(Number(waitMs) || 20_000)));
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        if (session.waiter === waiter) session.waiter = null;
        session.lastSeenAt = now();
        resolve(null);
      }, duration);
      session.waiter = waiter;
    });
  }

  function execute(userId, code, executionOptions = {}) {
    const id = String(userId || '');
    if (typeof code !== 'string' || !code.trim()) {
      return Promise.resolve({ status: 'error', output: 'Пустой JavaScript-код.' });
    }
    if (code.length > maxCodeLength) {
      return Promise.resolve({ status: 'error', output: 'Лимит кода — 50 000 символов.' });
    }

    const sessionKey = sessionsByUser.get(id);
    const session = sessionKey && sessions.get(sessionKey);
    if (!session || session.closed || now() - session.lastSeenAt > leaseTimeoutMs) {
      return Promise.resolve({
        status: 'offline',
        output: 'Локальный исполнитель не подключён. Включите песочницу в /settings и подключите устройство по ссылке от бота.'
      });
    }
    if (session.pending.size >= maxQueuedJobs) {
      return Promise.resolve({ status: 'busy', output: 'Локальная песочница занята. Дождитесь завершения текущих задач.' });
    }

    const jobId = crypto.randomUUID();
    const timeoutMs = Math.max(1_000, Math.min(3_600_000, Math.round(Number(executionOptions.timeoutMs) || 60_000)));
    return new Promise((resolve) => {
      const pending = {
        resolve,
        leaseTimer: null,
        timer: setTimeout(() => {
          session.pending.delete(jobId);
          clearInterval(pending.leaseTimer);
          resolve({ status: 'timeout', output: 'Превышено время ожидания локального исполнителя.' });
        }, timeoutMs + 15_000)
      };
      pending.leaseTimer = setInterval(() => {
        if (session.closed) {
          clearInterval(pending.leaseTimer);
          return;
        }
        if (now() - session.lastSeenAt > leaseTimeoutMs) {
          closeSession(session, 'Связь с локальным устройством потеряна.');
        }
      }, leaseCheckMs);
      if (pending.leaseTimer && typeof pending.leaseTimer.unref === 'function') pending.leaseTimer.unref();
      session.pending.set(jobId, pending);
      const job = { id: jobId, code, timeoutMs };
      if (session.waiter) {
        const waiter = session.waiter;
        session.waiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve({ job });
      } else {
        session.queue.push(job);
      }
    });
  }

  function complete(token, jobId, result = {}) {
    const session = getSession(token);
    if (!session) return false;
    const id = String(jobId || '');
    const pending = session.pending.get(id);
    if (!pending) return false;
    session.pending.delete(id);
    clearTimeout(pending.timer);
    clearInterval(pending.leaseTimer);
    const status = ['ok', 'error', 'timeout', 'stopped'].includes(result.status)
      ? result.status
      : 'error';
    const output = String(result.output || '').slice(0, maxOutputLength);
    pending.resolve({ status, output });
    return true;
  }

  function disconnect(token) {
    const session = getSession(token);
    if (!session) return false;
    closeSession(session);
    return true;
  }

  function disconnectUser(userId) {
    const key = sessionsByUser.get(String(userId));
    const session = key && sessions.get(key);
    if (session) closeSession(session);
    for (const [ticket, value] of tickets) {
      if (value.userId === String(userId)) tickets.delete(ticket);
    }
    return Boolean(session);
  }

  return {
    createPairingUrl,
    connect,
    waitForTask,
    isSessionValid,
    execute,
    complete,
    disconnect,
    disconnectUser,
    isConnected
  };
}

module.exports = { createLocalSandboxAgent };
