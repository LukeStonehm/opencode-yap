import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { watchDefinition } from '../src/watch.mjs';
import { Mailbox } from '../src/mailbox.mjs';

const workspace = 'work/team';
const other = 'personal/team';
const assign = { action: 'assign', title: 'Check draft', next: 'Reopen draft', link: 'https://example.org/issues/7', allowDuplicate: true };
const device = { workspace, device: 'desk' };
const wake = { summary: true, wakeSince: 1 };

function lab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yap-work-'));
  const filename = join(dir, 'mailbox.sqlite');
  let now = 100;
  const open = () => new Mailbox(filename, { now: () => ++now });
  let db = open();
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const member = (alias, space = workspace, rotate = false) =>
    db.issue({ workspace: space, alias, server: 'box', rotate }).token;
  const [lead, qa, peer] = ['Lead', 'QA', 'Peer'].map(alias => member(alias));
  const set = (alias, replace = false) => db.setCoordinator({ workspace, alias, replace });
  const call = (token, tool, args) => db.call(token, tool, args);
  const report = (token, work = {}) => call(token, 'who', { work });
  let retry = 0;
  const send = (token, to, work, extra) => call(token, 'send',
    { to, key: `key-${++retry}`, text: 'private-body', topic: 'private-topic', work, ...extra });
  const restart = () => { db.close(); db = open(); };
  return { advance(ms) { now += ms; }, get db() { return db; }, lead, qa, peer, filename, set, call, send, member, report, restart };
}

test('viewer authentication is separate, revocable and read-only, even across restarts', t => {
  const lab1 = lab(t);
  const { lead, qa, call, member, restart, filename } = lab1;
  const view = lab1.db.issueViewer(device).token;
  const second = lab1.db.issueViewer({ ...device, device: 'another' }).token;
  const elsewhere = lab1.db.issueViewer({ ...device, workspace: other }).token;
  const overview = (token = view, args) => lab1.db.overview(token, args);
  member('Foreign', other);
  assert.throws(() => overview(lead), { code: 'UNAUTHORIZED' });
  assert.throws(() => overview(view, { workspace: other }), { code: 'INVALID' });
  for (const tool of ['who', 'send', 'thread', 'inbox', 'status']) {
    assert.throws(() => call(view, tool), { code: 'UNAUTHORIZED' });
  }
  assert.deepEqual(overview(elsewhere).agents.map(a => a.alias), ['Foreign']);
  assert.ok(overview().agents.every(agent => agent.seenAt === null));
  const { seenAt } = call(qa, 'status', { state: 'busy', detail: 'private-detail', focus: 'Checking drafts' });
  const sent = call(lead, 'send', { to: 'QA', kind: 'question', text: 'private-text', topic: 'private-topic' });
  const snapshot = overview();
  const agent = () => overview().agents.find(a => a.alias === 'QA');
  assert.deepEqual(agent(), { alias: 'QA', state: 'busy', seenAt, focus: 'Checking drafts', focusAt: seenAt,
    pending: 1, unanswered: 1, lastBlockerAt: null, watch: 'unknown',
    watchCheckedAt: null, watchObservedAt: null, watchDuplicate: false });
  assert.doesNotMatch(JSON.stringify(snapshot), /private-|token|server|watchVersion/);
  restart();
  assert.deepEqual(overview(), snapshot);
  assert.equal(call(qa, 'inbox').messages[0].id, sent.id);
  assert.equal(agent().pending, 1);
  assert.throws(() => call(qa, 'inbox', { ackIds: [sent.id] }), { code: 'CONFLICT' });
  assert.equal(agent().pending, 1);
  assert.equal(agent().unanswered, 1);
  call(qa, 'send', { to: 'Lead', kind: 'answer', text: 'Yes', replyTo: sent.id });
  assert.equal(agent().unanswered, 0);
  assert.equal(agent().pending, 0);
  call(qa, 'inbox', { ackIds: [sent.id] });
  call(qa, 'send', { to: 'Lead', kind: 'blocker', text: 'private-blocker' });
  const when = agent().lastBlockerAt;
  assert.ok(when > 0);
  call(qa, 'status', { state: 'available' });
  assert.equal(agent().focus, 'Checking drafts');
  call(qa, 'status', { state: 'away', focus: '' });
  assert.equal(agent().focus, '');
  assert.equal(agent().lastBlockerAt, when);
  const rotate = { ...device, rotate: true };
  assert.throws(() => lab1.db.issueViewer(rotate, () => { throw new Error('disk'); }), /disk/);
  assert.deepEqual(overview(), overview(second));
  const replacement = lab1.db.issueViewer(rotate).token;
  assert.throws(() => overview(), { code: 'UNAUTHORIZED' });
  assert.ok(!readFileSync(filename).includes(replacement));
  lab1.db.revokeViewer(device);
  assert.throws(() => overview(replacement), { code: 'UNAUTHORIZED' });
  assert.equal(overview(second).workspace, workspace);
  assert.equal(overview(elsewhere).workspace, other);
});

test('emoji status replaces one shared line without adding mail or watch data', t => {
  const { lead, qa, call, report, restart } = lab(t);
  const focus = () => report(lead).agents.find(a => a.alias === 'QA').focus;
  const quiet = call(lead, 'inbox', wake);
  const status = fields => call(qa, 'status', { state: 'available', ...fields });
  status({ emoji: '🧪', focus: 'x'.repeat(138) });
  restart();
  status({});
  assert.equal(focus(), `🧪 ${'x'.repeat(138)}`);
  status({ emoji: '🛠️' });
  assert.equal(focus(), '🛠️');
  status({ focus: 'Reviewing' });
  assert.equal(focus(), 'Reviewing');
  status({ focus: '' });
  assert.equal(focus(), '');
  assert.deepEqual(call(lead, 'inbox', wake), quiet);
});

