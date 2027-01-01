import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { request as https } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readGrant } from '../src/bindings.mjs';
import { request } from '../src/gateway.mjs';
import { createGateway } from '../src/https.mjs';

const bin = join(import.meta.dirname, '../bin/yap.mjs');
const local = '127.0.0.1';
const openssl = process.env.OPENSSL_BIN || 'openssl';
const skip = spawnSync(openssl, ['version'], { stdio: 'ignore' }).error?.code === 'ENOENT' && 'OpenSSL CLI required';
const hash = data => createHash('sha256').update(data).digest('hex');

function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'yap-https-'));
  const children = [];
  t.after(async () => {
    for (const { child, closed } of children.reverse()) {
      child.kill('SIGTERM');
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const cert = join(root, 'server.pem');
  const key = join(root, 'server.key');
  const conf = join(root, 'openssl.cnf');
  writeFileSync(conf, `[req]
distinguished_name=subject
x509_extensions=server
[subject]
[server]
subjectAltName=IP:${local}
basicConstraints=critical,CA:FALSE
extendedKeyUsage=serverAuth
`);
  execFileSync(openssl, ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=Yap fixture', '-config', conf, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  chmodSync(key, 0o600);
  const ca = readFileSync(cert);
  const env = (host, trust = true) => ({
    HOME: root, YAP_HOME: join(root, host), ...(trust && { NODE_EXTRA_CA_CERTS: cert }),
  });
  function cli(host, args, { input, trust, fail, status = fail ? 1 : 0, env: extra } = {}) {
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: { ...env(host, trust), ...extra }, input,
    });
    assert.equal(result.status, status, `unexpected exit for ${args[0]}`);
    if (fail) {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, fail);
      return;
    }
    return JSON.parse(result.stdout);
  }
  async function start(...args) {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root, env: env('broker', false), stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    children.push({ child, closed });
    const lines = createInterface({ input: child.stdout });
    const [first] = await Promise.race([closed, once(lines, 'line', { signal: AbortSignal.timeout(5000) })]);
    assert.equal(typeof first, 'string', `${args[0]} exited before announcing its address`);
    return JSON.parse(first).url;
  }
  function call(url, options = {}) {
    return new Promise((resolve, reject) => {
      const req = https(url, { ca, agent: false, signal: AbortSignal.timeout(5000), ...options }, res => {
        const chunks = [];
        res.on('data', part => chunks.push(part));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(options.body);
    });
  }
  const gateway = ['gateway', '--host', local, '--port', '0', '--key', key, '--cert', cert];
  return { root, cert, key, start, cli, call, gateway, flags: [...gateway, '--allow', local] };
}

test('gateway requires a private listener and explicit, individual peers', () => {
  for (const [host, allow] of [
    [undefined, [local]], ['0.0.0.0', [local]], ['203.0.113.1', [local]], ['localhost', [local]],
    [local, []], [local, ['*']], [local, ['10.0.0.0/8']], [local, ['203.0.113.2']],
  ]) assert.throws(() => createGateway({ host, allow }), /private IPv4/);
  for (const host of ['100.64.0.1', '10.1.2.3', '172.16.1.1', '192.168.1.1']) {
    assert.throws(() => createGateway({ host, allow: [local] }), /--cert and --key/);
  }
});

test('TLS listener validates private setup, serves only selected downloads, and keeps the broker local', { skip }, async t => {
  const { root, cert, key, start, call, cli, gateway, flags } = lab(t);
  const args = { host: local, allow: [local], cert, key };
  assert.throws(() => createGateway({ ...args, host: '10.1.2.3' }), /covering the listener IP/);
  assert.throws(() => createGateway({ ...args, brokerPort: 0 }), /broker port/);
  if (process.platform !== 'win32') {
    chmodSync(key, 0o644);
    assert.throws(() => createGateway(args), { code: 'INVALID' });
    chmodSync(key, 0o600);
  }
  const archive = join(root, 'client.tgz');
  const contents = gzipSync('disposable release');
  writeFileSync(archive, contents);
  assert.throws(() => createGateway({ ...args, archive }), /together/);
  assert.throws(() => createGateway({ ...args, archive, sha256: hash('other') }), /matching/);
  const address = await start(...flags, '--allow', '10.2.3.4', '--archive', archive, '--sha256', hash(contents));
  const install = `${address}/setup/yap.tar.gz`;
  assert.equal(existsSync(join(root, 'broker', 'mailbox.sqlite')), false);
  await assert.rejects(call(install, { ca: [] }));
  await assert.rejects(call(install, { maxVersion: 'TLSv1.2' }));
  const pkg = await call(install);
  assert.ok(pkg.body.equals(contents));
  assert.equal(pkg.headers['cache-control'], 'no-store');
  await assert.rejects(call(install, { headers: { host: 'other.invalid' } }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  // Keep the certified IP, so the request reaches the gateway with a mismatched HTTP port.
  assert.equal((await call(install, { headers: { host: `${local}:1` } })).status, 403);
  assert.equal((await call(install, { headers: { origin: 'https://example.org' } })).status, 403);
  assert.equal((await call(`${address}/setup/${hash('none')}.sealed`)).status, 404);
  assert.equal((await call(`${address}/v1/who`, { method: 'POST' })).status, 401);
  assert.equal((await call(`${address}/v1/grant`, { method: 'POST' })).status, 404);
  assert.equal((await call(`${address}/v1/who`, { method: 'POST', headers: {
    authorization: `Bearer ${'x'.repeat(40)}`, 'content-type': 'application/json',
  }, body: ' '.repeat(17000) })).status, 400);
  cli('broker', ['gateway', '--host', local], { fail: /private IPv4/ });
  const restricted = await start(...gateway, '--allow', '10.2.3.4');
  await assert.rejects(call(restricted));
});

test('overview uses the private TLS listener and preserves viewer authorization failures', { skip }, async t => {
  const { root, start, call, flags, cli } = lab(t);
  const broker = await start('serve', '--port', '0');
  const url = await start(...flags, '--allow-viewer', local, '--broker-port', new URL(broker).port);
  const viewer = join(root, 'tablet.yap');
  const workspace = 'work/demo';
  cli('broker', ['grant', workspace, 'Lead', '--server', 'desk', '--out', join(root, 'lead.yap')]);
  cli('broker', ['coordinator', workspace, 'Lead']);
  cli('broker', ['viewer', workspace, 'tablet', '--url', url, '--out', viewer]);
  const args = ['overview', viewer];
  cli('client', args, { trust: false, fail: /UNAVAILABLE/ });
  cli('client', args, { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, fail: /requires TLS certificate verification/ });
  assert.equal(cli('client', args).coordinator, 'Lead');
  const { token } = JSON.parse(readFileSync(viewer, 'utf8'));
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const post = { method: 'POST', headers, body: '{}' };
  assert.equal((await call(`${url}/v1/who`, post)).status, 401);
  assert.equal((await call(`${url}/v1/viewer`, post)).status, 404);
  assert.equal((await call(`${url}/v1/overview`, { ...post, headers: { ...headers, origin: url } })).status, 403);
  cli('broker', ['revoke-viewer', workspace, 'tablet']);
  cli('client', args, { fail: /UNAUTHORIZED/, status: 2 });
});

test('WSS keeps peer, host, TLS and role checks; listen streams only viewer hints and exits on revocation',
  { skip, timeout: 15000 }, async t => {
    const { root, start, flags, gateway, cli, cert, call } = lab(t);
    const broker = await start('serve', '--port', '0');
    const url = await start(...flags, '--allow-viewer', local, '--broker-port', new URL(broker).port);
    const viewerOnly = await start(...gateway, '--allow-viewer', local, '--broker-port', new URL(broker).port);
    const agentOnly = await start(...flags, '--broker-port', new URL(broker).port);
    assert.equal((await call(`${viewerOnly}/v1/who`, { method: 'POST' })).status, 403);
    assert.equal((await call(`${viewerOnly}/v1/watch`, { method: 'POST' })).status, 403);
    assert.equal((await call(`${viewerOnly}/setup/yap.tar.gz`)).status, 403);
    assert.equal((await call(`${agentOnly}/v1/overview`, { method: 'POST' })).status, 403);
    const member = join(root, 'lead.yap');
    const viewer = join(root, 'view.yap');
    cli('broker', ['grant', 'work/demo', 'Lead', '--server', 'desk', '--out', member]);
    cli('broker', ['viewer', 'work/demo', 'tablet', '--url', url, '--out', viewer]);
    const { token } = readGrant(member);
    const ca = readFileSync(cert);
    function connect(role, extra = {}, trust = true, address = url) {
      const socket = new WebSocket(`${address.replace('https:', 'wss:')}/v1/live/${role}`, {
        ca: trust ? ca : undefined, headers: { authorization: `Bearer ${token}`, ...extra },
      });
      t.after(() => socket.terminate());
      return socket;
    }
    assert.match((await once(connect('member', {}, true, viewerOnly), 'error'))[0].message, /403/);
    assert.match((await once(connect('viewer', {}, true, agentOnly), 'error'))[0].message, /403/);
    for (const [role, extra, trust] of [
      ['member', {}, false], ['member', { host: 'other' }], ['member', { origin: 'https://example.org' }], ['viewer'],
    ]) {
      const [error] = await once(connect(role, extra, trust), 'error');
      assert.match(error.message, trust === false ? /certificate/i : /401|403/);
    }
    const child = spawn(process.execPath, [bin, 'listen', viewer], {
      env: { HOME: root, NODE_EXTRA_CA_CERTS: cert }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = once(child, 'close');
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout });
    const next = async () => (await once(lines, 'line', { signal: AbortSignal.timeout(3500) }))[0];
    assert.equal(await next(), 'ready');
    const changed = next();
    const socket = connect('member');
    assert.equal(String((await once(socket, 'message'))[0]), 'ready');
    assert.equal(await changed, 'changed');
    const [agent] = cli('client', ['overview', viewer]).agents;
    assert.equal(agent.presence, 'online');
    assert.equal(agent.seenAt, null);
    const denied = next();
    cli('broker', ['revoke-viewer', 'work/demo', 'tablet']);
    assert.equal(await denied, 'rejected');
    assert.equal((await closed)[0], 2);
  });

test('operator-approved HTTPS pairing works end to end with the real CLI and stdio MCP', { skip, timeout: 60000 }, async t => {
  const { root, start, call, flags, cli, cert } = lab(t);
  const localURL = await start('serve', '--port', '0');
  const url = await start(...flags, '--broker-port', new URL(localURL).port, '--pairing');
  const invite = join(root, 'lead.yap');
  const role = ['work/site', 'QA', '--server', 'laptop'];
  const pair = ['pair', 'ses_review', ...role, '--url', url];
  const key = join(root, 'client', 'pairing', 'ses_review.receiver.json');
  cli('broker', ['grant', 'work/site', 'Lead', '--server', 'desk', '--out', invite]);
  const lead = { url: localURL, token: readGrant(invite).token };
  cli('client', [...pair.slice(0, -1), localURL], { fail: /requires HTTPS/ });
  cli('client', pair, { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, fail: /requires TLS certificate verification/ });
  assert.ok(!existsSync(key));
  cli('client', pair, { trust: false, fail: /UNAVAILABLE/ });
  const pending = cli('client', pair);
  assert.equal(pending.status, 'pending');
  assert.deepEqual(Object.keys(pending).sort(), ['id', 'publicKey', 'status']);
  assert.equal(pending.id, hash(Buffer.from(pending.publicKey, 'base64')));
  assert.deepEqual(cli('client', pair), pending);
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600);
  cli('client', pair.map(value => value === 'QA' ? 'Other' : value), { fail: /CONFLICT/ });
  assert.deepEqual(cli('client', ['list']), []);

  const input = JSON.stringify(pending);
  cli('broker', ['grant', ...role, '--seal'], {
    input: JSON.stringify({ ...pending, id: hash('different') }), fail: /pending JSON/,
  });
  cli('broker', ['grant', ...role, '--seal'], { input: '', fail: /public pairing key/ });
  cli('broker', ['grant', ...role, '--seal'], { input: 'x'.repeat(2050), fail: /public pairing key/ });
  cli('broker', ['seal', ...role, '--grant', invite], { input, fail: /does not match/ });
  cli('broker', ['grant', ...role, '--seal', '--out', invite], { input, fail: /either/ });
  // Even a valid grant for another member must never replace this session's identity.
  const path = join(root, 'broker', 'outbox', `${pending.id}.sealed`);
  cli('broker', ['seal', 'work/site', 'Lead', '--server', 'desk', '--grant', invite], { input });
  cli('client', pair, { fail: /does not match/ });
  assert.deepEqual(cli('client', ['list']), []);
  assert.ok(existsSync(key));
  rmSync(path);
  const receipt = cli('broker', ['grant', ...role, '--seal'], { input });
  assert.equal(receipt.id, pending.id);
  assert.deepEqual(Object.keys(receipt).sort(), ['alias', 'expiresInMinutes', 'id', 'server', 'workspace']);
  cli('broker', ['grant', ...role, '--rotate', '--seal'], { input, fail: /already exists/ });
  const endpoint = `${url}/setup/${pending.id}.sealed`;
  const sealed = await call(endpoint);
  assert.equal(sealed.body.length, 384);
  assert.equal((await call(`${url}/setup/yap.tar.gz`)).status, 404);
  writeFileSync(path, Buffer.alloc(384));
  cli('client', pair, { fail: /Cannot open/ });
  assert.ok(existsSync(key));
  writeFileSync(path, sealed.body);
  const bound = cli('client', pair);
  assert.deepEqual(bound, { status: 'bound', id: pending.id, sessionID: 'ses_review',
    workspace: 'work/site', alias: 'QA', server: 'laptop' });
  assert.ok(!existsSync(key));
  cli('client', pair, { fail: /already bound/ });
  rmSync(path);
  assert.equal((await call(endpoint)).status, 404);

  const { command, environment } = cli('client', ['config', '--ca', cert]).mcp.servers.yap;
  assert.equal(environment.NODE_EXTRA_CA_CERTS, cert);
  const client = new Client({ name: 'yap-https-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await client.connect(new StdioClientTransport({
      command: command[0], args: command.slice(1), env: { HOME: root, ...environment }, stderr: 'ignore',
    }));
    const tool = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args, _meta: { 'ai.opencode/sessionID': 'ses_review' } });
      assert.ok(!result.isError);
      return result.structuredContent;
    };
    assert.equal((await tool('who')).self, 'QA');
    const question = await request(lead, 'send', { to: 'QA', kind: 'question', text: 'Ready?' });
    assert.equal((await tool('inbox', { summary: true })).messages[0].id, question.id);
    const reply = { to: 'Lead', kind: 'answer', replyTo: question.id, key: 'answer:1', text: 'Yes' };
    const answer = await tool('send', reply);
    assert.equal((await tool('send', reply)).duplicate, true);
    assert.equal((await tool('thread', { id: answer.id })).messages.length, 2);
    assert.equal((await request(lead, 'inbox', {})).messages[0].text, 'Yes');
    assert.equal((await tool('status', { state: 'away' })).state, 'away');
  } finally {
    await client.close();
  }

  // Existing private grant files also work; the encrypted transfer leaves the original intact.
  const leadPair = ['pair', 'ses_lead', 'work/site', 'Lead', '--server', 'desk', '--url', url];
  const other = cli('other', leadPair);
  const old = cli('broker', ['seal', 'work/site', 'Lead', '--server', 'desk', '--grant', invite],
    { input: other.publicKey });
  assert.equal(old.id, other.id);
  assert.ok(!JSON.stringify(old).includes(lead.token));
  assert.equal(cli('other', leadPair).status, 'bound');
  assert.ok(readGrant(invite).token === lead.token);

  const replace = [...leadPair, '--replace'];
  const renewed = cli('other', replace);
  assert.notEqual(renewed.id, other.id);
  cli('broker', ['grant', 'work/site', 'Lead', '--server', 'desk', '--rotate', '--seal'],
    { input: JSON.stringify(renewed) });
  await assert.rejects(request(lead, 'who', {}), { code: 'UNAUTHORIZED' });
  assert.equal(cli('other', replace).status, 'bound');
  assert.equal(cli('other', ['list']).length, 1);
});
