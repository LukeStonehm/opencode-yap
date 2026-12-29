import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { brokerOrigin, createBroker, request } from '../src/gateway.mjs';
import { parseInput, YapError } from '../src/protocol.mjs';

const token = 'an-opaque-test-value-that-is-long-enough';
const good = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('only loopback can use plain HTTP; origins cannot contain routes or credentials', () => {
  assert.equal(brokerOrigin('https://example.org:443/'), 'https://example.org');
  assert.equal(brokerOrigin('http://localhost:7437'), 'http://localhost:7437');
  assert.equal(brokerOrigin('http://[::1]:7437'), 'http://[::1]:7437');
  for (const url of ['https://example.org/yap', 'http://example.org', 'http://127.0.0.1.example.org',
    'https://someone@example.org', 'https://example.org/?id=2', 'https://example.org/#fragment',
    'http://0.0.0.0', 'file:///tmp', '//localhost:7437', 'not a URL']) {
    assert.throws(() => brokerOrigin(url), { code: 'INVALID' });
  }
});

test('the five tool schemas reject extra fields, invalid cursors and malformed messages', () => {
  for (const [tool, args] of [
    ['who', { workspace: 'other' }], ['send', { to: 'B', text: 'hello', from: 'A' }],
    ['send', { to: 'B', text: ' ' }], ['send', { to: 'B', text: 'x'.repeat(1201) }],
    ['send', { to: 'B', text: 'hello', kind: 'system' }], ['send', { to: 'B', text: 'ok', key: 'a b' }],
    ['inbox', { after: -1 }], ['inbox', { ackThrough: 0 }], ['inbox', { after: 2 ** 53 }],
    ['thread', { id: 1.1 }], ['status', { state: 'ready' }],
  ]) assert.throws(() => parseInput(tool, args), { code: 'INVALID' });
  assert.throws(() => parseInput('constructor', {}), { code: 'NOT_FOUND' });
  assert.deepEqual(parseInput('send', { to: 'QA', text: '  Done.  ' }),
    { to: 'QA', kind: 'info', text: 'Done.', topic: '' });
});

test('the HTTP surface rejects invalid requests before dispatch', async t => {
  let called = 0;
  const url = await listen(t, createBroker({ call() { called++; return {}; } }));
  const post = async (path, headers = good, body = '{}') => {
    const res = await fetch(`${url}${path}`, { method: 'POST', body, headers });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.status;
  };
  assert.equal(await post('/v1/grant'), 404);
  assert.equal(await post('/v1/constructor'), 404);
  assert.equal(await post('/v1/who?workspace=other'), 404);
  assert.equal(await post('/v1/who', {}), 401);
  assert.equal(await post('/v1/who', { ...good, origin: 'https://example.org' }), 401);
  assert.equal(await post('/v1/who', { ...good, 'content-type': 'text/plain' }), 400);
  assert.equal(await post('/v1/who', good, '{'), 400);
  assert.equal(await post('/v1/send', good, ' '.repeat(17000) + '{}'), 400);
  assert.equal(called, 0);
});

test('the client distinguishes domain errors from internal faults and never follows redirects', async t => {
  const broker = createBroker({
    call(credential, tool, args) {
      assert.equal(credential, token);
      if (tool === 'who') return { self: 'A' };
      if (tool === 'send') throw new YapError('NOT_FOUND', 'Unknown recipient.');
      throw new Error(`Private diagnostic: ${args.id}`);
    },
  });
  const url = await listen(t, broker);
  assert.deepEqual(await request({ url, token }, 'who', {}), { self: 'A' });
  await assert.rejects(request({ url, token }, 'send', {}), { code: 'NOT_FOUND', message: 'Unknown recipient.' });
  await assert.rejects(request({ url, token }, 'thread', { id: 1 }), {
    code: 'UNAVAILABLE', message: 'Yap could not process the request.',
  });
  let forwarded = false;
  const dest = await listen(t, createServer((_req, res) => { forwarded = true; res.end('{}'); }));
  const moved = await listen(t, createServer((_req, res) => {
    res.writeHead(307, { location: dest }); res.end();
  }));
  await assert.rejects(request({ url: moved, token }, 'who', {}), { code: 'UNAVAILABLE' });
  await assert.rejects(request({ url: moved, token }, 'send', { text: 'hi' }), /No key was supplied/);
  await assert.rejects(request({ url: moved, token }, 'send', { key: 'retry:1' }), /Retry with the same key/);
  assert.equal(forwarded, false);
});