test('six verified assignments leave no pending receipts without acknowledging or losing mail', t => {
  const f = lab(t);
  const { lead, qa, peer, member, call, send, set, report, restart } = f;
  set('Lead');
  const viewer = f.db.issueViewer(device).token;
  const team = [['QA', qa], ['Peer', peer], ...['A', 'B', 'C', 'D'].map(alias => [alias, member(alias)])];
  const check = (leadCount, teamCount) => {
    const snapshot = f.db.overview(viewer);
    const counts = agents => Object.fromEntries(agents.map(a => [a.alias, a.pending]));
    const specialists = Object.fromEntries(team.map(([alias]) => [alias, teamCount]));
    assert.deepEqual(counts(snapshot.agents), { Lead: leadCount, ...specialists });
    assert.deepEqual(counts(report(lead, { openOnly: true }).agents), counts(snapshot.agents));
    assert.ok(snapshot.agents.every(a => a.unanswered === 0));
  };
  const tasks = team.map(([alias, token]) => ({ alias, token, id: send(lead, alias, assign).id }));
  check(0, 1);
  for (const { token, id } of tasks) {
    send(token, 'Lead', { action: 'update', id, version: 1, state: 'in_progress', next: 'Check draft' });
  }
  check(0, 0);
  for (const { token, id } of tasks) {
    send(token, 'Lead', { action: 'update', id, version: 2, state: 'ready_for_review',
      next: 'Review', evidence: 'Draft saved' });
  }
  check(6, 0);
  for (const { alias, id } of tasks) send(lead, alias, { action: 'verify', id, version: 3 });
  restart();
  check(0, 0);
  assert.equal(f.db.overview(viewer).activity.length, 24);
  for (const { token } of tasks) {
    assert.deepEqual(call(token, 'inbox', wake).messages, []);
    const inbox = call(token, 'inbox').messages;
    assert.deepEqual(inbox.map(m => m.work.state), ['assigned', 'verified']);
    assert.equal(inbox[1].text, 'private-body');
  }
  assert.equal(call(lead, 'inbox').messages.length, 12);
});

test('answering resolves just that question without skipping older mail or expiring pending items', t => {
  const f = lab(t);
  const { lead, qa, peer, member, call, send, set } = f;
  set('Lead');
  const viewer = f.db.issueViewer(device).token;
  const counts = alias => {
    const { pending, unanswered } = f.db.overview(viewer).agents.find(a => a.alias === alias);
    return [pending, unanswered];
  };
  const foreign = member('Lead', other);
  member('QA', other);
  send(foreign, 'QA', undefined, { kind: 'question' });
  const older = send(peer, 'QA', undefined, { kind: 'blocker' });
  const question = send(lead, 'QA', undefined, { kind: 'question' });
  send(qa, 'Lead', undefined, { replyTo: question.id }); // A plain reply isn't an answer.
  assert.deepEqual(counts('QA'), [2, 1]);
  assert.deepEqual(counts('Lead'), [0, 0]);
  const answer = send(qa, 'Lead', undefined, { replyTo: question.id, kind: 'answer' });
  assert.deepEqual(counts('QA'), [1, 0]);
  assert.deepEqual(counts('Lead'), [1, 0]);
  assert.deepEqual(call(qa, 'inbox', { ...wake, wakeSince: 3_600_100 }).messages, []);
  assert.deepEqual(counts('QA'), [1, 0]);
  assert.deepEqual(call(qa, 'inbox', wake).messages.map(m => m.id), [older.id]);
  assert.deepEqual(call(qa, 'inbox').messages.map(m => m.id), [older.id, question.id]);
  call(qa, 'inbox', { ackIds: [older.id] });
  call(lead, 'inbox');
  call(lead, 'inbox', { ackIds: [answer.id] });
  assert.deepEqual(counts('QA'), [0, 0]);
  assert.deepEqual(counts('Lead'), [0, 0]);
  assert.equal(call(qa, 'inbox').messages[0].id, question.id);
  assert.equal(call(qa, 'thread', { id: question.id }).messages.length, 3);
});

test('acknowledging an assignment only handles the notification', t => {
  const { lead, qa, call, send, report, set } = lab(t);
  set('Lead');
  const { id, work } = send(lead, 'QA', assign);
  call(qa, 'thread', { id });
  call(qa, 'inbox', { ackIds: [id] });
  const snapshot = report(lead);
  assert.equal(snapshot.agents.find(a => a.alias === 'QA').pending, 0);
  assert.deepEqual(snapshot.work, [work]);
  assert.equal(snapshot.activity.length, 1);
  assert.equal(snapshot.work[0].state, 'assigned');
});

