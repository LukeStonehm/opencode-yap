import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { Mailbox } from '../src/mailbox.mjs';
import { YapError } from '../src/protocol.mjs';

const workspace = 'work/team';
const other = 'personal/team';
const now = 1_800_000_000_000;
const ids = page => page.messages.map(m => m.id);
const fails = (code, action) => assert.throws(action, e => e instanceof YapError && e.code === code);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yap-mailbox-'));
  const filename = join(dir, 'mail.sqlite');
  const handles = new Set();
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function open(time = now) {
    const handle = new Mailbox(filename, { now: () => time });
    handles.add(handle);
    return handle;
  }
  const db = open();
  const add = (alias, space = workspace) =>
    db.issue({ workspace: space, alias, server: 'one' }).token;
  function restart() {
    db.close();
    handles.delete(db);
    return open();
  }
  return { db, open, restart, filename, add, a: add('A'), b: add('B') };
}

test('opening a damaged database fails without replacing the file', t => {
  const { filename } = fixture(t);
  const damaged = `${filename}.damaged`;
  writeFileSync(damaged, 'not a database');
  assert.throws(() => new Mailbox(damaged), { code: 'ERR_SQLITE_ERROR' });
  assert.equal(readFileSync(damaged, 'utf8'), 'not a database');
});

test('profiles are scoped to the grant, case sensitive and free of credentials', t => {
  const { db, a, b, add, filename } = fixture(t);
  const lower = add('a');
  const elsewhere = add('A', other);
  const initial = { server: 'one', state: 'available', detail: '', seenAt: null };
  assert.deepEqual(db.call(a, 'who'), {
    workspace, self: 'A', agents: [
      { ...initial, alias: 'A', seenAt: now },
      { ...initial, alias: 'B' },
      { ...initial, alias: 'a' },
    ],
  });
  const busy = { alias: 'B', server: 'one', state: 'busy', detail: 'Testing', seenAt: now };
  assert.deepEqual(db.call(b, 'status', { state: 'busy', detail: ' Testing ' }), busy);
  assert.deepEqual(db.call(lower, 'who').agents[1], busy);
  assert.deepEqual(db.call(elsewhere, 'who').agents, [{ ...initial, alias: 'A', seenAt: now }]);
  assert.equal(db.call(b, 'status', { state: 'available' }).detail, '');
  const stored = readFileSync(filename);
  for (const token of [a, b, lower, elsewhere]) assert.ok(!stored.includes(token));
});

test('failed authentication, forged identities and invalid calls leave no trace', t => {
  const { db, a, b, add } = fixture(t);
  add('C', other);
  for (const bad of [null, undefined, '', {}, `${a}x`]) {
    fails('UNAUTHORIZED', () => db.call(bad, 'who'));
  }
  fails('NOT_FOUND', () => db.call(a, 'grant'));
  fails('NOT_FOUND', () => db.call(a, ['who']));
  fails('INVALID', () => db.call(a, 'status', { state: 'away', alias: 'B' }));
  fails('INVALID', () => db.call(a, 'inbox', { workspace: other }));
  const send = extra => db.call(a, 'send', { to: 'B', text: 'hi', ...extra });
  for (const extra of [{ from: 'B' }, { fromServer: 'two' }, { workspace: other },
    { to: 'A' }, { to: '*' }, { text: ' ' }, { text: '\ud800' }, { kind: 'answer' }]) {
    fails('INVALID', () => send(extra));
  }
  for (const to of ['b', 'C', 'missing']) fails('NOT_FOUND', () => send({ to }));
  assert.equal(db.call(b, 'who').agents[0].seenAt, null);
  assert.deepEqual(db.call(b, 'inbox').messages, []);
});

