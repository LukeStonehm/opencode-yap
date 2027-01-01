import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bindings, readGrant } from '../src/bindings.mjs';
import { createBroker } from '../src/gateway.mjs';
import { Mailbox } from '../src/mailbox.mjs';

const cli = join(import.meta.dirname, '../bin/yap.mjs');
const member = { workspace: 'personal/sample', alias: 'Analyst', server: 'dev-box' };

function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'yap-admin-'));
  const home = join(root, 'data');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function invoke(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: 'utf8', timeout: 5000, env: { HOME: root, YAP_HOME: home },
    });
    assert.ok(!result.error);
    return result;
  }
  return { root, home, invoke };
}

test('config is portable and contains no credentials; help and config create no databases', t => {
  const { root, home, invoke } = lab(t);
  assert.match(invoke('--help').stdout, /yap grant/);
  const output = JSON.parse(invoke('config').stdout);
  assert.deepEqual(output.mcp.servers.yap, {
    type: 'local', protocol: '2026-07-28', command: [process.execPath, cli, 'mcp'], environment: { YAP_HOME: home },
  });
  assert.equal(existsSync(home), false);
  assert.equal(invoke('grant', member.workspace, member.alias, '--out', join(root, 'x.yap')).status, 1);
  assert.equal(invoke('serve', '--port', '70000').status, 1);
  assert.equal(invoke('watch', '../bad').status, 1);
  assert.equal(invoke('mcp', '--batch-ms', '5001').status, 1);
  assert.equal(invoke('unexpected').status, 1);
  const rejected = invoke('config', '--unexpected', 'private-value');
  assert.equal(rejected.status, 1);
  assert.doesNotMatch(rejected.stderr, /private-value/);
});

test('bindings refuse a shared or redirected credential file', { skip: process.platform === 'win32' }, t => {
  const { root, home, invoke } = lab(t);
  assert.equal(invoke('list').status, 0);
  const db = join(home, 'bindings.sqlite');
  assert.equal(statSync(db).mode & 0o777, 0o600);
  chmodSync(db, 0o644);
  assert.match(invoke('list').stderr, /private regular file/);
  rmSync(db);
  const other = join(root, 'other.sqlite');
  writeFileSync(other, '', { mode: 0o600 });
  symlinkSync(other, db);
  assert.match(invoke('list').stderr, /private regular file/);
  assert.equal(statSync(other).size, 0);
});

test('private grants are never printed or overwritten; a failed rotation leaves the current grant working', t => {
  const { root, home, invoke } = lab(t);
  const invite = join(root, 'role.yap');
  const args = ['grant', member.workspace, member.alias, '--server', member.server, '--out'];
  const created = invoke(...args, invite);
  assert.equal(created.status, 0);
  const { token } = readGrant(invite);
  assert.ok(!`${created.stdout}${created.stderr}`.includes(token));
  assert.equal(invoke(...args, invite, '--rotate').status, 1);
  assert.ok(readGrant(invite).token === token);
  const unused = join(root, 'conflict.yap');
  assert.equal(invoke(...args, unused).status, 1);
  assert.equal(existsSync(unused), false);
  const database = join(home, 'mailbox.sqlite');
  const box = new Mailbox(database);
  try { assert.equal(box.call(token, 'who').self, member.alias); } finally { box.close(); }
  if (process.platform !== 'win32') {
    assert.equal(statSync(invite).mode & 0o777, 0o600);
    assert.equal(statSync(database).mode & 0o077, 0);
    chmodSync(invite, 0o644);
    assert.throws(() => readGrant(invite), { code: 'INVALID' });
  }
  writeFileSync(invite, 'not-json');
  chmodSync(invite, 0o600);
  assert.throws(() => readGrant(invite), { code: 'INVALID' });
});

