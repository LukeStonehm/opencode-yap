import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mailbox } from '../src/mailbox.mjs';
import { previousAction } from '../src/previous-watch.mjs';
import { migration, watchDefinition } from '../src/watch.mjs';

const binding = { workspace: 'test/team', alias: 'QA', watchVersion: 'current' };
const { workspace } = binding;
const AsyncFunction = (async () => {}).constructor;
const minute = 60_000;

function lab(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'yap-watch-'));
  let now = 1_800_000_000_000;
  const open = () => new Mailbox(join(dir, 'mailbox.sqlite'), { now: () => now });
  let db = open();
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const [lead, qa] = ['Lead', 'QA'].map(alias => db.issue({ workspace, alias, server: 'desk' }).token);
  db.setCoordinator({ workspace, alias: 'Lead' });
  const definition = watchDefinition({ ...binding, ...options });
  const { action } = definition;
  const run = new AsyncFunction('input', 'tools', action.code);
  const send = (extra = {}) => db.call(lead, 'send', { to: 'QA', kind: 'blocker', text: 'private', ...extra }).id;
  const call = (tool, args) => db.call(qa, tool, args);
  const root = send({ kind: 'info' });
  const parent = call('send', { to: 'Lead', replyTo: root, text: 'private' }).id;
  let state = definition.state;
  const tick = async ({ commit = true, override, error } = {}) => {
    let calls = 0;
    const result = await run({ state: structuredClone(state), args: action.args, now }, { yap: {
      inbox: args => {
        calls++;
        assert.deepEqual(args, { summary: true, after: state.after, limit: 25,
          delivery: { watchVersion: binding.watchVersion, ...(action.args.timerMs ? { timerMs: action.args.timerMs } : {}),
            ...(state.subscriber ? { subscriber: state.subscriber } : {}),
            ...(state.batch ? { confirm: state.batch } : {}) } });
        if (error) throw new Error(error);
        return { watchVersion: binding.watchVersion, ...(override ?? call('inbox', args)) };
      },
    } }) ?? {};
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(result), /private/);
    if (commit && result.state) state = structuredClone(result.state);
    return result;
  };
  return {
    tick, send, call, definition, get state() { return state; }, advance: minutes => { now += minutes * minute; },
    restart: () => { db.close(); db = open(); }, reply: () => send({ replyTo: parent }),
    stats: () => db.call(lead, 'who', { work: {} }).delivery,
  };
}

test('one summary per tick, no acknowledgement; timers and custom cursor remain opt-in', async t => {
  const { tick, definition, call } = lab(t);
  assert.deepEqual(definition.trigger, {
    type: 'event', server: 'yap', event: 'inbox.changed', args: { watchVersion: binding.watchVersion },
  });
  assert.equal(definition.expires, 'in 8 hours');
  assert.equal(definition.timeout, '30 seconds');
  assert.deepEqual(definition.action.code.match(/tools\.[\w.]+/g), ['tools.yap.inbox']);
  await tick();
  assert.deepEqual(await tick(), {});
  assert.equal(call('inbox').messages.length, 1);
  const timer = lab(t, { after: 3, every: '1 hour', expires: 'in 6 hours' });
  assert.equal(timer.definition.trigger.every, '1 hour');
  assert.equal(timer.definition.expires, 'in 6 hours');
  assert.equal(timer.send(), 3);
  assert.equal((await timer.tick()).send, undefined);
  assert.throws(() => watchDefinition({ ...binding, after: -1 }), RangeError);
});

test('defer a burst, release as one batch after restart; unrelated threads pass immediately', async t => {
  const f = lab(t);
  for (let i = 0; i < 6; i++) {
    const ids = [f.reply(), f.reply()];
    assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${ids.join(', ')}`);
  }
  const first = f.reply(), second = f.reply(), other = f.send();
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${other}`);
  f.restart();
  f.advance(9);
  assert.equal((await f.tick()).send, undefined);
  f.advance(1);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${first}, ${second}`);
  assert.equal((await f.tick()).send, undefined);
  assert.deepEqual(f.stats(), { checks: 10, quiet: 2, wakes: 8, batched: 7, duplicates: 0, deferrals: 2, paused: [] });
  f.advance(1440);
  assert.equal(f.stats().wakes, 0);
});

test('release rechecks sparse receipts; a growing thread cannot exhaust other conversations', async t => {
  const f = lab(t);
  for (let i = 0; i < 6; i++) { f.reply(); await f.tick(); }
  const later = f.reply();
  f.reply();
  await f.tick();
  f.call('inbox');
  f.call('inbox', { ackIds: [later] });
  f.advance(10);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${later + 1}`);
  for (let i = 0; i < 5; i++) { f.reply(); await f.tick(); }
  const held = f.reply();
  assert.equal((await f.tick()).send, undefined);
  assert.equal(f.stats().paused[0].alias, 'QA');
  assert.doesNotMatch(JSON.stringify(f.stats()), /thread|private/);
  assert.equal((await f.tick()).send, undefined);
  f.advance(30);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${held}`);
  assert.deepEqual(f.stats().paused, []);
});

test('a rejected send is retried; a concurrent check cannot duplicate a reserved wake', async t => {
  const f = lab(t);
  await f.tick(); // Acquire this automation's durable subscriber ID.
  const id = f.send({ key: 'one' });
  assert.equal(f.send({ key: 'one' }), id);
  assert.equal((await f.tick({ commit: false })).send.prompt, `Yap inbox IDs: ${id}`);
  assert.equal((await f.tick()).send, undefined);
  f.restart();
  f.advance(1);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${id}`);
  await f.tick();
  f.advance(60);
  assert.equal((await f.tick()).send, undefined);
  assert.equal(f.stats().duplicates, 1);
  assert.equal(f.stats().wakes, 1);
});

