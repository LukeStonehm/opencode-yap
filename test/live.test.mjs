import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect as tcp } from 'node:net';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createBroker, request } from '../src/gateway.mjs';
import { follow } from '../src/follow.mjs';
import { Mailbox } from '../src/mailbox.mjs';

const workspace = 'work/demo';
const personal = 'personal/demo';
const wait = (source, name) => once(source, name, { signal: AbortSignal.timeout(4000) });
async function setup(t, heartbeat = 1000) {
  const box = new Mailbox(':memory:');
  const server = createBroker(box, { heartbeat, interval: 15 });
  server.listen(0, '127.0.0.1');
  await wait(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const member = (alias, space = workspace, rotate = false) => ({
    url, ...box.issue({ workspace: space, alias, server: 'desk', rotate }),
  });
  const viewer = (device, space = workspace) => ({ url, ...box.issueViewer({ workspace: space, device }) });
  t.after(() => { server.close(); box.close(); });
  const lead = member('Lead');
  const qa = member('QA');
  const desk = viewer('desk');
  const presence = async () => (await request(desk, 'overview', {})).agents.find(a => a.alias === 'QA');
  function connect(grant, role = 'member', options = {}) {
    const socket = new WebSocket(`${url.replace('http:', 'ws:')}/v1/live/${role}`, {
      headers: { Authorization: `Bearer ${grant.token}` }, ...options,
    });
    t.after(() => socket.terminate());
    return socket;
  }
  async function open(...args) {
    const socket = connect(...args);
    assert.equal(String((await wait(socket, 'message'))[0]), 'ready');
    return socket;
  }
  return { box, server, url, lead, qa, desk, presence, member, viewer, connect, open };
}

test('only the authenticated role can subscribe; never accept origins, query tokens or client data', async t => {
  const { desk, qa, connect, open } = await setup(t);
  for (const args of [[desk], [qa, 'viewer'], [qa, 'member?extra'], [qa, 'member', { origin: 'https://example.org' }]]) {
    const socket = connect(...args);
    const [error] = await wait(socket, 'error');
    assert.match(error.message, /401/);
  }
  const stream = await open(qa);
  stream.send('arbitrary data');
  await wait(stream, 'close');
});

test('two viewers see scoped presence, stale heartbeats and disconnects without touching last contact', async t => {
  const { qa, desk, viewer, presence, open, lead } = await setup(t, 160);
  assert.equal((await presence()).presence, 'unknown');
  const desktop = await open(desk, 'viewer');
  const laptop = await open(viewer('laptop'), 'viewer');
  const changes = Promise.all([wait(desktop, 'message'), wait(laptop, 'message')]);
  const silent = await open(qa, 'member', { autoPong: false });
  assert.equal((await presence()).presence, 'online');
  for (const [data] of await changes) assert.equal(String(data), 'changed');
  assert.equal((await request(lead, 'who', {})).agents.find(a => a.alias === 'QA').presence, 'online');
  await wait(silent, 'ping');
  await wait(desktop, 'message');
  assert.equal((await presence()).presence, 'stale');
  await wait(silent, 'close');
  assert.equal((await presence()).presence, 'offline');
  assert.equal((await presence()).seenAt, null);
  const a = await open(qa);
  const b = await open(qa);
  a.close();
  await wait(a, 'close');
  assert.equal((await presence()).presence, 'online');
  b.close();
  await wait(b, 'close');
  assert.equal((await presence()).presence, 'offline');
});

test('available recipients alone get quiet invalidations; revocation and rotation end access', async t => {
  const { box, lead, qa, desk, member, presence, open } = await setup(t);
  const other = await open(member('QA', personal));
  const sender = await open(lead);
  const recipient = await open(qa);
  const events = [];
  for (const stream of [other, sender, recipient]) stream.on('message', data => events.push([stream === recipient, String(data)]));
  await request(qa, 'status', { state: 'busy' });
  await request(lead, 'send', { to: 'QA', text: 'private' });
  const question = { to: 'QA', text: 'private', kind: 'question', key: 'send' };
  const sent = await request(lead, 'send', question);
  await wait(recipient, 'ping');
  assert.deepEqual(events, []);
  const changed = wait(recipient, 'message');
  await request(qa, 'status', { state: 'available' });
  await changed;
  assert.equal((await request(lead, 'send', question)).duplicate, true);
  await wait(recipient, 'ping');
  assert.deepEqual(events, [[true, 'changed']]);
  const view = await open(desk, 'viewer');
  const closed = wait(recipient, 'close');
  const next = member('QA', workspace, true);
  assert.equal((await closed)[0], 4001);
  assert.equal((await presence()).presence, 'unknown');
  assert.equal((await request(next, 'inbox', {})).messages.at(-1).id, sent.id);
  box.revokeViewer(desk);
  assert.equal((await wait(view, 'close'))[0], 4001);
});

test('a late WebSocket handshake cannot hold a closing broker open', async t => {
  const { server, qa } = await setup(t);
  const socket = tcp(server.address().port, '127.0.0.1');
  t.after(() => socket.destroy());
  await wait(socket, 'connect');
  socket.write('GET /v1/live/member HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n');
  const closed = wait(server, 'close');
  server.close();
  socket.on('error', () => {});
  socket.write(`Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${qa.token}\r\n\r\n`);
  await closed;
});

test('denied viewer upgrades stop the listener without reporting a connection', { timeout: 5000 }, async t => {
  const { qa } = await setup(t);
  const result = Promise.withResolvers();
  const stop = follow(qa, 'viewer', result.resolve);
  t.after(stop);
  assert.equal(await result.promise, 'rejected');
});

test('connection retries after broker shutdown and never follows a redirect', { timeout: 10000 }, async t => {
  const { server, box, qa, url } = await setup(t);
  const { port } = server.address();
  const events = [];
  const resumed = Promise.withResolvers();
  const stop = follow(qa, 'member', hint => {
    events.push(hint);
    if (events.length === 1) server.close(() => {
      const next = createBroker(box);
      next.listen(port, '127.0.0.1');
      t.after(() => next.close());
    });
    if (events.length === 3) resumed.resolve();
  });
  t.after(stop);
  await resumed.promise;
  assert.deepEqual(events, ['ready', 'offline', 'ready']);
  stop();
  let hits = 0;
  const redirect = createServer((req, res) => {
    hits++;
    res.writeHead(302, { Location: `${url}/v1/live/member` }).end();
  });
  t.after(() => redirect.close());
  redirect.listen(0, '127.0.0.1');
  await wait(redirect, 'listening');
  const result = Promise.withResolvers();
  const off = follow({ ...qa, url: `http://127.0.0.1:${redirect.address().port}` }, 'member', result.resolve);
  t.after(off);
  assert.equal(await result.promise, 'offline');
  assert.equal(hits, 1);
});