test('coordinator role, assignment snapshots, conflict rollback, review and terminal states', t => {
  const f = lab(t);
  const { lead, qa, peer, call, send, report, set, restart, member } = f;
  const viewer = f.db.issueViewer(device).token;
  const snapshot = () => f.db.overview(viewer);
  assert.throws(() => set('Missing'), { code: 'NOT_FOUND' });
  assert.throws(() => send(lead, 'QA', assign), { code: 'INVALID' });
  set('Lead');
  assert.throws(() => set('Peer'), { code: 'CONFLICT' });
  assert.throws(() => send(qa, 'Peer', assign), { code: 'INVALID' });
  assert.throws(() => send(lead, 'QA', assign, { key: undefined }), { code: 'INVALID' });
  const first = send(lead, 'QA', assign, { key: 'unique' });
  const { id } = first.work;
  const update = { action: 'update', id, version: 1, state: 'blocked', next: 'Get access', waitingOn: 'Test account' };
  const before = snapshot();
  for (const fail of [
    () => send(qa, 'Lead', { action: 'verify', id, version: 1 }),
    () => send(lead, 'QA', { action: 'verify', id, version: 1 }),
    () => send(qa, 'Peer', update),
    () => send(peer, 'Lead', update),
    () => send(qa, 'Lead', { ...update, waitingOn: undefined }),
    () => send(lead, 'QA', { ...assign, title: 'Changed' }, { key: 'unique' }),
    () => send(lead, 'QA', undefined, { key: 'unique' }),
    () => send(qa, 'Lead', { ...update, version: 2 }),
  ]) assert.throws(fail, error => ['INVALID', 'CONFLICT', 'NOT_FOUND'].includes(error.code));
  assert.deepEqual(snapshot(), before);
  const blocked = send(qa, 'Lead', update, { replyTo: first.id });
  const pending = alias => snapshot().agents.find(a => a.alias === alias).pending;
  assert.equal(pending('Lead'), 1);
  assert.equal(pending('QA'), 0);
  assert.deepEqual(call(qa, 'thread', { id }).messages.map(m => m.work), [first.work, blocked.work]);
  assert.deepEqual(call(qa, 'inbox', wake).messages, []); // Superseded assignment
  const notices = call(lead, 'inbox', wake).messages;
  assert.deepEqual(notices.map(m => m.id), [blocked.id]);
  assert.doesNotMatch(JSON.stringify(notices), /Test account|private-|Check draft/);
  call(lead, 'thread', { id: blocked.id });
  call(lead, 'inbox', { ackIds: [blocked.id] });
  assert.equal(snapshot().agents.find(a => a.alias === 'QA').lastBlockerAt, blocked.work.updatedAt);
  assert.deepEqual(snapshot().work, [blocked.work]);
  assert.doesNotMatch(JSON.stringify(snapshot()), /private-/);
  assert.deepEqual(report(peer).work, []);
  assert.deepEqual(report(peer).activity, []);
  assert.deepEqual(report(lead).work, [blocked.work]);
  const ready = { action: 'update', id, version: 2, state: 'ready_for_review', next: 'Review results' };
  assert.throws(() => send(qa, 'Lead', ready), { code: 'INVALID' });
  send(qa, 'Lead', { ...ready, evidence: 'First run' });
  assert.throws(() => send(qa, 'Lead', { ...update, version: 3 }), { code: 'CONFLICT' });
  send(lead, 'QA', { action: 'request_changes', id, version: 3, next: 'Test offline' });
  assert.equal(pending('Lead'), 0);
  assert.equal(pending('QA'), 1);
  const check = send(qa, 'Lead', { ...ready, version: 4, evidence: 'Offline passed' });
  restart();
  const verified = send(lead, 'QA', { action: 'verify', id, version: check.work.version });
  assert.equal(verified.work.evidence, 'Offline passed');
  assert.equal(verified.work.state, 'verified');
  assert.deepEqual(report(lead, { openOnly: true }).work, []);
  assert.deepEqual(report(lead, { openOnly: true }).activity, []);
  assert.throws(() => send(qa, 'Lead', { ...update, version: 6 }), { code: 'CONFLICT' });
  assert.throws(() => send(lead, 'QA', { action: 'cancel', id, version: 6 }), { code: 'CONFLICT' });
  const newLead = member('Lead', workspace, true);
  assert.deepEqual(send(newLead, 'QA', assign, { key: 'unique' }), { ...first, duplicate: true });
  assert.equal(snapshot().activity.length, 6);
});

test('explicit reassignment and coordinator replacement never transfer mail or grant authority by timeout', t => {
  const f = lab(t);
  const { lead, qa, peer, set, member, call, send, report } = f;
  const successor = member('Next');
  set('Lead');
  const { id } = send(lead, 'QA', assign);
  call(lead, 'status', { state: 'stopped' });
  assert.throws(() => send(peer, 'QA', assign), { code: 'INVALID' });
  assert.throws(() => set('QA', true), { code: 'CONFLICT' });
  send(qa, 'Lead', { action: 'update', id, version: 1, state: 'awaiting_reply', next: 'Wait', waitingOn: 'User' });
  assert.equal(report(qa).coordinator, 'Lead');
  const move = { action: 'reassign', id, version: 2, next: 'Continue' };
  assert.throws(() => send(lead, 'QA', move), { code: 'INVALID' });
  const moved = send(lead, 'Peer', move, { key: 'move' });
  assert.deepEqual(send(lead, 'Peer', move, { key: 'move' }), { ...moved, duplicate: true });
  assert.deepEqual(report(qa).work, []);
  assert.equal(call(qa, 'inbox').messages.filter(m => m.text.includes('reassigned')).length, 1);
  assert.deepEqual(call(qa, 'inbox', wake).messages.map(m => m.kind), ['reassigned']);
  assert.deepEqual(report(peer).work, [moved.work]);
  assert.equal(report(peer).activity.length, 1);
  assert.throws(() => call(peer, 'thread', { id }), { code: 'NOT_FOUND' });
  assert.throws(() => send(qa, 'Lead', { action: 'update', id, version: 3, state: 'in_progress', next: 'Old' }),
    { code: 'NOT_FOUND' });
  set('Next', true);
  assert.deepEqual(report(successor).work, [moved.work]);
  assert.deepEqual(report(lead).work, []);
  assert.throws(() => call(successor, 'thread', { id: moved.id }), { code: 'NOT_FOUND' });
  assert.throws(() => send(lead, 'QA', assign), { code: 'INVALID' });
  const cancelled = send(successor, 'Peer', { action: 'cancel', id, version: 3 });
  assert.equal(cancelled.work.state, 'cancelled');
  assert.deepEqual(call(peer, 'inbox', wake).messages.map(m => m.id), [cancelled.id]);
});

