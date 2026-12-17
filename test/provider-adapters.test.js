'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../provider-catalog');
const adapters = require('../provider-adapters');

test('catalog contains 31 unique HTTPS provider profiles', () => {
  assert.equal(catalog.length, 31);
  assert.equal(new Set(catalog.map((item) => item.id)).size, 31);
  assert.equal(new Set(catalog.map((item) => item.url)).size, 31);
  for (const provider of catalog) {
    assert.ok(provider.name);
    assert.ok(provider.url.startsWith('https://'), provider.id);
    assert.ok(['openai', 'anthropic', 'responses'].includes(provider.protocol));
    assert.ok(['bearer', 'key', 'api-key', 'x-api-key'].includes(provider.authType));
  }
});

test('OpenAI-compatible profile builds Chat Completions with Bearer auth', () => {
  const profile = catalog.find((item) => item.id === 'deepseek');
  const request = adapters.buildChatRequest(profile, {
    apiKey: 'deepseek-test-key',
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'Hello' }],
    maxTokens: 256,
    temperature: 0.2,
    stream: false
  }, false);

  assert.equal(request.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer deepseek-test-key');
  assert.equal(request.body.model, 'deepseek-chat');
  assert.equal(request.body.max_tokens, 256);
  assert.equal(request.body.temperature, 0.2);
  assert.equal(request.body.messages[0].content, 'Hello');
});

test('OpenAI GPT-6.2 Astra Pro alias uses Responses API with pro reasoning mode', () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const request = adapters.buildModelRequest(openai, {
    apiKey: 'openai-test-key',
    model: 'openai/gpt-6.2-astra-pro',
    messages: [
      { role: 'system', content: 'Follow the system rules.' },
      { role: 'user', content: 'Review this patch.' },
      { role: 'assistant', content: 'I will inspect it.' },
      { role: 'user', content: 'Now identify the regression.' }
    ],
    maxTokens: 700,
    reasoningEffort: 'xhigh',
    temperature: 0.2
  }, false);

  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(request.protocol, 'responses');
  assert.equal(request.headers.Authorization, 'Bearer openai-test-key');
  assert.equal(request.body.model, 'gpt-6.2-astra');
  assert.equal(request.body.max_output_tokens, 700);
  assert.deepEqual(request.body.reasoning, { mode: 'pro', effort: 'xhigh' });
  assert.equal(request.body.instructions, 'Follow the system rules.');
  assert.deepEqual(request.body.input, [
    { role: 'user', content: 'Review this patch.' },
    { role: 'assistant', content: 'I will inspect it.' },
    { role: 'user', content: 'Now identify the regression.' }
  ]);
  assert.equal(request.body.temperature, undefined);

  const normalized = adapters.normalizePayload(openai, {
    id: 'resp_test',
    model: 'gpt-6.2-astra',
    output: [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'The regression is fixed.' }]
    }],
    usage: { input_tokens: 17, output_tokens: 9 }
  }, request.protocol);
  assert.equal(normalized.choices[0].message.content, 'The regression is fixed.');
  assert.equal(normalized.usage.total_tokens, 26);
});

test('Responses API normalization accepts text content parts from compatible endpoints', () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const normalized = adapters.normalizePayload(openai, {
    output: [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Text part from a compatible Responses endpoint.' }]
    }]
  }, 'responses');

  assert.equal(
    normalized.choices[0].message.content,
    'Text part from a compatible Responses endpoint.'
  );
});

