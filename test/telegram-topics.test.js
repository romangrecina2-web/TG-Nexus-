'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotChat } = require('../bot-chat');

test('Telegram Topics are created once, kept separate per chat and used for outbound messages', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-topics-'));
  const apiCalls = [];
  let nextThreadId = 700;
  const bot = createBotChat({
    botToken: 'test-bot-token',
    encryptionKey: 'ef'.repeat(32),
    dataDir,
    telegramApiCall: async (method, payload) => {
      apiCalls.push({ method, payload });
      if (method === 'createForumTopic') {
        nextThreadId += 1;
        return { message_thread_id: nextThreadId, name: payload.name };
      }
      if (method === 'sendMessage') {
        return { message_id: apiCalls.length, chat: { id: payload.chat_id }, text: payload.text };
      }
      throw new Error('Unexpected Telegram API method: ' + method);
    }
  });

  try {
    assert.equal(bot.setTelegramTopicsEnabled(true), true);
    const user = bot.store.getUser(246810);
    user.chats = [
      { id: 'chat-one', title: 'Chat 1', model: 'test/model', createdAt: 1, updatedAt: 1, messages: [] },
      { id: 'chat-two', title: 'Chat 2', model: 'test/model', createdAt: 2, updatedAt: 2, messages: [] }
    ];
    bot.store.save();

    const welcomeThread = await bot.ensureTelegramTopic(246810, 'welcome', 'Welcome');
    assert.equal(await bot.ensureTelegramTopic(246810, 'welcome', 'Welcome'), welcomeThread);

    const firstChatThread = await bot.ensureTelegramTopic(246810, 'chat', 'Chat 1', 'chat-one');
    const secondChatThread = await bot.ensureTelegramTopic(246810, 'chat', 'Chat 2', 'chat-two');
    assert.notEqual(firstChatThread, secondChatThread);

    const createCalls = apiCalls.filter((call) => call.method === 'createForumTopic');
    assert.equal(createCalls.length, 3, 'Welcome and two chat topics should each be created once');

    await bot.withMessageThread(firstChatThread, () =>
      bot.sendMessage(246810, 'Reply in Chat 1'));

    const sent = apiCalls.filter((call) => call.method === 'sendMessage').at(-1);
    assert.equal(sent.payload.message_thread_id, firstChatThread);
    assert.equal(sent.payload.chat_id, 246810);

    const savedUser = bot.store.getUser(246810);
    assert.equal(savedUser.telegramTopics.welcome, welcomeThread);
    assert.equal(savedUser.telegramTopics.chats['chat-one'], firstChatThread);
    assert.equal(savedUser.telegramTopics.chats['chat-two'], secondChatThread);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