test('reassigning back and forth leaves one current stop notice, even after a progress update', t => {
  const { lead, peer, qa, send, set, call, report } = lab(t);
  set('Lead');
  const { id } = send(lead, 'QA', assign);
  const move = (alias, version) => send(lead, alias, { action: 'reassign', id, version, next: 'Continue' });
  move('Peer', 1);
  move('QA', 2);
  move('Peer', 3);
  send(peer, 'Lead', { action: 'update', id, version: 4, state: 'in_progress', next: 'Checking' });
  const notices = call(qa, 'inbox').messages.filter(m => m.kind === 'reassigned');
  assert.equal(notices.length, 2);
  assert.deepEqual(call(qa, 'inbox', wake).messages.map(m => m.id), [notices[1].id]);
  assert.deepEqual(call(peer, 'inbox', wake).messages, []);
  assert.deepEqual(report(lead).agents.map(a => [a.alias, a.pending]), [['Lead', 0], ['Peer', 0], ['QA', 1]]);
});

test('pending review follows the operator handoff; revoking a member does not strand their work', t => {
  const { db, lead, qa, peer, member, call, send, report, set } = lab(t);
  set('Lead');
  const { id } = send(lead, 'QA', assign);
  const another = send(lead, 'QA', assign);
  const review = send(qa, 'Lead', { action: 'update', id, version: 1, state: 'ready_for_review',
    next: 'Check the run', evidence: 'Example passed' });
  const alerts = token => call(token, 'inbox', wake).messages;
  assert.deepEqual(alerts(lead).map(m => m.id), [review.id]);
  set('Peer', true);
  set('Peer');
  assert.deepEqual(alerts(lead), []);
  assert.deepEqual(alerts(peer).map(m => m.kind), ['handoff']);
  assert.deepEqual(report(peer).agents.map(a => [a.alias, a.pending]), [['Lead', 0], ['Peer', 1], ['QA', 1]]);
  assert.doesNotMatch(JSON.stringify(call(peer, 'inbox')), /private-|Example passed/);
  assert.equal(report(peer, { id }).work[0].evidence, 'Example passed');
  db.revoke({ workspace, alias: 'Peer' });
  assert.throws(() => set('QA', true), { code: 'CONFLICT' });
  const replacement = member('Replacement');
  set('Replacement', true);
  db.revoke({ workspace, alias: 'QA' });
  assert.throws(() => send(replacement, 'QA', assign), { code: 'NOT_FOUND' });
  assert.throws(() => send(lead, 'QA', { action: 'cancel', id, version: 2 }), { code: 'INVALID' });
  assert.equal(send(replacement, 'QA', { action: 'verify', id, version: 2 }).work.state, 'verified');
  assert.deepEqual(alerts(replacement).map(m => m.kind), ['handoff']);
  assert.equal(send(replacement, 'QA', { action: 'cancel', id: another.id, version: 1 }).work.state, 'cancelled');
  assert.deepEqual(report(replacement, { openOnly: true }).work, []);
  assert.deepEqual(alerts(replacement), []);
  send(replacement, 'Lead', assign);
  assert.deepEqual(alerts(replacement), []);
  assert.equal(report(replacement).agents.find(a => a.alias === 'Replacement').pending, 0);
  assert.throws(() => call(qa, 'inbox'), { code: 'UNAUTHORIZED' });
});

test('work reports have independent, workspace-scoped cursors and validate shared fields', t => {
  const f = lab(t);
  const { lead, set, send, report, member } = f;
  set('Lead');
  const elsewhere = member('Lead', other);
  member('QA', other);
  f.db.setCoordinator({ workspace: other, alias: 'Lead' });
  const foreign = send(elsewhere, 'QA', assign);
  assert.throws(() => send(lead, 'QA', { action: 'cancel', id: foreign.id, version: 1 }), { code: 'NOT_FOUND' });
  for (const extra of [{ link: 'file:///some' }, { link: 'https://name@example.org' }, { title: '\ud800' },
    { title: '' }, { next: '\n' }, { version: 1 }, { workspace: other }, { assignee: 'QA' }]) {
    assert.throws(() => send(lead, 'QA', { ...assign, ...extra }), { code: 'INVALID' });
  }
  const ids = Array.from({ length: 27 }, () => send(lead, 'QA', assign).id).reverse();
  send(lead, 'QA', { action: 'cancel', id: ids[0], version: 1 });
  const page = report(lead);
  assert.deepEqual(page.work.map(w => w.id), ids.slice(0, 25));
  assert.deepEqual(report(lead, { before: page.nextBefore }).work.map(w => w.id), ids.slice(25));
  const last = report(lead, { activityBefore: page.nextActivityBefore });
  assert.deepEqual(last.activity.map(e => e.id), ids.slice(24));
  assert.equal(last.nextActivityBefore, null);
  assert.deepEqual(report(lead, { id: foreign.id }).work, []);
  assert.equal(report(lead, { id: ids[0] }).activity.length, 2);
  assert.deepEqual(report(elsewhere).work, [foreign.work]);
});

