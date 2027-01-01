// Exact 0.3.x event program. Refuse to replace a customized local action.
export const previousAction = String.raw`const { workspace, alias, watchVersion } = input.args;
const { after, threads } = input.state;
const wakeSince = Math.max(0, input.now - 3_600_000);
let page;
try {
  page = await tools.yap.inbox({ summary: true, after, limit: 25, wakeSince });
} catch (error) {
  if (/\b(UNBOUND|UNAUTHORIZED):/.test(error?.message)) return { done: true };
  return; // Offline: retry from the same cursor.
}

if (!watchVersion || page.watchVersion !== watchVersion ||
    page.workspace !== workspace || page.self !== alias || page.state === 'stopped') {
  return { done: true };
}
if (page.state !== 'available') return; // Busy or away: defer until available.
if (!Number.isSafeInteger(page.through) || page.through <= after) return;

const ids = new Set();
const batch = new Set();
for (const { id, threadId, to, kind, createdAt, workWake } of page.messages) {
  if (!Number.isSafeInteger(id) || id <= after || id > page.through || to !== alias) continue;
  if (!Number.isSafeInteger(threadId) || threadId < 1 || threadId > id) continue;
  if (!['question', 'answer', 'blocker', 'handoff', 'reassigned'].includes(kind) &&
      !(kind === 'info' && workWake === true)) continue;
  if (!Number.isSafeInteger(createdAt) || createdAt < wakeSince || createdAt > input.now + 60_000) continue;

  // Each thread gets two wakes in the last 512 thread batches, independent of other threads.
  if (threads.filter(t => t === threadId).length >= 2) continue;
  batch.add(threadId);
  ids.add(id);
}

const next = { after: page.through, threads: [...threads, ...batch].slice(-512) };
if (!ids.size) return { state: next };
return { state: next, send: { prompt: 'Yap inbox IDs: ' + [...ids].join(', ') } };`;
