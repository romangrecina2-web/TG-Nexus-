'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotChat } = require('../bot-chat');

function privateMessage(text, userId = 246810) {
  return {
    message_id: 1,
    text,
    chat: { id: userId, type: 'private' },
    from: { id: userId, is_bot: false }
  };
}

test('AI receives the selected GitHub MCP tools, executes a read operation and closes the MCP session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-nexus-github-'));
  const providerRequests = [];
  const toolCalls = [];
  const sessionClosed = [];
  let round = 0;
  const selectedRepository = 'tetor/example-repository';
  const githubConnector = {
    async createAiSession(userId) {
      assert.equal(String(userId), '246810');
      return {
        tools: [{
          type: 'function',
          function: {
            name: 'github__get_file_contents',
            description: 'Read a file from the selected GitHub repository.',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path']
            }
          }
        }],
        async callTool(name, args) {
          toolCalls.push({ name, args });
          assert.equal(name, 'github__get_file_contents');
          assert.equal(args.path, 'src/index.js');
          return 'export const answer = 42;';
        },
        async close() {
          sessionClosed.push(true);
        }
      };
    }
  };

  const bot = createBotChat({
    botToken: 'test-bot-token',
    apiBaseUrl: 'https://provider.example/v1',
    defaultModel: 'test/model-a',
    encryptionKey: 'cd'.repeat(32),
    dataDir: dir,
    githubConnector,
    sendTelegramMessage: async (chatId, text, options) => ({
      message_id: 1, chat: { id: chatId }, text, options: options || {}
    }),
    sendTelegramRichMessage: async (chatId, richMessage, options) => ({
      message_id: 2, chat: { id: chatId }, richMessage, options: options || {}
    }),
    fetchImpl: async (url, request) => {
      assert.equal(String(url), 'https://provider.example/v1/chat/completions');
      const payload = JSON.parse(request.body);
      providerRequests.push(payload);
      if (round++ === 0) {
        assert.ok(payload.messages[0].content.includes(selectedRepository));
        assert.ok(payload.tools.some((tool) =>
          tool.type === 'function' &&
          tool.function.name === 'github__get_file_contents'));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_github_read_1',
                  type: 'function',
                  function: {
                    name: 'github__get_file_contents',
                    arguments: JSON.stringify({ path: 'src/index.js' })
                  }
                }]
              },
              finish_reason: 'tool_calls'
            }]
          })
        };
      }

      const toolResult = payload.messages.find((item) =>
        item.role === 'tool' && item.tool_call_id === 'call_github_read_1');
      assert.ok(toolResult);
      assert.match(toolResult.content, /export const answer = 42/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: 'The selected file exports 42.' } }]
        })
      };
    }
  });

  try {
    await bot.setApiKey(246810, 'test-provider-key', 'https://provider.example/v1');
    const user = bot.store.getUser(246810);
    user.githubConnector = {
      enabled: true,
      login: 'tetor',
      selectedRepository: { id: 123, fullName: selectedRepository }
    };
    bot.store.save();

    await bot.handleMessage(privateMessage('Read src/index.js from my GitHub repository.'));

    assert.equal(providerRequests.length, 2);
    assert.equal(toolCalls.length, 1);
    assert.equal(sessionClosed.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
