import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Mailbox } from '../src/mailbox.mjs';

const workspace = 'work/team';
const other = 'personal/team';
const assign = { action: 'assign', title: 'Check draft', next: 'Reopen draft', link: 'https://example.org/issues/7' };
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
  return { get db() { return db; }, lead, qa, peer, filename, set, call, send, member, report, restart };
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