test('rotation and revocation take effect across handles without losing mail or changing its origin', t => {
  const { db, a, b, open, add } = fixture(t);
  const elsewhere = add('A', other);
  const operator = open();
  const member = { workspace, alias: 'A', server: 'two' };
  fails('INVALID', () => operator.issue({ ...member, rotate: 'false' }));
  fails('INVALID', () => operator.issue({ ...member, workspace: 'work/../team' }));
  fails('CONFLICT', () => operator.issue(member));
  const old = db.call(a, 'send', { to: 'B', text: 'old', key: 'same' });
  const { id } = db.call(b, 'send', { to: 'A', text: 'handled' });
  db.call(a, 'inbox');
  db.call(a, 'inbox', { ackIds: [id] });
  const waiting = db.call(b, 'send', { to: 'A', text: 'waiting' });
  const rotated = operator.issue({ ...member, rotate: true }).token;
  fails('UNAUTHORIZED', () => db.call(a, 'who'));
  assert.deepEqual(ids(db.call(rotated, 'inbox')), [waiting.id]);
  assert.deepEqual(db.call(rotated, 'send', { to: 'B', text: 'old', key: 'same' }),
    { ...old, duplicate: true });
  db.call(rotated, 'send', { to: 'B', text: 'new' });
  assert.deepEqual(db.call(b, 'inbox').messages.map(m => m.fromServer), ['one', 'two']);

  assert.deepEqual(operator.revoke(member), { revoked: true });
  assert.deepEqual(operator.revoke(member), { revoked: false });
  fails('CONFLICT', () => operator.issue(member));
  fails('UNAUTHORIZED', () => db.call(rotated, 'inbox'));
  fails('NOT_FOUND', () => db.call(b, 'send', { to: 'A', text: 'blocked' }));
  assert.deepEqual(db.call(b, 'who').agents.map(m => m.alias), ['B']);
  assert.equal(db.call(elsewhere, 'who').workspace, other);
  const active = operator.issue({ ...member, rotate: true }).token;
  for (const stale of [a, rotated]) fails('UNAUTHORIZED', () => db.call(stale, 'who'));
  assert.deepEqual(ids(db.call(active, 'inbox')), [waiting.id]);
});

test('a failed grant write rolls back both a rotation and a new registration', t => {
  const { db, a, b, restart } = fixture(t);
  const member = { workspace, alias: 'B', server: 'new-host' };
  const waiting = db.call(a, 'send', { to: 'B', text: 'pending' });
  const failWrite = () => { throw new Error('storage full'); };
  assert.throws(() => db.issue({ ...member, rotate: true }, failWrite), /storage full/);
  assert.throws(() => db.issue({ ...member, alias: 'C' }, failWrite), /storage full/);
  const reopened = restart();
  const agents = reopened.call(b, 'who').agents;
  assert.deepEqual(agents.map(m => [m.alias, m.server]), [['A', 'one'], ['B', 'one']]);
  assert.deepEqual(ids(reopened.call(b, 'inbox')), [waiting.id]);
});

test('offline, away and stopped recipients retain full mail; summaries omit both free-form fields', t => {
  const { db, a, b, restart } = fixture(t);
  const sent = db.call(a, 'send', { to: 'B', text: '  hello\nthere  ', topic: ' note ' });
  const { id } = sent;
  assert.ok(Number.isSafeInteger(id) && id > 0);
  assert.deepEqual(sent, { id, threadId: id, duplicate: false });
  const reopened = restart();
  const header = { id, threadId: id, from: 'A', fromServer: 'one', to: 'B',
    kind: 'info', createdAt: now, replyTo: null };
  const page = { workspace, self: 'B', state: 'available', through: id, hasMore: false };
  assert.deepEqual(reopened.call(b, 'inbox', { summary: true }), { ...page, messages: [header] });
  assert.deepEqual(reopened.call(b, 'inbox'), {
    ...page, messages: [{ ...header, topic: 'note', text: 'hello\nthere' }],
  });
  const all = [id];
  for (const state of ['away', 'stopped']) {
    reopened.call(b, 'status', { state, detail: 'private status' });
    all.push(reopened.call(a, 'send', { to: 'B', text: 'ping', kind: 'blocker' }).id);
    const inbox = reopened.call(b, 'inbox', { summary: true });
    assert.equal(inbox.state, state);
    assert.deepEqual(ids(inbox), all);
  }
  assert.deepEqual(ids(reopened.call(a, 'inbox')), []);
});