test('OpenRouter keeps its own GPT-6.2 Astra Pro model ID and Chat Completions route', () => {
  const openrouter = catalog.find((item) => item.id === 'openrouter');
  const request = adapters.buildModelRequest(openrouter, {
    apiKey: 'openrouter-test-key',
    model: 'openai/gpt-6.2-astra-pro',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);

  assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(request.body.model, 'openai/gpt-6.2-astra-pro');
  assert.equal(request.protocol, 'openai');
});

test('provider-specific authorization headers are applied', () => {
  const clarifai = catalog.find((item) => item.id === 'clarifai');
  const anthropic = catalog.find((item) => item.id === 'anthropic');
  assert.equal(adapters.authHeaders(clarifai, 'pat-test', false).Authorization, 'Key pat-test');
  assert.equal(adapters.authHeaders(anthropic, 'sk-ant-test', false)['x-api-key'], 'sk-ant-test');
  assert.equal(adapters.authHeaders(anthropic, 'sk-ant-test', false)['anthropic-version'], '2023-06-01');
});

test('Anthropic profile builds native Messages API and normalizes its response', () => {
  const profile = catalog.find((item) => item.id === 'anthropic');
  const request = adapters.buildChatRequest(profile, {
    apiKey: 'anthropic-test-key',
    model: 'claude-sonnet-test',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' }
    ],
    maxTokens: 512,
    temperature: 0.4,
    stream: false
  }, false);

  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(request.headers['x-api-key'], 'anthropic-test-key');
  assert.equal(request.body.system, 'You are helpful.');
  assert.equal(request.body.max_tokens, 512);
  assert.deepEqual(request.body.messages, [{ role: 'user', content: 'Hello' }]);

  const normalized = adapters.normalizePayload(profile, {
    id: 'msg_test',
    model: 'claude-sonnet-test',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Hello from Claude' }],
    usage: { input_tokens: 5, output_tokens: 3 }
  });
  assert.equal(normalized.choices[0].message.content, 'Hello from Claude');
  assert.equal(normalized.choices[0].finish_reason, 'end_turn');
  assert.equal(normalized.usage.prompt_tokens, 5);
  assert.equal(normalized.usage.completion_tokens, 3);
});

test('Anthropic supports local function tools and maps streamed tool_use blocks to OpenAI-style calls', async () => {
  const profile = catalog.find((item) => item.id === 'anthropic');
  const tool = {
    type: 'function',
    function: {
      name: 'sandbox_run_javascript',
      description: 'Run code in an isolated iframe.',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code']
      }
    }
  };
  const request = adapters.buildModelRequest(profile, {
    apiKey: 'anthropic-test-key',
    model: 'claude-sonnet-test',
    messages: [
      { role: 'system', content: 'Use tools when needed.' },
      { role: 'user', content: 'Run 1 + 1.' }
    ],
    tools: [tool],
    stream: true
  }, false);

  assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
  assert.deepEqual(request.body.tools, [{
    name: 'sandbox_run_javascript',
    description: 'Run code in an isolated iframe.',
    input_schema: tool.function.parameters
  }]);

  const normalized = adapters.normalizePayload(profile, {
    id: 'msg_tool_test',
    model: 'claude-sonnet-test',
    stop_reason: 'tool_use',
    content: [
      { type: 'text', text: 'I will calculate this.' },
      { type: 'tool_use', id: 'toolu_123', name: 'sandbox_run_javascript', input: { code: '1 + 1' } }
    ],
    usage: { input_tokens: 9, output_tokens: 6 }
  });
  assert.equal(normalized.choices[0].finish_reason, 'tool_calls');
  assert.equal(normalized.choices[0].message.content, 'I will calculate this.');
  assert.deepEqual(normalized.choices[0].message.tool_calls, [{
    id: 'toolu_123',
    type: 'function',
    function: { name: 'sandbox_run_javascript', arguments: '{"code":"1 + 1"}' }
  }]);

  const encoder = new TextEncoder();
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_stream', name: 'sandbox_run_javascript', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"code":"2 + 2"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' }
  ];
  const source = new Response(new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'));
      }
      controller.close();
    }
  }));
  const streamText = await adapters.normalizeStream(source, profile, 'anthropic').text();
  assert.match(streamText, /"id":"toolu_stream"/);
  assert.match(streamText, /"name":"sandbox_run_javascript"/);
  assert.ok(streamText.includes('"arguments":"{\\\"code\\\":\\\"2 + 2\\\"}"'));
  assert.match(streamText, /"finish_reason":"tool_calls"/);
  assert.match(streamText, /data: \[DONE\]/);
});

test('Anthropic maps assistant tool calls and groups consecutive tool results into one user message', () => {
  const converted = adapters.toAnthropicMessages([
    { role: 'system', content: 'Use available tools.' },
    { role: 'user', content: 'Run two independent checks.' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"one"}' } },
        { id: 'call_2', type: 'function', function: { name: 'sandbox_run_javascript', arguments: '{"code":"1+1"}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'Search result.' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"status":"ok"}' }
  ]);

  assert.equal(converted.system, 'Use available tools.');
  assert.deepEqual(converted.messages, [
    { role: 'user', content: 'Run two independent checks.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'web_search', input: { query: 'one' } },
        { type: 'tool_use', id: 'call_2', name: 'sandbox_run_javascript', input: { code: '1+1' } }
      ]
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'Search result.' },
        { type: 'tool_result', tool_use_id: 'call_2', content: '{"status":"ok"}' }
      ]
    }
  ]);
});

