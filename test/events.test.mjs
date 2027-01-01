import assert from 'node:assert/strict';
import test from 'node:test';
import { watchSignals } from '../src/events.mjs';
import { reconciliationMs } from '../src/protocol.mjs';

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const events = [];
  const reports = [];
  const signals = watchSignals(v => events.push(v), (...args) => reports.push(args), 1500);
  t.after(signals.close);
  return { ...signals, events, reports, tick: ms => t.mock.timers.tick(ms) };
}

test('bursts have one fixed deadline per binding; reconnect and cancellation drain queued hints', t => {
  const { add, remove, hint, events, tick } = setup(t);
  add(1, 'work');
  add(2, 'personal');
  tick(150);
  assert.deepEqual(events.splice(0), ['work', 'personal']);
  hint('work', 'changed');
  tick(1000);
  hint('work', 'changed');
  hint('personal', 'changed');
  tick(499);
  assert.deepEqual(events, []);
  tick(1);
  assert.deepEqual(events, ['work']);
  hint('personal', 'ready');
  hint('work', 'changed');
  remove(1);
  hint('work', 'changed');
  tick(2000);
  assert.deepEqual(events, ['work', 'personal']);
});

test('health requires an outstanding signal, flags duplicate subscribers, times out and recovers', t => {
  const { add, remove, hint, checked, events, reports, tick } = setup(t);
  add(1, 'work');
  add(2, 'work');
  checked('work');
  tick(150);
  checked('personal');
  assert.deepEqual(reports, []);
  checked('work');
  checked('work');
  assert.deepEqual(reports.splice(0), [['work', 'checked', true]]);
  remove(2);
  hint('work', 'ready');
  tick(44_999);
  hint('work', 'ready');
  assert.deepEqual(reports, []);
  tick(1);
  assert.deepEqual(reports.splice(0), [['work', 'failed', false]]);
  tick(reconciliationMs - 45_150);
  assert.deepEqual(events, Array(4).fill('work'));
  checked('work');
  remove(1);
  tick(reconciliationMs);
  assert.deepEqual(reports, [['work', 'checked', false], ['work', 'ended', false]]);
  assert.equal(events.length, 4);
});

test('a rejected emission reports once, without exposing errors or overriding a later success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const reports = [];
  const pending = Promise.withResolvers();
  const signals = watchSignals(() => pending.promise, (...args) => reports.push(args), 0);
  signals.add(1, 'work');
  signals.add(2, 'personal');
  t.mock.timers.tick(150);
  signals.checked('work');
  pending.reject(new Error('private diagnostic'));
  await Promise.resolve();
  t.mock.timers.tick(45_000);
  assert.deepEqual(reports, [['work', 'checked', false], ['personal', 'failed', false]]);
  signals.close();
});