test('wake summaries skip stale and quiet backlog before pagination without acknowledging it', t => {
  const { db, a, b, add, open } = fixture(t);
  const c = add('C');
  const inbox = args => db.call(b, 'inbox', args);
  const send = (kind, to = 'B') => db.call(a, 'send', { to, kind, text: 'body', topic: 'title' }).id;
  const info = send('info');
  const old = send('question');
  for (let i = 0; i < 325; i++) send('info');
  const fresh = open(now + 3_600_001);
  const urgent = (kind) => fresh.call(c, 'send', { to: 'B', kind, text: 'new' }).id;
  const blocker = urgent('blocker');
  const question = urgent('question');
  const quiet = urgent('info');
  send('blocker', 'C');
  const query = { summary: true, wakeSince: now + 1, limit: 1 };
  const page = inbox(query);
  assert.deepEqual(ids(page), [blocker]);
  assert.equal(page.hasMore, true);
  assert.equal(page.through, blocker);
  assert.ok(!('text' in page.messages[0]) && !('topic' in page.messages[0]));
  const last = inbox({ ...query, after: page.through });
  assert.deepEqual(ids(last), [question]);
  assert.equal(last.hasMore, false);
  assert.equal(last.through, quiet);
  assert.deepEqual(ids(inbox({ ...query, after: last.through })), []);
  fails('INVALID', () => inbox({ wakeSince: now }));
  fails('INVALID', () => inbox({ ...query, ackIds: [blocker] }));
  assert.deepEqual(ids(inbox({ limit: 2 })), [info, old]);
  fails('CONFLICT', () => inbox({ ackIds: [blocker] }));
  db.call(b, 'thread', { id: blocker });
  assert.deepEqual(inbox({ ackIds: [blocker] }), { acknowledged: 1, ackThrough: 0 });
  assert.deepEqual(ids(inbox({ after: blocker - 1 })), [question, quiet]);
  assert.deepEqual(ids(inbox({ ...query, after: 0 })), [question]);
  assert.deepEqual(ids(db.call(b, 'thread', { id: info })), [info]);
});

test('replying before a watch runs silences the question without hiding other mail', t => {
  const { db, a, b } = fixture(t);
  const first = db.call(a, 'send', { to: 'B', text: 'For later' });
  const question = db.call(a, 'send', { to: 'B', text: 'Ready?', kind: 'question' });
  const answer = db.call(b, 'send', { to: 'A', text: 'Yes', kind: 'answer', replyTo: question.id });
  const wake = { summary: true, wakeSince: now };
  const quiet = db.call(b, 'inbox', wake);
  assert.deepEqual(quiet.messages, []);
  assert.equal(quiet.through, question.id);
  assert.deepEqual(ids(db.call(a, 'inbox', wake)), [answer.id]);
  assert.deepEqual(ids(db.call(b, 'inbox')), [first.id, question.id]);
  const next = db.call(a, 'send', { to: 'B', text: 'Next?', kind: 'question', replyTo: answer.id });
  assert.deepEqual(ids(db.call(b, 'inbox', wake)), [next.id]);
});

test('ack requires an incoming ID, advances monotonically and survives restart independently of after', t => {
  const { db, a, b, add, restart } = fixture(t);
  const c = add('C');
  const x = add('A', other);
  const y = add('B', other);
  const send = (token, to) => db.call(token, 'send', { to, text: 'mail' }).id;
  const first = send(a, 'B');
  const sent = send(b, 'A');
  const unrelated = send(a, 'C');
  const foreign = send(x, 'B');
  const second = send(c, 'B');
  const third = send(a, 'B');
  const inbox = args => db.call(b, 'inbox', args);
  for (const id of [sent, unrelated, foreign, third + 100]) {
    fails('NOT_FOUND', () => inbox({ ackIds: [id] }));
  }
  for (const bad of [{ after: -1 }, { limit: 0 }, { limit: 26 }, { ackThrough: first },
    { ackIds: [0] }, { ackIds: [] }, { ackIds: [second, first] }, { ackIds: [first, first] },
    { ackIds: [first], summary: true }, { ackIds: Array.from({ length: 26 }, (_, i) => i + 1) },
    { after: Number.MAX_SAFE_INTEGER + 1 }]) fails('INVALID', () => inbox(bad));
  const page = inbox({ limit: 2 });
  assert.deepEqual(ids(page), [first, second]);
  assert.equal(page.hasMore, true);
  assert.equal(page.through, second);
  assert.deepEqual(ids(inbox({ after: page.through })), [third]);
  assert.deepEqual(ids(inbox()), [first, second, third]);
  assert.deepEqual(inbox({ ackIds: [first, second] }), { acknowledged: 2, ackThrough: second });
  assert.deepEqual(inbox({ ackIds: [first] }), { acknowledged: 1, ackThrough: second });
  assert.deepEqual(ids(inbox()), [third]);
  fails('NOT_FOUND', () => inbox({ ackIds: [sent] }));
  assert.deepEqual(ids(db.call(y, 'inbox')), [foreign]);
  assert.deepEqual(ids(db.call(a, 'inbox')), [sent]);
  const reopened = restart();
  assert.deepEqual(ids(reopened.call(b, 'inbox')), [third]);
  assert.deepEqual(reopened.call(b, 'inbox', { ackIds: [third] }), { acknowledged: 1, ackThrough: third });
  assert.equal(reopened.call(b, 'inbox', { after: first }).through, third);
  assert.deepEqual(ids(reopened.call(b, 'thread', { id: first })), [first]);
});

