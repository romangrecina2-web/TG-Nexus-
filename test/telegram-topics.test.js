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
    assert.equal(await bot.ensureTelegramTopic(246810, 'welcome', 'Welcome'), null);
    assert.equal(apiCalls.length, 0, 'topics stay disabled until Telegram confirms setMySettings');
    assert.equal(bot.setTelegramTopicsEnabled(true), true);
    const user = bot.store.getUser(246810);
    user.chats = [
      { id: 'chat-one', title: 'Chat 1', model: 'test/model', createdAt: 1, updatedAt: 1, messages: [] },
      { id: 'chat-two', title: 'Chat 2', model: 'test/model', createdAt: 2, updatedAt: 2, messages: [] }
    ];
    bot.store.save();

    const [welcomeThread, duplicateWelcomeThread] = await Promise.all([
      bot.ensureTelegramTopic(246810, 'welcome', 'Welcome'),
      bot.ensureTelegramTopic(246810, 'welcome', 'Welcome')
    ]);
    assert.equal(duplicateWelcomeThread, welcomeThread,
      'parallel requests for the same topic must share one creation');

    const [firstChatThread, duplicateFirstChatThread] = await Promise.all([
      bot.ensureTelegramTopic(246810, 'chat', 'Chat 1', 'chat-one'),
      bot.ensureTelegramTopic(246810, 'chat', 'Chat 1', 'chat-one')
    ]);
    assert.equal(duplicateFirstChatThread, firstChatThread,
      'parallel requests for one internal chat must share one creation');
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


test('incoming messages in different Telegram topics use isolated internal chat histories and replies stay in their topic', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-topic-routing-'));
  const sent = [];
  let messageId = 0;
  const bot = createBotChat({
    botToken: 'test-bot-token',
    apiBaseUrl: 'https://provider.example/v1',
    defaultModel: 'test/model-a',
    encryptionKey: 'ab'.repeat(32),
    dataDir,
    telegramTopicsEnabled: true,
    sendTelegramMessage: async (chatId, text, options = {}) => {
      const record = { kind: 'text', chatId, text, options, message_id: ++messageId };
      sent.push(record);
      return record;
    },
    sendTelegramRichMessage: async (chatId, richMessage, options = {}) => {
      const record = { kind: 'rich', chatId, richMessage, options, message_id: ++messageId };
      sent.push(record);
      return record;
    },
    deleteTelegramMessage: async () => true,
    fetchImpl: async (url, request) => {
      assert.equal(String(url), 'https://provider.example/v1/chat/completions');
      const body = JSON.parse(request.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: 'Ответ для: ' + body.messages.at(-1).content } }]
        })
      };
    }
  });

  try {
    const user = bot.store.getUser(246810);
    user.apiKey = 'test-provider-key';
    user.model = 'test/model-a';
    user.modelExplicit = true;
    user.activeChatId = 'chat-two';
    user.chats = [
      { id: 'chat-one', title: 'Chat 1', model: 'test/model-a', createdAt: 1, updatedAt: 1, messages: [] },
      { id: 'chat-two', title: 'Chat 2', model: 'test/model-a', createdAt: 2, updatedAt: 2, messages: [] }
    ];
    user.telegramTopics = {
      welcome: 700,
      settings: 701,
      chats: { 'chat-one': 702, 'chat-two': 703 }
    };
    bot.store.save();

    assert.equal(bot.startUpdateWorker(async (update) => bot.handleMessage(update.message), {
      concurrency: 2,
      maxAttempts: 2
    }), true);

    const firstMessage = {
      message_id: 10,
      message_thread_id: 702,
      text: 'Вопрос для первого чата',
      chat: { id: 246810, type: 'private' },
      from: { id: 246810, is_bot: false }
    };
    const secondMessage = {
      message_id: 11,
      message_thread_id: 703,
      text: 'Вопрос для второго чата',
      chat: { id: 246810, type: 'private' },
      from: { id: 246810, is_bot: false }
    };
    bot.enqueueUpdate({ update_id: 8001, message: firstMessage });
    bot.enqueueUpdate({ update_id: 8002, message: secondMessage });

    const deadline = Date.now() + 6_000;
    while (bot.getWorkerStats().total > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(bot.getWorkerStats().total, 0, 'both Telegram updates should complete');

    const stored = bot.store.getUser(246810);
    const chatOne = stored.chats.find((chat) => chat.id === 'chat-one');
    const chatTwo = stored.chats.find((chat) => chat.id === 'chat-two');
    assert.deepEqual(chatOne.messages.map((item) => item.content), [
      'Вопрос для первого чата',
      'Ответ для: Вопрос для первого чата'
    ]);
    assert.deepEqual(chatTwo.messages.map((item) => item.content), [
      'Вопрос для второго чата',
      'Ответ для: Вопрос для второго чата'
    ]);
    assert.ok(sent.some((item) => item.options.message_thread_id === 702));
    assert.ok(sent.some((item) => item.options.message_thread_id === 703));
    assert.ok(sent.every((item) => [702, 703].includes(item.options.message_thread_id)),
      'no bot reply should leak into General or another topic');
  } finally {
    await bot.stopUpdateWorker({ timeoutMs: 1_000 });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
