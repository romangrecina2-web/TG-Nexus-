'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../model-catalog');

test('model catalogue normalizes provider metadata without guessing missing values', () => {
  const model = catalog.normalizeModel({
    id: 'nvidia/nemotron-example',
    name: 'Nemotron Example',
    description: 'Model description from provider.',
    context_length: 1_000_000,
    pricing: { prompt: '0', completion: '0' },
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    supported_parameters: ['tools', 'reasoning']
  }, 'openrouter');

  assert.equal(model.id, 'nvidia/nemotron-example');
  assert.equal(model.contextLength, 1_000_000);
  assert.equal(model.isFree, true);
  assert.equal(model.supportsReasoning, true);
  assert.equal(model.supportsTools, true);
  assert.deepEqual(model.inputModalities, ['text', 'image']);
  assert.equal(model.throughput, null);
});

test('free filter requires both OpenRouter input and output prices to be known and zero', () => {
  const models = [
    catalog.normalizeModel({ id: 'free', pricing: { prompt: '0', completion: '0' } }, 'openrouter'),
    catalog.normalizeModel({ id: 'paid', pricing: { prompt: '0.000001', completion: '0.000002' } }, 'openrouter'),
    catalog.normalizeModel({ id: 'unknown' }, 'openrouter'),
    catalog.normalizeModel({ id: 'half-free', pricing: { prompt: '0', completion: '0.000001' } }, 'openrouter')
  ];
  assert.deepEqual(catalog.filterModels(models, { free: true }).map((item) => item.id), ['free']);
});

test('model catalogue combines context, modality and reasoning filters', () => {
  const models = [
    catalog.normalizeModel({
      id: 'all-matches', context_length: 1_000_000,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['reasoning']
    }),
    catalog.normalizeModel({
      id: 'small-context', context_length: 32_000,
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['reasoning']
    }),
    catalog.normalizeModel({
      id: 'no-image', context_length: 1_000_000,
      architecture: { input_modalities: ['text'] },
      supported_parameters: ['reasoning']
    })
  ];

  assert.deepEqual(
    catalog.filterModels(models, { minContext: 1_000_000, image: true, reasoning: true }).map((item) => item.id),
    ['all-matches']
  );
});

test('model catalogue sorting keeps unknown values after known values', () => {
  const models = [
    catalog.normalizeModel({ id: 'unknown' }),
    catalog.normalizeModel({ id: 'small', context_length: 32_000 }),
    catalog.normalizeModel({ id: 'large', context_length: 1_000_000 })
  ];
  assert.deepEqual(catalog.sortModels(models, 'context').map((item) => item.id), [
    'large', 'small', 'unknown'
  ]);
});

test('OpenRouter prices are displayed per million tokens', () => {
  assert.equal(catalog.formatPricePerMillion(0), '$0');
  assert.equal(catalog.formatPricePerMillion(0.000001), '$1.00');
  assert.equal(catalog.formatPricePerMillion(null), 'Нет данных');
});

test('NVIDIA NGC Free Endpoint records are matched by publisher and model slug', () => {
  const ids = catalog.extractNvidiaFreeEndpointIds({
    resultTotal: 3,
    results: [{ resources: [
      { name: 'deepseek-v4.1-flash', labels: [
        { key: 'general', values: ['Free Endpoint', 'Chat'], unresolvedValues: ['nim_type_preview', 'playgroundtype_chat'] },
        { key: 'publisher', values: ['deepseek-ai'] }
      ], attributes: [{ key: 'AVAILABLE', value: 'true' }] },
      { name: 'mistral-large-retired', labels: [
        { key: 'general', values: ['Free Endpoint', 'Chat'], unresolvedValues: ['nim_type_preview', 'playgroundtype_chat'] },
        { key: 'publisher', values: ['mistralai'] }
      ], attributes: [{ key: 'AVAILABLE', value: 'false' }] },
      { name: 'partner-only', labels: [
        { key: 'general', values: ['Partner Endpoint'], unresolvedValues: ['nim_type_upgrade_available'] },
        { key: 'publisher', values: ['example'] }
      ] },
      { name: 'free-embedding', labels: [
        { key: 'general', values: ['Free Endpoint', 'Embeddings'], unresolvedValues: ['nim_type_preview'] },
        { key: 'publisher', values: ['example'] }
      ] }
    ] }]
  });
  assert.deepEqual(ids, ['deepseek-ai/deepseek-v4.1-flash']);
  assert.equal(catalog.extractNvidiaFreeEndpointIds({ resultTotal: 1, results: [] }), null);
  assert.equal(catalog.extractNvidiaFreeEndpointIds({ results: 'invalid' }), null);
});

test('unknown free status from providers other than NVIDIA and OpenRouter is not guessed', () => {
  const model = catalog.normalizeModel({ id: 'example/model' }, 'custom-provider');
  assert.equal(model.isFree, false);
  assert.deepEqual(catalog.filterModels([model], { free: true }), []);
});

test('NaraRouter pricing uses allow-list, explicit free flag and Rupiah units',()=>{const merged=catalog.mergeNaraRouterPricing([{id:'glm-flash'},{id:'paid'}],[{alias:'GLM-FLASH',display_name:'GLM Flash',is_free:true,input_credit_per_1k:.55714189,output_credit_per_1k:1.82,max_context_tokens:256000,reasoning:true,supports_vision:true,supports_pdf_input:true},{alias:'paid',is_free:false,input_credit_per_1k:1.25,output_credit_per_1k:2.5},{alias:'unauthorized',is_free:true}]);assert.deepEqual(merged.map(x=>x.id),['glm-flash','paid']);const free=catalog.normalizeModel(merged[0],'nararouter'),paid=catalog.normalizeModel(merged[1],'nararouter');assert.equal(free.name,'GLM Flash');assert.equal(free.isFree,true);assert.equal(free.contextLength,256000);assert.deepEqual(free.inputModalities,['text','image','file']);assert.equal(free.promptPrice,null);assert.equal(paid.isFree,false);assert.equal(catalog.normalizeModel({id:'unknown'},'nararouter').isFree,null);assert.equal(catalog.formatNaraPricePerMillion(.55714189),'Rp 557');assert.equal(catalog.formatNaraPricePerMillion(1.82),'Rp 1 820');assert.deepEqual(catalog.filterModels([free,paid],{free:true}).map(x=>x.id),['glm-flash']);assert.deepEqual(catalog.sortModels([catalog.normalizeModel({id:'unknown'},'nararouter'),catalog.normalizeModel({id:'high',input_credit_per_1k:2,output_credit_per_1k:3},'nararouter'),catalog.normalizeModel({id:'low',input_credit_per_1k:.1,output_credit_per_1k:.2},'nararouter')],'price').map(x=>x.id),['low','high','unknown']);});
