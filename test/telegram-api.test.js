'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramBotApiUrl } = require('../telegram-api');

test('Telegram Bot API URL uses the dedicated test prefix only when requested', () => {
  const token = '123456:abcdefghijklmnopqrstuvwxyzABCDE';
  assert.equal(
    telegramBotApiUrl(token, 'sendInvoice', true),
    'https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyzABCDE/test/sendInvoice'
  );
  assert.equal(
    telegramBotApiUrl(token, 'sendMessage', false),
    'https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyzABCDE/sendMessage'
  );
});

test('Telegram Bot API URL rejects empty tokens and invalid method paths', () => {
  assert.throws(() => telegramBotApiUrl('', 'sendMessage'), /token/i);
  assert.throws(() => telegramBotApiUrl('123456:token', '../sendMessage'), /method/i);
});
