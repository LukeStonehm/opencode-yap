import assert from 'node:assert/strict';
import test from 'node:test';
import { watchDefinition } from '../src/watch.mjs';

const binding = { workspace: 'test/team', alias: 'recipient', watchVersion: 'current' };
const start = 1_800_000_000_000;
const minute = 60_000;

function mail(id, fields) {
  return { id, threadId: id, to: binding.alias, kind: 'question', createdAt: start, ...fields };
}

// Run only the printed program, with the same JSON boundary and input as Code Mode.
function watch(options) {
  const definition = JSON.parse(JSON.stringify(watchDefinition({ ...binding, ...options })));
  const { action, state } = definition;
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction('input', 'tools', action.code);
  const input = { now: start, state, args: action.args, runs: 0 };
  const calls = [];
  async function tick(messages = [], overrides = {}) {
    const before = input.state.after;
    const tools = { yap: { inbox: async args => {
      calls.push(args);
      if (messages instanceof Error) throw messages;
      return {
        workspace: binding.workspace, self: binding.alias, state: 'available',
        watchVersion: binding.watchVersion,
        messages, through: messages.at(-1)?.id ?? before, hasMore: false, ...overrides,
      };
    } } };
    const result = await run(structuredClone(input), tools) ?? {};
    assert.equal(calls.length, ++input.runs);
    assert.deepEqual(calls.at(-1), { summary: true, after: before, limit: 25, wakeSince: input.now - 60 * minute });
    if (result.state) input.state = JSON.parse(JSON.stringify(result.state));
    return result;
  }
  return { definition, input, tick };
}

test('the default watch makes a single summary call and returns nothing when unchanged', async () => {
  const { definition, tick } = watch();
  assert.deepEqual(definition.trigger, {
    type: 'event', server: 'yap', event: 'inbox.changed', args: { watchVersion: binding.watchVersion },
  });
  assert.equal(definition.expires, 'in 8 hours');
  assert.equal(definition.timeout, '30 seconds');
  assert.equal(definition.action.type, 'code');
  assert.deepEqual(definition.action.code.match(/tools\.[\w.]+/g), ['tools.yap.inbox']);
  assert.deepEqual(await tick(), {});
});

test('private cursor, optional schedule and initial position; never acknowledges mail', async () => {
  const { definition, input, tick } = watch({ after: 7, every: '1 hour', expires: 'in 6 hours' });
  assert.equal(definition.trigger.every, '1 hour');
  assert.equal(definition.expires, 'in 6 hours');
  assert.equal(input.state.after, 7);
  assert.equal((await tick([mail(7)])).send, undefined);
  await tick([], { through: 12 }); // User explicitly acknowledged mail elsewhere.
  assert.equal(input.state.after, 12);
  assert.deepEqual((await tick([mail(13)])).send, { prompt: 'Yap inbox IDs: 13' });
  assert.throws(() => watch({ after: -1 }), RangeError);
});

test('batch only distinct fresh destination IDs; no message text reaches state or prompt', async () => {
  const { tick, input } = watch();
  const untrusted = 'opaque marker';
  const messages = [
    mail(1, { kind: 'info' }), mail(2, { to: 'someone-else' }),
    mail(3, { text: untrusted, from: untrusted, topic: untrusted, fromServer: untrusted }),
    mail(3), mail(4, { kind: 'answer', threadId: 2 }), mail(5, { kind: 'blocker' }),
    mail(untrusted), mail(Number.MAX_SAFE_INTEGER + 1), mail(1.5), mail(-1),
    mail(6, { createdAt: start - 61 * minute }), mail(7, { kind: untrusted }),
    mail(8, { createdAt: start + 10 * minute }),
  ];
  const result = await tick(messages);
  assert.deepEqual(result.send, { prompt: 'Yap inbox IDs: 3, 4, 5' });
  assert.ok(!JSON.stringify(result).includes(untrusted));
  assert.equal(input.state.after, 8);
  assert.equal((await tick(messages)).send, undefined);
});

test('offline, busy and away preserve the cursor; downtime ages mail out after an hour', async () => {
  const { tick, input } = watch();
  for (const state of ['away', 'busy']) assert.deepEqual(await tick([mail(1)], { state }), {});
  assert.deepEqual(await tick(new Error('UNAVAILABLE: offline')), {});
  assert.equal(input.state.after, 0);
  input.now += 45 * minute;
  assert.deepEqual((await tick([mail(1)])).send, { prompt: 'Yap inbox IDs: 1' });
  input.now += 20 * minute;
  assert.equal((await tick([mail(2)])).send, undefined);
  assert.equal(input.state.after, 2);
});

test('broker work notices wake by ID only, ordinary information stays quiet', async () => {
  const { tick } = watch();
  const result = await tick([
    mail(1, { kind: 'handoff' }), mail(2, { kind: 'reassigned' }),
    mail(3, { kind: 'info', workWake: true, text: 'private' }), mail(4, { kind: 'info' }),
  ]);
  assert.deepEqual(result.send, { prompt: 'Yap inbox IDs: 1, 2, 3' });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('overflow takes one page per tick and advances through quiet pages', async () => {
  const { tick, input } = watch();
  const page = Array.from({ length: 25 }, (_, i) => mail(i + 1, { kind: 'info' }));
  assert.equal((await tick(page, { hasMore: true })).send, undefined);
  assert.equal(input.state.after, 25);
  assert.deepEqual((await tick([mail(26)])).send, { prompt: 'Yap inbox IDs: 26' });
});

test('two wakes per thread, counted once per batch, leave other threads eligible', async () => {
  const { tick, input } = watch();
  const reply = id => mail(id, { threadId: 1 });
  assert.equal((await tick([reply(1), reply(2)])).send.prompt, 'Yap inbox IDs: 1, 2');
  assert.equal((await tick([reply(3)])).send.prompt, 'Yap inbox IDs: 3');
  assert.equal((await tick([reply(4)])).send, undefined);
  assert.equal((await tick([reply(5), mail(6)])).send.prompt, 'Yap inbox IDs: 6');
  for (let i = 7; i < 607; i += 25) {
    const messages = Array.from({ length: 25 }, (_, j) => mail(i + j));
    assert.equal((await tick(messages)).send.prompt, 'Yap inbox IDs: ' + messages.map(m => m.id).join(', '));
  }
  assert.equal(input.state.threads.length, 512);
  assert.equal(input.state.after, 606);
});

test('stopped, changed binding, unbound or revoked end the watch silently', async () => {
  for (const overrides of [{ state: 'stopped' }, { workspace: 'another' }, { self: 'another' },
    { watchVersion: 'replaced' }, { watchVersion: undefined }]) {
    assert.deepEqual(await watch().tick([mail(1)], overrides), { done: true });
  }
  for (const code of ['UNBOUND', 'UNAUTHORIZED']) {
    assert.deepEqual(await watch().tick(new Error(`${code}: unavailable`)), { done: true });
  }
});
