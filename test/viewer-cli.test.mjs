import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createBroker, DEFAULT_URL, request } from '../src/gateway.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { parseInput } from '../src/protocol.mjs';

const bin = join(import.meta.dirname, '../bin/yap.mjs');
const exec = promisify(execFile);
const workspace = 'studio/demo';
const device = 'tablet';
const read = path => JSON.parse(readFileSync(path, 'utf8'));

function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'yap-viewer-'));
  const home = join(root, 'broker');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  async function cli(args, { status = 0, fail, token } = {}) {
    const result = await exec(process.execPath, [bin, ...args], {
      cwd: root, timeout: 10000, env: { HOME: root, YAP_HOME: home },
    }).catch(error => error);
    assert.equal(result.code ?? 0, status, `unexpected exit for ${args[0]}`);
    if (token) assert.ok(!`${result.stdout}${result.stderr}`.includes(token));
    if (status) {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, fail);
      return;
    }
    return JSON.parse(result.stdout);
  }
  return { root, home, cli };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('coordinator changes are explicit; private viewer files cannot be used as member grants', async t => {
  const { root, cli } = lab(t);
  const member = join(root, 'lead.yap');
  const viewer = join(root, 'viewer.yap');
  const invalid = { status: 1, fail: /INVALID/ };
  await cli(['grant', workspace, 'Lead', '--server', 'desk', '--out', member]);
  await cli(['grant', workspace, 'QA', '--server', 'lab', '--out', join(root, 'qa.yap')]);
  assert.deepEqual(await cli(['coordinator', workspace, 'Lead']), { workspace, coordinator: 'Lead' });
  await cli(['coordinator', workspace, 'QA'], { status: 1, fail: /CONFLICT/ });
  assert.deepEqual(await cli(['coordinator', workspace, 'QA', '--replace']), { workspace, coordinator: 'QA' });

  const issue = ['viewer', workspace, device];
  await cli(issue, invalid);
  await cli(['viewer', workspace, 'bad/name', '--out', viewer], invalid);
  await cli([...issue, '--out', viewer, '--url', 'http://example.org'], invalid);
  assert.ok(!existsSync(viewer));
  assert.deepEqual(await cli([...issue, '--out', viewer]), { workspace, device, written: true });
  const file = read(viewer);
  assert.deepEqual(Object.keys(file).sort(), ['device', 'token', 'url', 'workspace']);
  assert.equal(file.url, DEFAULT_URL);
  assert.equal(file.workspace, workspace);
  assert.equal(file.device, device);
  assert.ok(typeof file.token === 'string' && file.token.length >= 32);
  await cli(['bind', 'ses_view', viewer], { ...invalid, token: file.token });
  await cli(['overview', member], { ...invalid, token: read(member).token });
  await cli(['overview', viewer, '--url', DEFAULT_URL], invalid);
  const malformed = join(root, 'malformed.yap');
  for (const bad of [{ ...file, alias: 'Lead' }, { ...file, url: 'http://example.org' }, { ...file, url: undefined }]) {
    writeFileSync(malformed, JSON.stringify(bad), { mode: 0o600 });
    await cli(['overview', malformed], { ...invalid, token: file.token });
  }
  if (process.platform !== 'win32') {
    assert.equal(statSync(viewer).mode & 0o777, 0o600);
    const link = join(root, 'link.yap');
    symlinkSync(viewer, link);
    await cli(['overview', link], invalid);
    chmodSync(viewer, 0o644);
    await cli(['overview', viewer], invalid);
  }
});

