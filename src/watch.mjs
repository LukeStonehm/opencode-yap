import { maxTimerMs } from './protocol.mjs';
import { previousAction } from './previous-watch.mjs';

/* OpenCode authorizes static tool calls at creation. Keep binding data in args.
 * The saved batch ID only confirms a successful wake on the NEXT check.
 * OpenCode doesn't persist state if it rejects the send. Never ack mail here.
 */
const code = String.raw`
const { workspace, alias, watchVersion } = input.args;
const { after, batch, subscriber } = input.state;
if (!watchVersion || !Number.isSafeInteger(after) || after < 0) return { done: true };
let page;
try {
  const delivery = { watchVersion };
  if (input.args.timerMs) delivery.timerMs = input.args.timerMs;
  if (subscriber) delivery.subscriber = subscriber;
  if (batch) delivery.confirm = batch;
  page = await tools.yap.inbox({ summary: true, after, limit: 25, delivery });
} catch (error) {
  if (/\b(UNBOUND|UNAUTHORIZED):/.test(error?.message)) return { done: true };
  return;
}
if (page.watchVersion !== watchVersion || page.workspace !== workspace ||
    page.self !== alias || page.state === 'stopped') return { done: true };
if (page.state !== 'available' || !Number.isSafeInteger(page.through) || page.through < after) return;
if (typeof page.subscriber !== 'string' || !/^[0-9a-f-]{36}$/.test(page.subscriber)) return;
const next = { after: page.through, subscriber: page.subscriber };
if (!page.messages.length) {
  if (page.through !== after || batch || !subscriber) return { state: next };
  return;
}
if (typeof page.batch !== 'string' || !/^[0-9a-f-]{36}$/.test(page.batch) || page.messages.length > 25) return;
const ids = new Set();
for (const { id, to } of page.messages) {
  if (!Number.isSafeInteger(id) || id < 1 || id > page.through || to !== alias) return;
  ids.add(id);
}
return {
  state: { ...next, batch: page.batch },
  send: { prompt: 'Yap inbox IDs: ' + [...ids].join(', ') },
};
`.trim();

// Store the configured timer cadence with the owner of an offered batch.
// A second subscriber cannot tell when the owner's next check is due.
function timerInterval(every) {
  const match = /^(\d+)\s*(s(?:econds?)?|m(?:inutes?)?|h(?:ours?)?|d(?:ays?)?)$/i.exec(every.trim());
  const ms = match && Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2][0].toLowerCase()];
  if (!ms || ms > maxTimerMs) throw new RangeError('Use a timer in seconds, minutes, hours or days up to 7 days.');
  return ms;
}

export function watchDefinition({ workspace, alias, watchVersion, every, expires = 'in 8 hours', after = 0 }) {
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError('Invalid inbox cursor.');
  return {
    name: `Yap inbox: ${workspace}/${alias}`,
    trigger: every ? { type: 'every', every }
      : { type: 'event', server: 'yap', event: 'inbox.changed', args: { watchVersion } },
    action: { type: 'code', code, args: { workspace, alias, watchVersion,
      ...(every ? { timerMs: timerInterval(every) } : {}) } },
    state: { after },
    expires,
    timeout: '30 seconds',
  };
}

// Print a one-time Code Mode program for the owning session. The CLI has
// no OpenCode privileges; nothing runs until the operator requests it.
export function migration(session, binding) {
  const { action } = watchDefinition(binding);
  return `const expected = ${JSON.stringify(session)};
if (sessionID !== expected) throw Error('Use the owning session.');
const action = ${JSON.stringify(action)};
const { workspace, alias, watchVersion } = action.args;
const catalog = (await search({ namespace: 'yap' })).items;
const schema = catalog.find(t => t.path.endsWith('.inbox'))?.signature ?? '';
if (!schema.includes('ackIds') || !schema.includes('delivery') || schema.includes('ackThrough') ||
    !catalog.some(t => t.path.endsWith('.send') && t.signature.includes('adopt'))) {
  throw Error('Reconnect Yap in this project and check the catalog again.');
}
const current = await tools.yap.who({ work: { openOnly: true } });
if (current.workspace !== workspace || current.self !== alias || current.watchPolicy !== 2) {
  throw Error('Check broker version and session binding.');
}
const list = (await tools.automation.list()).automations.filter(a => a.sessionID === expected &&
  a.status !== 'done' && (a.trigger.server === 'yap' || a.action.args?.watchVersion === watchVersion));
if (list.length !== 1) throw Error('Expected one existing Yap watch. Inspect watches first.');
const [old] = list;
const a = old.action.args;
if (old.trigger.type !== 'event' || old.trigger.server !== 'yap' || old.trigger.event !== 'inbox.changed' ||
    old.trigger.args?.watchVersion !== watchVersion || old.action.type !== 'code' ||
    a?.watchVersion !== watchVersion || a.workspace !== workspace || a.alias !== alias ||
    !Number.isSafeInteger(old.state?.after) || old.state.after < 0) {
  throw Error('Check the event watch and binding before migrating.');
}
let runningCheck = 'verified';
let response;
try {
  response = await fetch('opencode:///api/experimental/automation/' + old.id);
} catch (error) {
  if (!String(error).includes('URLs are off')) throw error;
  // Stable builds can disable the experimental HTTP API. OpenCode will
  // finish any in-flight check with its old code; never replace its state.
  runningCheck = 'unavailable; verify next reconciliation';
}
if (response) {
  if (!response.ok) throw Error('Could not check whether the watch is running.');
  const live = (await response.json()).data;
  // Idle HTTP records can omit running entirely.
  if (!live || live.running === true || live.sessionID !== expected || live.status !== old.status ||
      live.action.code !== old.action.code || live.trigger.args?.watchVersion !== watchVersion) {
    throw Error('Watch is running or changed. Recheck before updating.');
  }
}
if (old.action.code !== action.code) {
  if (old.action.code !== ${JSON.stringify(previousAction)}) throw Error('Inspect customized action manually.');
  const updated = await tools.automation.update({ id: old.id, action });
  if (updated.id !== old.id || updated.expires !== old.expires || updated.status !== old.status ||
      updated.state.after < old.state.after) throw Error('Inspect watch after update.');
}
return { id: old.id, status: old.status, workspace, alias, policy: 2, runningCheck, reviewOpenWork: current.work.length };`;
}