function watcher(f, token, alias) {
  const { action, state } = watchDefinition({ workspace, alias, watchVersion: 'fixture' });
  const run = new (async () => {}).constructor('input', 'tools', action.code);
  let cursor = state;
  return async (minutes = 0) => {
    const input = { args: action.args, state: structuredClone(cursor), now: 1000 + minutes * 60_000 };
    const result = await run(input, { yap: { inbox: async args => ({
      ...f.call(token, 'inbox', args), watchVersion: action.args.watchVersion,
    }) } });
    if (result?.state) cursor = structuredClone(result.state);
    return result?.send?.prompt;
  };
}

for (const sameThread of [true, false]) {
  test(`three review cycles wake each side once per transition (same thread: ${sameThread})`, async t => {
    const f = lab(t);
    const { set, send, lead, qa } = f;
    set('Lead');
    const review = watcher(f, lead, 'Lead'), changes = watcher(f, qa, 'QA');
    let prior = send(lead, 'QA', assign);
    const id = prior.id;
    const reply = () => sameThread ? { replyTo: prior.id } : {};
    const expected = [], got = [];
    const check = async tick => {
      expected.push(`Yap inbox IDs: ${prior.id}`);
      got.push(await tick());
      assert.equal(await tick(), undefined);
    };
    await check(changes);
    for (let round = 1; round <= 3; round++) {
      const report = { action: 'update', id, version: prior.work.version,
        state: 'ready_for_review', next: 'Check', evidence: `Run ${round}` };
      const args = { ...reply(), key: `report-${round}` };
      prior = send(qa, 'Lead', report, args);
      await check(review);
      assert.equal(send(qa, 'Lead', report, args).duplicate, true);
      assert.equal(await review(), undefined);
      prior = send(lead, 'QA', { action: 'request_changes', id, version: prior.work.version,
        next: `Fix ${round}` }, reply());
      await check(changes);
    }
    assert.deepEqual(got, expected);
  });
}

for (const minutes of [55, 65, 24 * 60]) {
  test(`pending review after ${minutes} minutes busy and broker restart wakes only once`, async t => {
    const f = lab(t);
    const { set, send, lead, qa, call, restart, report } = f;
    set('Lead');
    const tick = watcher(f, lead, 'Lead');
    call(lead, 'status', { state: 'busy' });
    const { id } = send(lead, 'QA', assign);
    send(qa, 'Lead', { action: 'update', id, version: 1, state: 'blocked', waitingOn: 'Build', next: 'Test' });
    const ready = send(qa, 'Lead', { action: 'update', id, version: 2,
      state: 'ready_for_review', evidence: 'Tests passed', next: 'Check' });
    const question = send(qa, 'Lead', undefined, { kind: 'question' });
    assert.equal(await tick(), undefined);
    restart();
    call(lead, 'status', { state: 'available' });
    assert.equal(report(lead).work[0].state, 'ready_for_review');
    const first = await tick(minutes);
    assert.equal(await tick(minutes + 5), undefined);
    assert.equal(call(lead, 'inbox').messages.length, 3);
    assert.equal(first, `Yap inbox IDs: ${ready.id}, ${question.id}`);
  });
}

test('resolved review, acknowledged review, and superseded blocker stay quiet across absence', async t => {
  const f = lab(t);
  const { set, send, lead, qa, call, restart } = f;
  set('Lead');
  const tick = watcher(f, lead, 'Lead');
  for (const action of ['verify', 'cancel', 'acknowledge']) {
    const { id } = send(lead, 'QA', assign);
    const ready = send(qa, 'Lead', { action: 'update', id, version: 1,
      state: 'ready_for_review', evidence: 'Tests passed', next: 'Check' });
    if (action === 'acknowledge') {
      call(lead, 'inbox');
      call(lead, 'inbox', { ackIds: [ready.id] });
    } else send(lead, 'QA', { action, id, version: 2 });
  }
  const { id } = send(lead, 'QA', assign);
  send(qa, 'Lead', { action: 'update', id, version: 1, state: 'blocked', waitingOn: 'Build', next: 'Test' });
  send(qa, 'Lead', { action: 'update', id, version: 2, state: 'in_progress', next: 'Test' });
  restart();
  assert.equal(await tick(65), undefined);
  assert.equal(await tick(70), undefined);
});

test('Work uses its own eligibility even after chat exhausts its budget in the same thread', async t => {
  const f = lab(t);
  const { set, send, lead, qa } = f;
  set('Lead');
  const tick = watcher(f, qa, 'QA');
  const first = send(lead, 'QA', undefined, { kind: 'blocker' });
  assert.equal(await tick(), `Yap inbox IDs: ${first.id}`);
  const reply = send(qa, 'Lead', undefined, { replyTo: first.id });
  const second = send(lead, 'QA', undefined, { kind: 'blocker', replyTo: reply.id });
  assert.equal(await tick(), `Yap inbox IDs: ${second.id}`);
  for (let i = 0; i < 4; i++) {
    const extra = send(lead, 'QA', undefined, { kind: 'blocker', replyTo: reply.id });
    assert.equal(await tick(), `Yap inbox IDs: ${extra.id}`);
  }
  const item = send(lead, 'QA', assign, { replyTo: reply.id });
  send(lead, 'QA', undefined, { kind: 'blocker', replyTo: reply.id });
  assert.equal(await tick(), `Yap inbox IDs: ${item.id}`);
  assert.equal(await tick(), undefined);
});

