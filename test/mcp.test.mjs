import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

async function connect(t) {
  const home = await mkdtemp(join(tmpdir(), 'yap-mcp-'));
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  const program = `
    import { serveMcp } from '${new URL('../src/mcp.mjs', import.meta.url)}';
    import { YapError } from '${new URL('../src/protocol.mjs', import.meta.url)}';
    let calls = 0;
    await serveMcp(async request => {
      calls++;
      if (request.sessionID === 'ses_unbound') throw new YapError('UNBOUND', 'Bind first.');
      if (request.sessionID === 'ses_fault') throw new Error('private diagnostic');
      return { ...request, calls };
    });
  `;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--input-type=module', '-e', program],
    cwd: home, env: { HOME: home, YAP_HOME: home },
  }));
  return client;
}

const meta = sessionID => ({ 'ai.opencode/sessionID': sessionID });

test('stdio advertises five strict tools and routes each call by session', async t => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['inbox', 'send', 'status', 'thread', 'who']);
  for (const { inputSchema } of tools) assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(tools.find(tool => tool.name === 'send').inputSchema.required, ['to', 'text']);
  assert.equal(tools.find(tool => tool.name === 'status').inputSchema.properties.emoji.type, 'string');

  const rows = [
    ['ses_A-1', 'who', {}, {}],
    ['ses_B_2', 'send', { to: 'A', text: ' hi ' }, { to: 'A', text: 'hi', kind: 'info', topic: '' }],
    ['ses_A-1', 'inbox', {}, { after: 0, limit: 20, summary: false }],
    ['ses_A-1', 'inbox', { ackIds: [3, 7] }, { ackIds: [3, 7] }],
    ['ses_B_2', 'thread', { id: 9 }, { id: 9, after: 0, limit: 20 }],
    ['ses_A-1', 'status', { state: 'busy' }, { state: 'busy', detail: '' }],
    ['ses_A-1', 'status', { state: 'available', emoji: '👩🏽‍💻', focus: ' Testing ' },
      { state: 'available', detail: '', focus: '👩🏽‍💻 Testing' }],
  ];
  await Promise.all(rows.map(async ([sessionID, tool, args, expected]) => {
    const result = await client.callTool({ name: tool, arguments: args, _meta: meta(sessionID) });
    assert.equal(result.structuredContent.sessionID, sessionID);
    assert.equal(result.structuredContent.tool, tool);
    assert.deepEqual(result.structuredContent.args, expected);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
  }));
});

test('stdio rejects missing or malformed identity and invalid arguments before dispatch', async t => {
  const client = await connect(t);
  const valid = meta('ses_valid');
  await client.callTool({ name: 'who', _meta: valid });
  for (const _meta of [undefined, { sessionID: 'ses_wrong' }, ...[
    null, 7, ['ses_A'], '', 'ses_', 'ses_../a', 'ses_A\n', 'ses_' + 'x'.repeat(129),
  ].map(meta)]) {
    const result = await client.callTool({ name: 'who', _meta });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^UNAUTHORIZED:/);
  }
  for (const [name, args] of [
    ['who', { sessionID: 'ses_other' }], ['send', { to: 'A', text: 'hi', 'private field': true }],
    ['inbox', { limit: 26 }], ['thread', { id: 0 }], ['status', { state: 'private value' }],
    ['status', { state: 'available', emoji: 'private' }],
    ['status', { state: 'available', emoji: '🧪🧪' }],
    ['status', { state: 'available', emoji: '🧪', focus: 'x'.repeat(139) }],
    ['watch', { outcome: 'checked', duplicate: false }],
    ['inbox', { ackIds: [1], wakeSince: 0 }], ['inbox', { ackIds: [1], after: 0 }],
    ['inbox', { ackThrough: 1 }], ['grant', {}],
  ]) {
    const result = await client.callTool({ name, arguments: args, _meta: valid });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal((await client.callTool({ name: 'who', _meta: valid })).structuredContent.calls, 2);
});

test('stdio returns safe domain errors and hides unexpected diagnostics', async t => {
  const client = await connect(t);
  for (const [id, text] of [
    ['ses_unbound', 'UNBOUND: Bind first.'], ['ses_fault', 'UNAVAILABLE: Yap call failed.'],
  ]) {
    const result = await client.callTool({ name: 'who', _meta: meta(id) });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text }]);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  }
});