test('binding verifies the identity, rejects silent takeovers, and produces a credential-free watch', async t => {
  const { home, invoke } = lab(t);
  const box = new Mailbox(':memory:');
  const server = createBroker(box);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const routes = new Bindings(home);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    routes.close();
    box.close();
  });
  const grant = box.issue(member);
  const other = box.issue({ ...member, alias: 'Reviewer' });
  await assert.rejects(routes.bind('ses_A', { ...grant, alias: 'Reviewer' }, url), { code: 'INVALID' });
  assert.deepEqual(routes.list(), []);
  const expected = { sessionID: 'ses_A', ...member };
  assert.deepEqual(await routes.bind('ses_A', grant, url), expected);
  const initial = routes.get('ses_A').watchVersion;
  assert.deepEqual(await routes.bind('ses_A', grant, url), expected);
  assert.equal(routes.get('ses_A').watchVersion, initial);
  await assert.rejects(routes.bind('ses_B', grant, url), { code: 'CONFLICT' });
  await assert.rejects(routes.bind('ses_A', other, url), { code: 'CONFLICT' });
  await routes.bind('ses_B', grant, url, true);
  assert.throws(() => routes.get('ses_A'), { code: 'UNBOUND' });
  assert.equal((await routes.call({ sessionID: 'ses_B', tool: 'who', args: {} })).self, member.alias);
  const printed = invoke('list');
  assert.equal(printed.status, 0);
  assert.deepEqual(JSON.parse(printed.stdout), [{ ...expected, sessionID: 'ses_B' }]);
  const watch = invoke('watch', 'ses_B', '--after', '6', '--every', '15 minutes', '--expires', 'in 2 hours');
  assert.equal(watch.status, 0);
  assert.ok(!`${watch.stdout}${watch.stderr}`.includes(grant.token));
  const spec = JSON.parse(watch.stdout);
  const { watchVersion } = routes.get('ses_B');
  assert.notEqual(watchVersion, initial);
  assert.deepEqual(spec.action.args, { workspace: member.workspace, alias: member.alias, watchVersion, timerMs: 900_000 });
  assert.equal(spec.state.after, 6);
  assert.equal(spec.trigger.every, '15 minutes');
  assert.equal(spec.expires, 'in 2 hours');
  const status = state => routes.call({ sessionID: 'ses_B', tool: 'status', args: { state } });
  await status('away');
  assert.equal(routes.get('ses_B').watchVersion, watchVersion);
  await status('stopped');
  await status('available');
  const page = await routes.call({ sessionID: 'ses_B', tool: 'inbox', args: { summary: true, wakeSince: 0 } });
  assert.equal(page.state, 'available');
  assert.notEqual(page.watchVersion, watchVersion);
  assert.equal(page.watchVersion, routes.get('ses_B').watchVersion);
  server.close();
  server.closeAllConnections();
  await assert.rejects(status('stopped'), { code: 'UNAVAILABLE' });
  assert.notEqual(routes.get('ses_B').watchVersion, page.watchVersion);
  assert.equal(invoke('unbind', 'ses_B').status, 0);
  assert.deepEqual(routes.list(), []);
  assert.equal(invoke('watch', 'ses_B').status, 1);
});

test('only local CLI review at the displayed version approves a human-gated submission', t => {
  const { home, invoke } = lab(t);
  const workspace = 'personal/sample';
  invoke('list');
  const db = new Mailbox(join(home, 'mailbox.sqlite'));
  chmodSync(join(home, 'mailbox.sqlite'), 0o600);
  t.after(() => db.close());
  const [lead, qa] = ['Lead', 'QA'].map(alias => db.issue({ workspace, alias, server: 'desk' }).token);
  db.setCoordinator({ workspace, alias: 'Lead' });
  const send = (token, to, key, work) => db.call(token, 'send', { to, key, work, text: 'private' });
  const { id } = send(lead, 'QA', 'task', { action: 'assign', humanReview: true, title: 'Draft', next: 'Prepare' });
  send(qa, 'Lead', 'draft', { action: 'update', id, version: 1, state: 'ready_for_review',
    evidence: 'Draft available', next: 'Check' });
  send(lead, 'QA', 'checked', { action: 'verify', id, version: 2 });
  const review = (...args) => invoke('review', workspace, String(id), '--version', ...args);
  assert.equal(review('2', '--approve').status, 1);
  assert.equal(review('3', '--approve', '--changes', 'Revise').status, 1);
  const result = review('3', '--approve');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).state, 'approved');
  assert.equal(review('3', '--approve').status, 1);
});
