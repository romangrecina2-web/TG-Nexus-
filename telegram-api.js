'use strict';

const TELEGRAM_API_ROOT = 'https://api.telegram.org';

function telegramBotApiUrl(botToken, method, testServer = false) {
  const token = String(botToken || '').trim();
  const methodName = String(method || '').trim();
  if (!token || /[^A-Za-z0-9:_-]/.test(token)) {
    throw new TypeError('A valid Telegram bot token is required.');
  }
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(methodName)) {
    throw new TypeError('A valid Telegram Bot API method name is required.');
  }
  const testPath = testServer === true ? '/test' : '';
  return TELEGRAM_API_ROOT + '/bot' + token + testPath + '/' + methodName;
}

module.exports = { telegramBotApiUrl };