test('a long absence delivers only current work across pages, once per ID', async t => {
  const f = lab(t);
  const { set, send, lead, qa, restart } = f;
  set('Lead');
  const tick = watcher(f, qa, 'QA');
  const ids = [];
  for (let i = 0; i < 28; i++) {
    send(lead, 'QA', undefined);
    ids.push(send(lead, 'QA', assign).id);
  }
  assert.equal(await tick(65), `Yap inbox IDs: ${ids.slice(0, 25).join(', ')}`);
  restart();
  assert.equal(await tick(70), `Yap inbox IDs: ${ids.slice(25).join(', ')}`);
  assert.equal(await tick(75), undefined);
});

test('adoption is quiet, issue duplicates are workspace-scoped, explicit and retry-safe', async t => {
  const { set, send, lead, qa, report, call, restart } = lab(t);
  set('Lead');
  const record = { action: 'adopt', title: 'Existing issue', next: 'Continue', link: 'https://github.com/Org/Repo/issues/42' };
  const first = send(lead, 'QA', record, { key: 'existing' });
  assert.equal(first.work.state, 'in_progress');
  assert.equal(first.work.adopted, true);
  assert.deepEqual(call(qa, 'inbox', wake).messages, []);
  restart();
  assert.equal(send(lead, 'QA', record, { key: 'existing' }).duplicate, true);
  assert.throws(() => send(lead, 'QA', { ...record, action: 'assign',
    link: 'https://github.com/org/repo/issues/42/?from=project#comment' }), { code: 'CONFLICT' });
  assert.throws(() => send(qa, 'Lead', record), { code: 'INVALID' });
  assert.equal(report(qa).work.length, 1);
  send(lead, 'QA', { ...record, allowDuplicate: true });
  assert.equal(report(lead).work.length, 2);
});

test('only local operator review can approve, request creative changes or release gated dependencies', async t => {
  const f = lab(t);
  const { send, lead, qa, set, call, report, restart } = f;
  set('Lead');
  const { id } = send(lead, 'QA', { ...assign, humanReview: true });
  const study = version => send(qa, 'Lead', { action: 'update', id, version, state: 'ready_for_review',
    next: 'Check', evidence: 'Visual comparison' });
  const verify = version => send(lead, 'QA', { action: 'verify', id, version });
  study(1);
  assert.equal(verify(2).work.state, 'awaiting_human_review');
  restart();
  const { work, attention } = report(lead, { openOnly: true });
  assert.equal(work[0].technicallyVerified, true);
  assert.equal(work[0].evidence, 'Visual comparison');
  assert.equal(attention[0].id, id);
  assert.equal(report(qa).attention, undefined);
  assert.throws(() => verify(3), { code: 'CONFLICT' });
  assert.throws(() => send(lead, 'QA', { action: 'approve', id, version: 3 }), { code: 'INVALID' });
  assert.throws(() => f.db.review({ workspace: other, id, version: 3, action: 'approve' }), { code: 'NOT_FOUND' });
  assert.equal(f.db.review({ workspace, id, version: 3, action: 'human_changes', next: 'Revise' }).state, 'changes_requested');
  assert.equal(call(qa, 'inbox', wake).messages.length, 1);
  study(4);
  verify(5);
  assert.throws(() => f.db.review({ workspace, id, version: 3, action: 'approve' }), { code: 'CONFLICT' });
  assert.equal(f.db.review({ workspace, id, version: 6, action: 'approve' }).state, 'approved');
  assert.equal(report(lead).activity[0].actor, 'Operator');
  assert.deepEqual(report(lead, { openOnly: true }).work, []);
  assert.deepEqual(call(qa, 'inbox', wake).messages, []);
  assert.equal(call(lead, 'inbox', wake).messages.length, 1);
});

test('dependency graph checks cycles and isolation, waits for all approvals and never treats cancellation as success', async t => {
  const f = lab(t);
  const { set, send, lead, qa, peer, member, report, restart, call } = f;
  set('Lead');
  const foreign = member('Lead', other);
  member('QA', other);
  f.db.setCoordinator({ workspace: other, alias: 'Lead' });
  const outside = send(foreign, 'QA', assign);
  const a = send(lead, 'QA', { ...assign, humanReview: true }).id;
  const b = send(lead, 'QA', assign).id;
  const c = send(lead, 'Peer', { ...assign, dependsOn: [a, b] }).id;
  const setDeps = (id, deps) => send(lead, 'QA', { id, action: 'dependencies', version: 1, next: 'Plan', dependsOn: deps });
  assert.throws(() => setDeps(a, [outside.id]), { code: 'NOT_FOUND' });
  assert.throws(() => setDeps(a, [a]), { code: 'CONFLICT' });
  assert.throws(() => setDeps(a, [c]), { code: 'CONFLICT' });
  assert.deepEqual(report(peer).work[0].waitingFor, [{ id: a }, { id: b }]);
  assert.equal(report(lead, { id: c }).work[0].waitingFor[0].assignee, 'QA');
  const submit = (who, id) => send(who, 'Lead', { id, version: 1, action: 'update',
    state: 'ready_for_review', evidence: 'Ready', next: 'Review' });
  assert.throws(() => submit(peer, c), { code: 'CONFLICT' });
  for (const id of [a, b]) {
    submit(qa, id);
    send(lead, 'QA', { id, version: 2, action: 'verify' });
  }
  restart();
  const notices = token => call(token, 'inbox', wake).messages.filter(m => m.kind === 'work_notice');
  assert.equal(notices(peer).length, 0);
  f.db.review({ workspace, id: a, version: 3, action: 'approve' });
  assert.equal(notices(peer).length, 1);
  assert.equal(notices(lead).length, 2);
  assert.deepEqual(report(peer).work[0].waitingFor, []);
  submit(peer, c);
  assert.equal(notices(peer).length, 0);
  const d = send(lead, 'QA', assign).id;
  const e = send(lead, 'QA', { ...assign, dependsOn: [d] }).id;
  send(lead, 'QA', { id: d, action: 'cancel', version: 1 });
  assert.equal(report(lead, { id: e }).work[0].waitingFor[0].state, 'cancelled');
  assert.throws(() => submit(qa, e), { code: 'CONFLICT' });
  assert.equal(setDeps(e, []).work.version, 2);
});