test('Anthropic browser mode adds the provider direct-browser opt-in header', () => {
  const profile = catalog.find((item) => item.id === 'anthropic');
  const browserHeaders = adapters.authHeaders(profile, 'anthropic-test-key', true);
  const serverHeaders = adapters.authHeaders(profile, 'anthropic-test-key', false);

  assert.equal(browserHeaders['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(serverHeaders['anthropic-dangerous-direct-browser-access'], undefined);
});

test('Gemini model catalogue uses native AQ-key authentication and filters out embedding-only models', () => {
  const gemini = catalog.find((item) => item.id === 'gemini');
  const request = adapters.modelsRequest(gemini, 'AQ.test-google-key', false);

  assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
  assert.equal(request.headers['x-goog-api-key'], 'AQ.test-google-key');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.headers['Content-Type'], undefined);

  assert.deepEqual(
    adapters.extractModels(gemini, {
      models: [
        { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-3.8-pro', supportedGenerationMethods: ['generateContent', 'countTokens'] }
      ]
    }),
    ['gemini-3.8-flash', 'gemini-3.8-pro']
  );
});

test('OpenAI-compatible Gemini chat requests keep Bearer auth for legacy AIza keys', () => {
  const gemini = catalog.find((item) => item.id === 'gemini');
  const request = adapters.buildModelRequest(gemini, {
    apiKey: 'AIza.test-google-key',
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Reply with OK.' }],
    stream: false
  }, false);

  assert.equal(request.url,
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer AIza.test-google-key');
  assert.equal(request.headers['x-goog-api-key'], undefined);
  assert.equal(request.body.model, 'gemini-3.8-flash');
});

test('Gemini AQ Authentication Keys use x-goog-api-key for chat and never Bearer', () => {
  const gemini = catalog.find((item) => item.id === 'gemini');
  const request = adapters.buildModelRequest(gemini, {
    apiKey: 'AQ.test-google-key',
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Reply with OK.' }],
    stream: false
  }, false);

  assert.equal(request.url,
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(request.headers['x-goog-api-key'], 'AQ.test-google-key');
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(request.body.model, 'gemini-3.8-flash');
});

test('Perplexity uses the Agent Responses API and its /v1 models endpoint', () => {
  const profile = catalog.find((item) => item.id === 'perplexity');
  const request = adapters.buildModelRequest(profile, {
    apiKey: 'test-key',
    model: 'openai/gpt-5.6-sol',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);
  const models = adapters.modelsRequest(profile, 'test-key', false);

  assert.equal(request.url, 'https://api.perplexity.ai/v1/responses');
  assert.equal(request.protocol, 'responses');
  assert.equal(models.url, 'https://api.perplexity.ai/v1/models');
});

test('Anthropic SSE stream is converted to OpenAI-style chunks', async () => {
  const profile = catalog.find((item) => item.id === 'anthropic');
  const encoder = new TextEncoder();
  const source = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        'event: content_block_delta\n' +
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n' +
        'event: message_delta\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'event: message_stop\n' +
        'data: {"type":"message_stop"}\n\n'
      ));
      controller.close();
    }
  }));

  const converted = adapters.normalizeStream(source, profile);
  const text = await converted.text();
  assert.match(text, /"content":"Hello"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /data: \[DONE\]/);
});


test('direct OpenAI models use Responses API, preserving model IDs and model parameters', () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const request = adapters.buildModelRequest(openai, {
    apiKey: 'openai-test-key',
    model: 'gpt-5.4',
    messages: [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'Hello' }
    ],
    maxTokens: 333,
    temperature: 0.4,
    reasoningEffort: 'high',
    stream: true
  }, false);

  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(request.protocol, 'responses');
  assert.equal(request.body.model, 'gpt-5.4');
  assert.equal(request.body.max_output_tokens, 333);
  assert.equal(request.body.stream, true);
  assert.equal(request.body.instructions, 'Be concise.');
  assert.deepEqual(request.body.input, [{ role: 'user', content: 'Hello' }]);
  assert.deepEqual(request.body.reasoning, { effort: 'high' });
  assert.equal(request.body.temperature, undefined);
});