test('busy, away and offline keep backlog; answered questions expire by resolution only', async t => {
  const f = lab(t);
  const question = f.send({ kind: 'question' });
  const outstanding = f.send({ kind: 'question' });
  const blocker = f.reply();
  for (const state of ['away', 'busy']) {
    f.call('status', { state });
    assert.deepEqual(await f.tick(), {});
  }
  assert.deepEqual(await f.tick({ error: 'UNAVAILABLE: offline' }), {});
  f.call('send', { to: 'Lead', kind: 'answer', replyTo: question, text: 'Yes' });
  f.advance(1440);
  f.call('status', { state: 'available' });
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${outstanding}, ${blocker}`);
  assert.equal((await f.tick()).send, undefined);
});

test('reject malformed, foreign and unauthenticated batches without committing a cursor', async t => {
  const f = lab(t);
  const base = { workspace, self: 'QA', watchVersion: 'current', state: 'available', through: 9,
    subscriber: '00000000-0000-4000-8000-000000000001', batch: '00000000-0000-4000-8000-000000000000', messages: [{ id: 5, to: 'QA' }] };
  for (const extra of [{ state: 'stopped' }, { workspace: 'other' }, { self: 'Other' }, { watchVersion: 'old' }]) {
    assert.deepEqual(await f.tick({ override: { ...base, ...extra } }), { done: true });
  }
  for (const extra of [{ id: 10 }, { id: 0 }, { id: 'bad' }, { id: 1.1 }, { to: 'Other' }]) {
    assert.deepEqual(await f.tick({ override: { ...base, messages: [{ ...base.messages[0], ...extra }] } }), {});
  }
  for (const code of ['UNBOUND', 'UNAUTHORIZED']) {
    assert.deepEqual(await f.tick({ error: `${code}: unavailable` }), { done: true });
  }
});

test('migration checks installed schemas, identity and single matching watch; updates only the action', async () => {
  const session = 'ses_fixture';
  const program = migration(session, { ...binding, token: 'never-print' });
  assert.doesNotMatch(program, /never-print/);
  const run = new AsyncFunction('sessionID', 'tools', 'search', 'fetch', program);
  const old = { id: 'aut_fixture', sessionID: session, ...watchDefinition(binding), status: 'active', state: { after: 19 } };
  old.action.code = previousAction;
  const updates = [];
  const tools = { yap: { who: () => ({ workspace, self: 'QA', watchPolicy: 2, work: [] }) },
    automation: { list: () => ({ automations: [old] }), update: args => { updates.push(args); return { ...old, ...args }; } } };
  const search = () => ({ items: [{ path: 'tools.yap.inbox', signature: 'delivery ackIds' },
    { path: 'tools.yap.send', signature: 'adopt' }] });
  await assert.rejects(run('ses_wrong', tools, search));
  await assert.rejects(run(session, tools, () => ({ items: [] })));
  const status = running => async () => ({ ok: true, json: async () => ({ data: { ...old, running } }) });
  await assert.rejects(run(session, tools, search, status(true)), /running/);
  await run(session, tools, search, status(false));
  assert.deepEqual(updates, [{ id: old.id, action: watchDefinition(binding).action }]);
  old.trigger.args.watchVersion = 'rotated';
  await assert.rejects(run(session, tools, search));
  assert.equal(updates.length, 1);
});

for (const [every, minutes] of [[undefined, 5], ['15 minutes', 15], ['1 hour', 60]]) {
  test(`alternating ${every ?? 'event'} watches cannot replace an outstanding wake`, async t => {
    const f = lab(t, { every });
    const id = f.send({ kind: 'question' });
    const { action } = f.definition;
    const run = new AsyncFunction('input', 'tools', action.code);
    const states = [{ after: 0 }, { after: 0 }];
    const prompts = [];
    for (let n = 0; n < 6; n++) {
      for (const i of [n % 2, 1 - n % 2]) {
        const result = await run({ state: states[i], args: action.args },
          { yap: { inbox: args => ({ ...f.call('inbox', args), watchVersion: binding.watchVersion }) } });
        if (result?.state) states[i] = result.state;
        if (result?.send) prompts.push(result.send.prompt);
      }
      f.restart();
      f.advance(minutes);
    }
    assert.notEqual(states[0].subscriber, states[1].subscriber);
    assert.deepEqual(prompts, [`Yap inbox IDs: ${id}`]);
    assert.equal(f.stats().wakes, 1);
  });
}

test('a failed first check eventually releases its reservation to a replacement', async t => {
  const f = lab(t);
  const id = f.send();
  await f.tick({ commit: false });
  f.advance(5);
  assert.equal((await f.tick()).send, undefined);
  f.advance(10);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${id}`);
  await f.tick();
  assert.equal(f.stats().wakes, 1);
});

test('late confirmations update the original minute, never the current day', async t => {
  const f = lab(t);
  f.send();
  f.send();
  await f.tick();
  f.advance(25 * 60);
  await f.tick();
  assert.deepEqual(f.stats(), { checks: 1, quiet: 1, wakes: 0, batched: 0, duplicates: 0, deferrals: 0, paused: [] });
});

test('retrying a rejected mixed batch counts each deferred ID once', async t => {
  const f = lab(t);
  for (let i = 0; i < 6; i++) { f.reply(); await f.tick(); }
  const held = f.reply();
  const other = f.send();
  assert.equal((await f.tick({ commit: false })).send.prompt, `Yap inbox IDs: ${other}`);
  f.advance(1);
  f.restart();
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${other}`);
  assert.equal(f.stats().deferrals, 1);
  f.advance(9);
  assert.equal((await f.tick()).send.prompt, `Yap inbox IDs: ${held}`);
});