test('estimates, overdue checks and waits stay quiet unless coordination changes', async t => {
  const f = lab(t);
  const { lead, qa, call, set, report, send, restart, advance } = f;
  set('Lead');
  const minute = 60_000;
  const tick = watcher(f, lead, 'Lead');
  const { id } = send(lead, 'QA', { ...assign, expectedAt: 60 * minute, checkInBy: 15 * minute });
  const update = (version, fields) => send(qa, 'Lead', { id, version, action: 'update',
    state: 'in_progress', next: 'Keep going', ...fields });
  update(1, { expectedAt: 65 * minute });
  assert.equal(await tick(), undefined);
  update(2, { expectedAt: 101 * minute, delayReason: 'Waiting on build' });
  assert.match(await tick(), /Yap inbox IDs/);
  assert.equal(await tick(), undefined);
  advance(16 * minute);
  assert.equal(report(lead).attention[0].id, id);
  assert.match(await tick(), /Yap inbox IDs/);
  restart();
  update(3, { expectedAt: 102 * minute });
  assert.equal(await tick(), undefined);
  advance(90 * minute);
  assert.match(await tick(), /Yap inbox IDs/);
  assert.equal(await tick(), undefined);
  const wait = { state: 'blocked', waitingOn: 'Asset', checkInBy: null, expectedAt: null };
  update(4, wait);
  assert.match(await tick(), /Yap inbox IDs/);
  update(5, wait);
  assert.equal(await tick(), undefined);
  update(6, { ...wait, waitingOn: 'Another asset' });
  assert.match(await tick(), /Yap inbox IDs/);
  update(7, { state: 'ready_for_review', evidence: 'Done' });
  assert.deepEqual(call(lead, 'inbox', wake).messages.map(m => m.kind), ['info']);
  assert.equal(report(lead).work[0].expectedAt, undefined);
});

test('0.3.2 saved Work requests remain retryable with their original fields and sparse receipts', t => {
  const f = lab(t);
  const { lead, qa, set, call, report, restart, filename } = f;
  set('Lead');
  const work = { action: 'assign', title: 'Retained', next: 'Check' };
  const args = { to: 'QA', key: 'before-upgrade', text: 'Existing work', work };
  const saved = call(lead, 'send', args);
  const question = call(lead, 'send', { to: 'QA', kind: 'question', text: 'Later?' });
  const last = call(lead, 'send', { to: 'QA', text: 'Read' });
  call(qa, 'inbox');
  call(qa, 'inbox', { ackIds: [last.id] });
  const db = new DatabaseSync(filename);
  try {
    db.exec('DROP VIEW work_board; DROP TABLE work_meta; DROP TABLE work_alerts; DROP TABLE work_edges;');
    db.prepare('UPDATE work_events SET request = ? WHERE messageId = ?').run(JSON.stringify(work), saved.id);
  } finally { db.close(); }
  restart();
  assert.deepEqual(call(lead, 'send', args), { ...saved, duplicate: true });
  assert.deepEqual(report(lead).work, [saved.work]);
  assert.deepEqual(call(qa, 'inbox').messages.map(m => m.id), [saved.id, question.id]);
  assert.deepEqual(call(qa, 'inbox', wake).messages.map(m => m.id), [saved.id, question.id]);
});

test('a new dependency plan supersedes the last notice, including an acknowledged plan', t => {
  const { lead, qa, set, send, call } = lab(t);
  set('Lead');
  const [a, b, id] = [1, 2, 3].map(() => send(lead, 'QA', assign).id);
  const plan = (version, dependsOn) => send(lead, 'QA', { id, version, action: 'dependencies', dependsOn, next: 'Test' });
  const notices = () => call(qa, 'inbox', wake).messages.filter(m => m.kind === 'work_notice').map(m => m.id);
  plan(1, [a]);
  const [first] = notices();
  call(qa, 'inbox');
  call(qa, 'inbox', { ackIds: [first] });
  plan(2, [b]);
  const [second] = notices();
  assert.ok(second > first);
  plan(3, []);
  const [third] = notices();
  assert.ok(third > second);
  plan(4, []);
  assert.deepEqual(notices(), [third]);
  assert.deepEqual(call(qa, 'inbox').messages.filter(m => m.kind === 'work_notice').map(m => m.id), [second, third]);
});