test('Responses request converts image content and prior function call history', () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const request = adapters.buildModelRequest(openai, {
    apiKey: 'openai-test-key',
    model: 'gpt-4.1',
    messages: [
      { role: 'system', content: 'Inspect images and use tools carefully.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } }
        ]
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_123',
          type: 'function',
          function: { name: 'sandbox_run_javascript', arguments: '{"code":"1+1"}' }
        }]
      },
      { role: 'tool', tool_call_id: 'call_123', name: 'sandbox_run_javascript', content: '{"status":"ok"}' }
    ],
    temperature: 0.4,
    tools: [{
      type: 'function',
      function: {
        name: 'sandbox_run_javascript',
        description: 'Run isolated JavaScript.',
        parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
      }
    }],
    maxToolCalls: 3
  }, false);

  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.deepEqual(request.body.input, [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'Describe this image.' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }
      ]
    },
    {
      type: 'function_call',
      call_id: 'call_123',
      name: 'sandbox_run_javascript',
      arguments: '{"code":"1+1"}'
    },
    { type: 'function_call_output', call_id: 'call_123', output: '{"status":"ok"}' }
  ]);
  assert.deepEqual(request.body.tools, [{
    type: 'function',
    name: 'sandbox_run_javascript',
    description: 'Run isolated JavaScript.',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] }
  }]);
  assert.equal(request.body.max_tool_calls, 3);
  assert.equal(request.body.temperature, 0.4);
});

test('Responses payload normalizes text, function calls and token usage', () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const normalized = adapters.normalizePayload(openai, {
    id: 'resp_test',
    model: 'gpt-5.4',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'I will run a check.' }]
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'sandbox_run_javascript',
        arguments: '{"code":"1+1"}'
      }
    ],
    usage: { input_tokens: 17, output_tokens: 9 }
  }, 'responses');

  assert.equal(normalized.choices[0].message.content, 'I will run a check.');
  assert.equal(normalized.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(normalized.choices[0].message.tool_calls, [{
    id: 'call_1',
    type: 'function',
    function: { name: 'sandbox_run_javascript', arguments: '{"code":"1+1"}' }
  }]);
  assert.deepEqual(normalized.usage, {
    prompt_tokens: 17, completion_tokens: 9, total_tokens: 26
  });
});

test('Responses SSE stream converts text, reasoning and function tool events to Chat Completions chunks', async () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const encoder = new TextEncoder();
  const source = new Response(new ReadableStream({
    start(controller) {
      const events = [
        { type: 'response.output_text.delta', delta: 'Hello' },
        { type: 'response.reasoning_summary_text.delta', delta: 'Checking.' },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: { id: 'fc_item_1', type: 'function_call', call_id: 'call_1', name: 'sandbox_run_javascript', arguments: '' }
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_item_1', delta: '{"code":"1+1"}' },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: { id: 'fc_item_1', type: 'function_call', call_id: 'call_1', name: 'sandbox_run_javascript', arguments: '{"code":"1+1"}' }
        },
        {
          type: 'response.completed',
          response: {
            output: [{
              id: 'fc_item_1', type: 'function_call', call_id: 'call_1',
              name: 'sandbox_run_javascript', arguments: '{"code":"1+1"}'
            }]
          }
        }
      ];
      for (const event of events) {
        controller.enqueue(encoder.encode('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n'));
      }
      controller.close();
    }
  }));

  const converted = adapters.normalizeStream(source, openai, 'responses');
  const text = await converted.text();
  assert.match(text, /"content":"Hello"/);
  assert.ok(text.includes('"reasoning_content":"Checking."'));
  assert.match(text, /"id":"call_1"/);
  assert.match(text, /"name":"sandbox_run_javascript"/);
  assert.ok(text.includes('"arguments":"{\\\"code\\":\\\"1+1\\\"}"'));
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /data: \[DONE\]/);
});

test('custom OpenAI-compatible providers remain on Chat Completions', () => {
  const request = adapters.buildModelRequest({
    id: 'openrouter',
    url: 'https://openrouter.ai/api/v1',
    protocol: 'openai',
    authType: 'bearer'
  }, {
    apiKey: 'openrouter-test-key',
    model: 'openai/gpt-5.4',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);

  assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(request.protocol, 'openai');
  assert.equal(request.body.model, 'openai/gpt-5.4');
});


test('Responses stream emits final-only function calls without corrupting later input events', async () => {
  const openai = catalog.find((item) => item.id === 'openai');
  const encoder = new TextEncoder();
  const source = new Response(new ReadableStream({
    start(controller) {
      const event = {
        type: 'response.completed',
        response: {
          output: [{
            id: 'fc_final',
            type: 'function_call',
            call_id: 'call_final',
            name: 'sandbox_run_javascript',
            arguments: '{"code":"40+2"}'
          }]
        }
      };
      controller.enqueue(encoder.encode('event: response.completed\ndata: ' + JSON.stringify(event) + '\n\n'));
      controller.close();
    }
  }));
  const text = await adapters.normalizeStream(source, openai, 'responses').text();
  assert.match(text, /"id":"call_final"/);
  assert.match(text, /"name":"sandbox_run_javascript"/);
  assert.ok(text.includes('"arguments":"{\\\"code\\":\\\"40+2\\\"}"'));
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /data: \[DONE\]/);
});