test('viewer and member routes are isolated; rotation and revocation take effect on the next overview', async t => {
  const { root, home, cli } = lab(t);
  const member = join(root, 'lead.yap');
  await cli(['grant', workspace, 'Lead', '--server', 'desk', '--out', member]);
  await cli(['grant', 'other/demo', 'Outside', '--server', 'lab', '--out', join(root, 'other.yap')]);
  await cli(['coordinator', workspace, 'Lead']);
  const mailbox = new Mailbox(join(home, 'mailbox.sqlite'));
  t.after(() => mailbox.close());
  const url = await listen(t, createBroker(mailbox));
  const original = join(root, 'tablet.yap');
  const replacement = join(root, 'new.yap');
  const issue = ['viewer', workspace, device, '--url', `${url}/`, '--out'];
  await cli([...issue, original]);
  const viewer = read(original);
  assert.equal(viewer.url, url);
  const { token } = viewer;
  await cli([...issue, original, '--rotate'], { status: 1, fail: /already exists/, token });
  await cli([...issue, replacement], { status: 1, fail: /CONFLICT/, token });
  assert.ok(!existsSync(replacement));
  const page = await cli(['overview', original], { token });
  assert.equal(page.workspace, workspace);
  assert.equal(page.coordinator, 'Lead');
  assert.deepEqual(page.agents.map(a => a.alias), ['Lead']);
  assert.ok(Array.isArray(page.work) && Array.isArray(page.activity));
  assert.ok(!existsSync(join(home, 'bindings.sqlite')));

  assert.throws(() => parseInput('overview', {}), { code: 'NOT_FOUND' });
  for (const tool of ['who', 'send', 'inbox', 'thread', 'status']) {
    await assert.rejects(request(viewer, tool, {}), { code: 'UNAUTHORIZED' });
  }
  const lead = { url, token: read(member).token };
  await assert.rejects(request(lead, 'overview', {}), { code: 'UNAUTHORIZED' });
  await assert.rejects(request(viewer, 'overview', { workspace: 'other/demo' }), { code: 'INVALID' });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = (name, extra = {}) => fetch(`${url}/v1/${name}`, {
    method: 'POST', headers: { ...headers, ...extra }, body: '{}',
  });
  for (const name of ['viewer', 'coordinator', 'revoke-viewer']) assert.equal((await post(name)).status, 404);
  assert.equal((await post('overview', { origin: 'https://example.org' })).status, 401);
  assert.equal((await fetch(`${url}/v1/overview`, { headers })).status, 404);
  assert.equal((await post('overview')).headers.get('cache-control'), 'no-store');

  await cli([...issue, replacement, '--rotate']);
  const denied = { status: 2, fail: /UNAUTHORIZED/ };
  await cli(['overview', original], { ...denied, token });
  assert.equal((await cli(['overview', replacement])).workspace, workspace);
  assert.deepEqual(await cli(['revoke-viewer', workspace, device]), { revoked: true });
  await cli(['overview', replacement], { ...denied, token: read(replacement).token });
  assert.equal((await request(lead, 'who', {})).self, 'Lead');
});

test('overview forwards only positive cursors and rejects redirects or unexpected responses', async t => {
  const { root, cli } = lab(t);
  const viewer = join(root, 'viewer.yap');
  const token = 'a-disposable-viewer-token-long-enough';
  const calls = [];
  const url = await listen(t, createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, req.headers.authorization === `Bearer ${token}`, JSON.parse(body)]);
    if (calls.length === 1) return res.writeHead(307, { location: '/redirected' }).end();
    if (calls.length === 2) return res.end(JSON.stringify({ workspace: 'other/demo' }));
    if (calls.length === 3) return res.end(JSON.stringify({ workspace, token }));
    res.writeHead(401).end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: token } }));
  }));
  writeFileSync(viewer, JSON.stringify({ workspace, device, token, url }), { mode: 0o600 });
  const args = ['overview', viewer];
  const invalid = { status: 1, fail: /INVALID/, token };
  await cli([...args, '--before', '0'], invalid);
  await cli([...args, '--activity-before', '1.5'], invalid);
  await cli([...args, '--before', '9007199254740992'], invalid);
  await cli([...args, '--before', '8', '--activity-before', '13'], { status: 1, fail: /UNAVAILABLE/, token });
  assert.deepEqual(calls, [['POST', '/v1/overview', true, { before: 8, activityBefore: 13 }]]);
  await cli(args, invalid);
  await cli(args, invalid);
  await cli(args, { status: 2, fail: /UNAUTHORIZED/, token });
});