test('repeated waits retain dependency releases and coordinator plan edits do not claim blockers', t => {
  const { lead, peer, qa, set, send, call, report } = lab(t);
  set('Lead');
  const base = send(lead, 'Peer', assign).id;
  const { id } = send(lead, 'QA', assign);
  const block = version => send(qa, 'Lead', { id, version, action: 'update', state: 'blocked', waitingOn: 'Asset', next: 'Test' });
  block(1);
  send(lead, 'QA', { id, version: 2, action: 'dependencies', next: 'Test', dependsOn: [base] });
  assert.equal(report(lead).agents.find(a => a.alias === 'Lead').lastBlockerAt, null);
  send(peer, 'Lead', { id: base, version: 1, action: 'update', state: 'ready_for_review', evidence: 'OK', next: 'Check' });
  send(lead, 'Peer', { id: base, version: 2, action: 'verify' });
  block(3);
  for (const token of [qa, lead]) {
    const active = call(token, 'inbox', wake).messages.map(m => m.id);
    const notices = call(token, 'inbox').messages.filter(m => m.text.includes('all dependencies cleared'));
    assert.equal(notices.length, 1);
    assert.ok(active.includes(notices[0].id));
  }
});

test('operator change notice survives progress; scoped reports omit unrelated attention', t => {
  const f = lab(t);
  const { lead, qa, set, send, call, report } = f;
  set('Lead');
  const { id } = send(lead, 'QA', { ...assign, humanReview: true });
  send(qa, 'Lead', { id, version: 1, action: 'update', state: 'ready_for_review', next: 'Check', evidence: 'Study' });
  send(lead, 'QA', { id, version: 2, action: 'verify' });
  assert.equal(report(lead, { id }).attention, undefined);
  f.db.review({ workspace, id, version: 3, action: 'human_changes', next: 'Revise' });
  send(qa, 'Lead', { id, version: 4, action: 'update', state: 'in_progress', next: 'Working' });
  assert.deepEqual(call(lead, 'inbox', wake).messages.map(m => m.kind), ['work_notice']);
});

test('minor revisions preserve material delays, recovery clears them, withdrawals retain reasons', t => {
  const { lead, qa, set, send, call, report } = lab(t);
  set('Lead');
  const { id } = send(lead, 'QA', { ...assign, expectedAt: 60 * 60_000 });
  const update = (version, minutes, reason) => send(qa, 'Lead', { id, version, action: 'update',
    state: 'in_progress', next: 'Continue', expectedAt: minutes && minutes * 60_000, delayReason: reason });
  const pending = () => call(lead, 'inbox', wake).messages.map(m => m.id);
  update(1, 100, 'Build');
  const [notice] = pending();
  assert.ok(notice);
  update(2, 101);
  assert.deepEqual(pending(), [notice]);
  assert.equal(report(lead).work[0].delayReason, 'Build');
  update(3, 70);
  assert.deepEqual(pending(), []);
  update(4, 92);
  assert.ok(pending()[0] > notice);
  update(5, null, 'Unknown impact');
  assert.equal(report(lead).work[0].delayReason, 'Unknown impact');
  assert.equal(pending().length, 1);
  update(6, 80);
  assert.deepEqual(pending(), []);
});

test('reassignments and former-owner notices share the same Work pause', async t => {
  const f = lab(t);
  const { lead, qa, set, send, advance, report } = f;
  set('Lead');
  const { id } = send(lead, 'QA', assign);
  const tick = watcher(f, qa, 'QA');
  assert.match(await tick(), /Yap inbox IDs/);
  for (let version = 1; version <= 12; version++) {
    send(lead, version % 2 ? 'Peer' : 'QA', { action: 'reassign', next: 'Test', id, version });
    const prompt = await tick();
    if (version < 12) assert.match(prompt, /Yap inbox IDs/);
    else assert.equal(prompt, undefined);
  }
  assert.equal(report(lead).delivery.paused[0].alias, 'QA');
  advance(31 * 60_000);
  assert.match(await tick(), /Yap inbox IDs/);
});

test('delivery policy health requires a fresh check after rotation', async t => {
  const f = lab(t);
  const { qa, lead, member, set, report } = f;
  set('Lead');
  const health = () => report(lead).agents.find(a => a.alias === 'QA').deliveryWatch;
  await watcher(f, qa, 'QA')();
  assert.equal(health(), true);
  const replacement = member('QA', workspace, true);
  assert.equal(health(), undefined);
  await watcher(f, replacement, 'QA')();
  assert.equal(health(), true);
});

test('withdrawal preserves the baseline across restart and restoration, until recovery', async t => {
  const f = lab(t);
  const { lead, qa, set, send, call, report, restart } = f;
  set('Lead');
  const tick = watcher(f, lead, 'Lead');
  const { id } = send(lead, 'QA', { ...assign, expectedAt: 60 * 60_000 });
  const update = (version, minutes, delayReason) => send(qa, 'Lead', {
    id, version, action: 'update', state: 'in_progress', next: 'Continue',
    expectedAt: minutes && minutes * 60_000, delayReason,
  });
  update(1, null, 'Awaiting build');
  restart();
  update(2, 180);
  const pending = () => call(lead, 'inbox', wake).messages.map(m => m.id);
  const [notice] = pending();
  assert.ok(notice);
  update(3, 179);
  assert.deepEqual(pending(), [notice]);
  assert.equal(report(lead).work[0].delayReason, 'Awaiting build');
  assert.equal(await tick(), `Yap inbox IDs: ${notice}`);
  assert.equal(await tick(), undefined);
  update(4, 75);
  assert.deepEqual(pending(), []);
  assert.equal(report(lead).work[0].delayReason, undefined);
});