test('xAI uses Responses by default and preserves its Chat Completions route', () => {
  const profile = catalog.find((item) => item.id === 'xai');
  const request = adapters.buildModelRequest(profile, {
    apiKey: 'xai-test-key',
    model: 'grok-4.7',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);
  const chat = adapters.buildChatRequest(profile, {
    apiKey: 'xai-test-key',
    model: 'grok-4.7',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);

  assert.equal(request.url, 'https://api.x.ai/v1/responses');
  assert.equal(request.protocol, 'responses');
  assert.equal(chat.url, 'https://api.x.ai/v1/chat/completions');
});

test('Upstage uses Responses only for listed Solar 4 models and falls back to chat for images', () => {
  const profile = catalog.find((item) => item.id === 'upstage');
  const solar = adapters.buildModelRequest(profile, {
    apiKey: 'upstage-test-key',
    model: 'solar-pro4',
    messages: [{ role: 'user', content: 'Solve 2+2.' }],
    reasoningEffort: 'medium'
  }, false);
  const older = adapters.buildModelRequest(profile, {
    apiKey: 'upstage-test-key',
    model: 'solar-pro2',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);
  const image = adapters.buildModelRequest(profile, {
    apiKey: 'upstage-test-key',
    model: 'solar-pro4',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image_url', image_url: { url: 'https://example.test/pic.png' } }] }]
  }, false);

  assert.equal(solar.url, 'https://api.upstage.ai/v1/responses');
  assert.deepEqual(solar.body.reasoning, { effort: 'medium' });
  assert.equal(older.url, 'https://api.upstage.ai/v1/chat/completions');
  assert.equal(image.url, 'https://api.upstage.ai/v1/chat/completions');
});

test('catalog uses documented Cohere and regional DashScope API roots', () => {
  const cohere = catalog.find((item) => item.id === 'cohere');
  const qwen = catalog.find((item) => item.id === 'qwen');
  const cohereRequest = adapters.buildModelRequest(cohere, {
    apiKey: 'cohere-test-key',
    model: 'command-a-plus',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);
  const qwenRequest = adapters.buildModelRequest(qwen, {
    apiKey: 'qwen-test-key',
    model: 'qwen-max',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);

  assert.equal(cohere.url, 'https://api.cohere.ai/compatibility/v1');
  assert.equal(cohereRequest.url, 'https://api.cohere.ai/compatibility/v1/chat/completions');
  assert.equal(qwenRequest.url, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.match(qwen.notice, /регион/i);
});

test('catalog specifies the wire route for every provider and Anthropic uses its models path', () => {
  for (const provider of catalog) {
    assert.ok(provider.url);
    if (provider.protocol === 'anthropic') assert.ok(provider.messagesPath);
    else if (provider.protocol === 'responses') assert.ok(provider.responsesPath);
    else assert.ok(provider.chatPath);
  }
  const anthropic = catalog.find((item) => item.id === 'anthropic');
  assert.equal(adapters.modelsRequest(anthropic, 'anthropic-key', false).url,
    'https://api.anthropic.com/v1/models?limit=100');
});

test('DeepSeek keeps Chat Completions generally and uses Responses only for the listed model', () => {
  const deepseek = catalog.find((item) => item.id === 'deepseek');
  const standard = adapters.buildModelRequest(deepseek, {
    apiKey: 'deepseek-key',
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);
  const responseModel = adapters.buildModelRequest(deepseek, {
    apiKey: 'deepseek-key',
    model: 'deepseek-v4-flash',
    messages: [{ role: 'user', content: 'Hello' }]
  }, false);

  assert.equal(standard.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(responseModel.url, 'https://api.deepseek.com/v1/responses');
});


test('model metadata extraction preserves provider descriptions and capability fields', () => {
  const openrouter = catalog.find((item) => item.id === 'openrouter');
  const records = adapters.extractModelRecords(openrouter, {
    data: [{
      id: 'nvidia/nemotron-example',
      name: 'Nemotron Example',
      description: 'Official catalogue description',
      context_length: 1_000_000,
      pricing: { prompt: '0', completion: '0' },
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['tools', 'reasoning']
    }]
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].description, 'Official catalogue description');
  assert.equal(records[0].context_length, 1_000_000);
  assert.equal(records[0].pricing.prompt, '0');
});

test('OpenRouter single-model detail requests encode the author and slug safely', () => {
  const openrouter = catalog.find((item) => item.id === 'openrouter');
  const request = adapters.modelDetailsRequest(openrouter, 'test-key', 'nvidia/nemotron-3-ultra:free', false);
  assert.equal(request.url,
    'https://openrouter.ai/api/v1/model/nvidia/nemotron-3-ultra%3Afree');
  assert.equal(request.headers.Authorization, 'Bearer test-key');
  assert.throws(() => adapters.modelDetailsRequest(openrouter, 'test-key', 'bad/id/with/extra', false),
    /model ID/i);
});


test('OpenRouter model catalog requests pass validated search and sort options', () => {
  const profile = catalog.find((item) => item.id === 'openrouter');
  const request = adapters.modelsRequest(profile, 'key', false, {
    query: 'nemotron',
    sort: 'context-high-to-low'
  });
  const url = new URL(request.url);
  assert.equal(url.searchParams.get('q'), 'nemotron');
  assert.equal(url.searchParams.get('sort'), 'context-high-to-low');
  const invalid = new URL(adapters.modelsRequest(profile, 'key', false, {
    sort: 'arbitrary-value'
  }).url);
  assert.equal(invalid.searchParams.has('sort'), false);
});

test('Chat Completions never sends the Responses-only max_tool_calls field to catalog providers', () => {
  const profiles = catalog.filter((profile) =>
    profile.protocol === 'openai' && profile.id !== 'openai'
  );
  const tools = [{
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      }
    }
  }];

  for (const profile of profiles) {
    const request = adapters.buildModelRequest(profile, {
      apiKey: 'provider-test-key',
      model: 'provider-test-model',
      messages: [{ role: 'user', content: 'Search for a current fact.' }],
      tools,
      maxToolCalls: 5,
      stream: false
    }, false);

    assert.equal(request.protocol, 'openai', profile.id);
    assert.deepEqual(request.body.tools, tools, profile.id);
    assert.equal(Object.hasOwn(request.body, 'max_tool_calls'), false, profile.id);

    if (profile.id === 'gemini') {
      assert.equal(request.url,
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
      assert.equal(request.headers.Authorization, 'Bearer provider-test-key');
    }
  }

  assert.ok(profiles.some((profile) => profile.id === 'gemini'),
    'The provider-independent test must include Gemini.');
});

test('NVIDIA model catalogue preserves chat models and omits explicit non-chat-only endpoints', () => {
  const nvidia = catalog.find((item) => item.id === 'nvidia');
  const records = adapters.extractModelRecords(nvidia, {
    object: 'list',
    data: [
      { id: 'z-ai/glm-5.3-flash', object: 'model', owned_by: 'z-ai' },
      {
        id: 'nvidia/nemotron-3.5-decision-8b',
        object: 'model',
        owned_by: 'nvidia',
        supported_endpoints: ['/v1/decisions', '/v1/systemone']
      },
      {
        id: 'nvidia/nemotron-chat-test',
        object: 'model',
        owned_by: 'nvidia',
        supported_endpoints: ['/v1/chat/completions']
      }
    ]
  });

  assert.deepEqual(records.map((item) => item.id), [
    'z-ai/glm-5.3-flash',
    'nvidia/nemotron-chat-test'
  ]);
});

test('NaraRouter uses shared OpenAI chat and authenticated models routes',()=>{const n=catalog.find(x=>x.id==='nararouter');assert.ok(n);assert.equal(n.pricingPath,'/api/pricing');const c=adapters.buildModelRequest(n,{apiKey:'sk-nry-test-key',model:'glm-flash',messages:[{role:'user',content:'OK'}],stream:false},false);assert.equal(c.url,'https://router.bynara.id/v1/chat/completions');assert.equal(c.headers.Authorization,'Bearer sk-nry-test-key');const m=adapters.modelsRequest(n,'sk-nry-test-key',false);assert.equal(m.url,'https://router.bynara.id/v1/models');assert.equal(m.headers.Authorization,'Bearer sk-nry-test-key');assert.deepEqual(adapters.extractModelRecords(n,{data:[{alias:'alias'}]}),[{alias:'alias',id:'alias'}]);});