test('explicit receipts are atomic across gaps, rotation, retries and read boundaries', t => {
  const { db, a, b, restart } = fixture(t);
  const viewer = db.issueViewer({ workspace, device: 'desk' }).token;
  const send = kind => db.call(a, 'send', { to: 'B', kind, text: 'body' }).id;
  const first = send('blocker');
  const question = send('question');
  const later = send('blocker');
  const last = send('blocker');
  const inbox = args => db.call(b, 'inbox', args);
  const ack = (...ackIds) => inbox({ ackIds });
  const wake = { summary: true, wakeSince: now };
  assert.deepEqual(ids(inbox({ summary: true })), [first, question, later, last]);
  fails('CONFLICT', () => ack(first));
  assert.deepEqual(ids(inbox({ limit: 3 })), [first, question, later]);
  fails('CONFLICT', () => ack(first, question));
  fails('CONFLICT', () => ack(first, last)); // Look-ahead row wasn't returned.
  fails('NOT_FOUND', () => ack(first, last + 1));
  assert.deepEqual(ack(later), { acknowledged: 1, ackThrough: 0 });
  assert.deepEqual(ack(later), { acknowledged: 1, ackThrough: 0 });
  assert.deepEqual(ids(inbox(wake)), [first, question, last]);
  assert.equal(db.overview(viewer).agents.find(a => a.alias === 'B').pending, 3);
  db.call(b, 'thread', { id: later });
  const rotated = db.issue({ workspace, alias: 'B', server: 'new', rotate: true }).token;
  const reopened = restart();
  const get = args => reopened.call(rotated, 'inbox', args);
  fails('CONFLICT', () => get({ ackIds: [first] }));
  assert.deepEqual(ids(get()), [first, question, last]);
  reopened.call(rotated, 'send', { to: 'A', kind: 'answer', replyTo: question, text: 'yes' });
  assert.deepEqual(get({ ackIds: [first, question] }), { acknowledged: 2, ackThrough: later });
  assert.deepEqual(ids(get()), [last]);
  assert.deepEqual(ids(reopened.call(rotated, 'thread', { id: later })), [later]);
});

test('retry keys compare parsed content, scoped by workspace and sender, across restarts', t => {
  const { db, a, b, add, restart } = fixture(t);
  const c = add('C');
  const x = add('A', other);
  const y = add('B', other);
  const input = { to: 'B', text: 'hello', key: 'job:1' };
  const parent = db.call(b, 'send', { to: 'A', text: 'context' });
  const first = db.call(a, 'send', input);
  assert.equal(db.call(c, 'send', input).duplicate, false);
  assert.equal(db.call(x, 'send', input).duplicate, false);
  assert.equal(db.call(y, 'inbox').messages.length, 1);
  const reopened = restart();
  const send = extra => reopened.call(a, 'send', { ...input, ...extra });
  assert.deepEqual(send({ text: ' hello ', topic: '', kind: 'info' }), { ...first, duplicate: true });
  for (const change of [{ to: 'C' }, { topic: 'topic' }, { text: 'new' },
    { kind: 'question' }, { replyTo: parent.id }]) fails('CONFLICT', () => send(change));
  assert.equal(reopened.call(b, 'inbox').messages.length, 2);
  assert.deepEqual(ids(reopened.call(c, 'inbox')), []);
});

test('an accepted keyed send is confirmable after the recipient leaves', t => {
  const { db, a, restart } = fixture(t);
  const input = { to: 'B', kind: 'question', text: 'ready?', key: 'job:01' };
  const receipt = db.call(a, 'send', input);
  db.revoke({ workspace, alias: 'B' });
  const reopened = restart();
  assert.deepEqual(reopened.call(a, 'send', input), { ...receipt, duplicate: true });
  fails('CONFLICT', () => reopened.call(a, 'send', { ...input, text: 'different' }));
  fails('NOT_FOUND', () => reopened.call(a, 'send', { ...input, key: 'job:02' }));
  assert.deepEqual(ids(reopened.call(a, 'thread', { id: receipt.id })), [receipt.id]);
});

