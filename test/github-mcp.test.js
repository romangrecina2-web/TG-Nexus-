'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isReadOnlyTool,
  modelToolName,
  restrictToolArguments,
  safeToolSchema
} = require('../connectors/github-mcp');

test('GitHub MCP exposes read-only repository tools and blocks write or cross-repository discovery tools', () => {
  assert.equal(isReadOnlyTool({ name: 'get_file_contents' }), true);
  assert.equal(isReadOnlyTool({ name: 'search_code' }), true);
  assert.equal(isReadOnlyTool({ name: 'issue_read' }), true);
  assert.equal(isReadOnlyTool({ name: 'pull_request_read' }), true);
  assert.equal(isReadOnlyTool({ name: 'create_pull_request' }), false);
  assert.equal(isReadOnlyTool({ name: 'update_file' }), false);
  assert.equal(isReadOnlyTool({ name: 'search_repositories' }), false);
  assert.equal(isReadOnlyTool({ name: 'list_repositories' }), false);
});

test('model tool names are namespaced, deterministic and within provider limits', () => {
  assert.equal(modelToolName('get_file_contents'), 'github__get_file_contents');
  const longName = modelToolName('read_' + 'x'.repeat(200));
  assert.ok(longName.startsWith('github__'));
  assert.ok(longName.length <= 64);
  assert.equal(longName, modelToolName('read_' + 'x'.repeat(200)));
});

test('GitHub search is automatically scoped to the selected repository', () => {
  const selected = { fullName: 'romangrecina2-web/TG-Nexus-' };
  const result = restrictToolArguments('search_issues', { query: 'is:issue bug' }, selected);
  assert.equal(result.query, 'repo:romangrecina2-web/TG-Nexus- is:issue bug');
});

test('GitHub search rejects a query that names another repository', () => {
  const selected = { fullName: 'romangrecina2-web/TG-Nexus-' };
  assert.throws(
    () => restrictToolArguments('search_code', { query: 'repo:someone/else password' }, selected),
    /limited to the repository selected/
  );
});

test('GitHub calls cannot override the selected owner or repository', () => {
  const selected = { fullName: 'romangrecina2-web/TG-Nexus-' };
  assert.throws(
    () => restrictToolArguments('get_file_contents', {
      owner: 'someone-else',
      repo: 'another-repository',
      path: 'README.md'
    }, selected),
    /limited to the repository selected/
  );
});

test('GitHub file reads block private key and environment secret paths but allow example templates', () => {
  const selected = { fullName: 'romangrecina2-web/TG-Nexus-' };
  assert.throws(
    () => restrictToolArguments('get_file_contents', { path: '.env.production' }, selected),
    /blocks direct reading/
  );
  assert.throws(
    () => restrictToolArguments('get_file_contents', { path: 'certs/deploy.pem' }, selected),
    /blocks direct reading/
  );
  assert.doesNotThrow(
    () => restrictToolArguments('get_file_contents', { path: '.env.example' }, selected)
  );
});

test('GitHub tool schemas are normalized to object parameters', () => {
  const normalized = safeToolSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'private-schema-id',
    title: 'Get file contents',
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path']
  });
  assert.equal(normalized.type, 'object');
  assert.deepEqual(normalized.properties, { path: { type: 'string' } });
  assert.deepEqual(normalized.required, ['path']);
  assert.equal(normalized.$schema, undefined);
  assert.equal(normalized.$id, undefined);
  assert.equal(normalized.title, undefined);
  assert.deepEqual(safeToolSchema(null), {
    type: 'object',
    properties: {},
    additionalProperties: false
  });
});