test('threads admit only the pair, require incoming replies and enforce one answer per question', t => {
  const { db, a, b, add, restart } = fixture(t);
  const c = add('C');
  const x = add('A', other);
  const y = add('B', other);
  const { id } = db.call(a, 'send', { to: 'B', kind: 'question', text: 'ready?' });
  const reply = { to: 'A', text: 'yes', replyTo: id };
  for (const token of [c, x, y]) {
    fails('NOT_FOUND', () => db.call(token, 'thread', { id }));
    fails('NOT_FOUND', () => db.call(token, 'send', { ...reply, to: token === x ? 'B' : 'A' }));
  }
  fails('NOT_FOUND', () => db.call(a, 'send', { ...reply, to: 'B' }));
  fails('NOT_FOUND', () => db.call(b, 'send', { ...reply, to: 'C' }));
  const note = db.call(b, 'send', { ...reply, text: 'checking' });
  fails('INVALID', () => db.call(a, 'send', { ...reply, to: 'B', kind: 'answer', replyTo: note.id }));
  const separate = db.call(a, 'send', { to: 'B', text: 'other thread' });
  const answer = { ...reply, kind: 'answer', key: 'answer-1' };
  const sent = db.call(b, 'send', answer);
  assert.equal(sent.threadId, id);
  const follow = db.call(a, 'send', { to: 'B', text: 'thanks', replyTo: sent.id });
  assert.equal(follow.threadId, id);
  assert.deepEqual(ids(db.call(b, 'inbox')), [id, separate.id, follow.id]);
  db.call(b, 'inbox', { ackIds: [id, separate.id, follow.id] });

  const reopened = restart();
  assert.deepEqual(reopened.call(b, 'send', answer), { ...sent, duplicate: true });
  fails('CONFLICT', () => reopened.call(b, 'send', { ...answer, key: 'answer-2' }));
  fails('CONFLICT', () => reopened.call(b, 'send', { ...reply, kind: 'answer' }));
  const full = reopened.call(a, 'thread', { id: follow.id });
  assert.deepEqual(ids(full), [id, note.id, sent.id, follow.id]);
  assert.deepEqual(full.messages.map(m => m.replyTo), [null, id, id, sent.id]);
  assert.deepEqual(reopened.call(b, 'thread', { id: sent.id }), full);
  assert.deepEqual(reopened.call(b, 'thread', { id, limit: 2 }), {
    threadId: id, messages: full.messages.slice(0, 2), through: note.id, hasMore: true,
  });
  assert.deepEqual(reopened.call(a, 'thread', { id, after: note.id, limit: 2 }), {
    threadId: id, messages: full.messages.slice(2), through: follow.id, hasMore: false,
  });
  assert.deepEqual(reopened.call(a, 'thread', { id, after: follow.id }), {
    threadId: id, messages: [], through: follow.id, hasMore: false,
  });
  fails('NOT_FOUND', () => reopened.call(c, 'thread', { id: sent.id }));
});

test('concurrent writers deliver once per key and paginate in commit order', async t => {
  const { db, filename, a, b } = fixture(t);
  const workerData = { filename, token: a, modulePath: join(import.meta.dirname, '../src/mailbox.mjs') };
  async function write() {
    const worker = new Worker(`
      const { workerData, parentPort } = require('node:worker_threads');
      const { Mailbox } = require(workerData.modulePath);
      const db = new Mailbox(workerData.filename);
      for (let i = 0; i < 30; i++) {
        const result = db.call(workerData.token, 'send', { to: 'B', text: String(i), key: String(i) });
        parentPort.postMessage(result);
      }
      db.close();
    `, { eval: true, workerData });
    const results = [];
    worker.on('message', result => results.push(result));
    assert.deepEqual(await once(worker, 'exit'), [0]);
    return results;
  }
  const [left, right] = await Promise.all([write(), write()]);
  const first = db.call(b, 'inbox');
  const last = db.call(b, 'inbox', { after: first.through, limit: 25 });
  assert.equal(first.messages.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(last.hasMore, false);
  const messages = [...first.messages, ...last.messages];
  assert.equal(messages.length, 30);
  for (const [i, { id, text }] of messages.entries()) {
    assert.equal(text, String(i));
    assert.equal(left[i].id, id);
    assert.equal(right[i].id, id);
    assert.notEqual(left[i].duplicate, right[i].duplicate);
  }
});
