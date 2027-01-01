import { randomUUID } from 'node:crypto';
import { reconciliationMs, watchGraceMs } from './protocol.mjs';

// Delivery is independent of the inbox receipt cursor. A second subscription
// shares the same queue, reservations and rate limits, even across adapters.
export const deliverySchema = `
  CREATE TABLE IF NOT EXISTS wake_state (
    workspace TEXT NOT NULL, alias TEXT NOT NULL, cursor INTEGER NOT NULL,
    batch TEXT, offeredAt INTEGER, offer TEXT, checkedAt INTEGER,
    PRIMARY KEY(workspace, alias),
    FOREIGN KEY(workspace, alias) REFERENCES members(workspace, alias)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS deferred (
    messageId INTEGER PRIMARY KEY REFERENCES messages(id), untilAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS wake_rates (
    workspace TEXT NOT NULL, alias TEXT NOT NULL, lane INTEGER NOT NULL,
    times TEXT NOT NULL, pauseUntil INTEGER NOT NULL,
    PRIMARY KEY(workspace, alias, lane)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS delivery_counts (
    workspace TEXT NOT NULL, minute INTEGER NOT NULL,
    checks INTEGER NOT NULL, quiet INTEGER NOT NULL, wakes INTEGER NOT NULL,
    batched INTEGER NOT NULL, duplicates INTEGER NOT NULL, deferrals INTEGER NOT NULL,
    PRIMARY KEY(workspace, minute)
  ) STRICT;
`;

const minute = 60_000;
const day = 1440 * minute;
const window = 30 * minute;
const grace = watchGraceMs - reconciliationMs;
const lease = 45_000; // Longer than the generated action's 30 second timeout.

export function countDelivery(db, workspace, now, {
  checks = 0, quiet = 0, wakes = 0, batched = 0, duplicates = 0, deferrals = 0,
}) {
  const bucket = now - now % minute;
  db.prepare(`DELETE FROM delivery_counts WHERE workspace = ? AND minute <= ?`).run(workspace, bucket - day);
  db.prepare(`INSERT INTO delivery_counts VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace, minute) DO UPDATE SET checks = checks + excluded.checks,
      quiet = quiet + excluded.quiet, wakes = wakes + excluded.wakes, batched = batched + excluded.batched,
      duplicates = duplicates + excluded.duplicates, deferrals = deferrals + excluded.deferrals`)
    .run(workspace, bucket, checks, quiet, wakes, batched, duplicates, deferrals);
}

export function diagnostics(db, workspace, now) {
  const counts = db.prepare(`SELECT coalesce(sum(checks),0) checks, coalesce(sum(quiet),0) quiet,
    coalesce(sum(wakes),0) wakes, coalesce(sum(batched),0) batched,
    coalesce(sum(duplicates),0) duplicates, coalesce(sum(deferrals),0) deferrals
    FROM delivery_counts WHERE workspace = ? AND minute > ?`).get(workspace, now - day);
  const paused = db.prepare(`SELECT alias, count(*) AS count, max(pauseUntil) AS untilAt
    FROM wake_rates WHERE workspace = ? AND pauseUntil > ? GROUP BY alias ORDER BY alias`).all(workspace, now);
  return { ...counts, paused };
}

// Positive lanes are private threads. Negative lanes are Work IDs, so a
// resubmission in a new conversation can't bypass a runaway review pause.
function confirm(db, member, row) {
  const { workspace, alias } = member;
  const { ids, lanes, through } = JSON.parse(row.offer);
  const clear = db.prepare('DELETE FROM deferred WHERE messageId = ?');
  for (const id of ids) clear.run(id);
  const record = db.prepare(`INSERT INTO wake_rates VALUES (?, ?, ?, ?, 0)
    ON CONFLICT(workspace, alias, lane) DO UPDATE SET times = excluded.times, pauseUntil = 0`);
  for (const [lane, times] of lanes) record.run(workspace, alias, lane, JSON.stringify([...times, row.offeredAt]));
  db.prepare(`UPDATE wake_state SET cursor = ?, batch = NULL, offer = NULL WHERE workspace = ? AND alias = ?`)
    .run(through, workspace, alias);
  row.cursor = through;
  row.batch = null;
  return ids.length;
}

export function deliver(db, member, { after, limit, delivery }, actionable, now) {
  const { workspace, alias, state, ack } = member;
  const key = [workspace, alias];
  const result = { workspace, self: alias, state, messages: [], through: after,
    subscriber: delivery.subscriber ?? randomUUID() };
  if (state === 'stopped') return result;
  const row = db.prepare(`INSERT INTO wake_state(workspace,alias,cursor,checkedAt) VALUES(?,?,?,?)
    ON CONFLICT(workspace,alias) DO UPDATE SET checkedAt = excluded.checkedAt RETURNING *`)
    .get(...key, after, now);
  const counts = { checks: 1, quiet: 1, deferrals: 0 };
  if (row.batch && delivery.confirm === row.batch) {
    const size = confirm(db, member, row);
    if (row.offeredAt > now - day) {
      countDelivery(db, workspace, row.offeredAt, { wakes: 1, batched: size - 1 });
    }
  }
  const finish = () => { countDelivery(db, workspace, now, counts); return result; };
  if (state !== 'available') return finish();
  if (row.batch) {
    // A different watch can run first on the next five-minute tick. It
    // cannot infer failure from its own state. Leave the owner two full
    // reconciliations to confirm before allowing recovery by a replacement.
    const { subscriber: owner, timerMs = 0 } = JSON.parse(row.offer);
    const takeover = 2 * Math.max(reconciliationMs, timerMs) + grace;
    const timeout = owner && owner === delivery.subscriber ? lease : takeover;
    if (now < row.offeredAt + timeout) return finish();
  }
  db.prepare(`DELETE FROM wake_rates WHERE workspace = ? AND alias = ? AND pauseUntil <= ?
    AND json_extract(times, '$[#-1]') <= ?`)
    .run(...key, now, now - window);

  const cursor = Math.max(row.cursor, ack);
  // Recheck eligibility before release: replies, sparse acknowledgements,
  // coordinator handoffs and superseding work all invalidate old notices.
  const candidates = db.prepare(`WITH fresh AS (
      SELECT id FROM messages WHERE workspace = ? AND recipient = ? AND id > ?
        AND ${actionable} ORDER BY id LIMIT 101
    ), held AS (
      SELECT messageId FROM deferred JOIN messages ON id = messageId
        WHERE workspace = ? AND recipient = ? AND id <= ? AND untilAt <= ?
        ORDER BY messageId LIMIT 101
    )
    SELECT id, threadId, (${actionable}) AS eligible,
      coalesce((SELECT workId FROM work_events WHERE messageId = messages.id),
               (SELECT workId FROM work_alerts WHERE messageId = messages.id),
               (SELECT workId FROM work_events WHERE notice = messages.id)) AS workId
    FROM messages WHERE id IN (SELECT id FROM fresh UNION ALL SELECT messageId FROM held)
    ORDER BY id LIMIT 101`).all(...key, cursor, ...key, cursor, now);
  const read = db.prepare('SELECT times, pauseUntil FROM wake_rates WHERE workspace = ? AND alias = ? AND lane = ?');
  const defer = db.prepare('INSERT OR IGNORE INTO deferred VALUES(?,?)');
  const extend = db.prepare('UPDATE deferred SET untilAt = ? WHERE messageId = ? AND untilAt < ?');
  const lanes = new Map();
  let through = cursor;
  for (const m of candidates.slice(0, 100)) {
    through = Math.max(through, m.id);
    if (!m.eligible || m.id <= ack) {
      db.prepare('DELETE FROM deferred WHERE messageId = ?').run(m.id);
      continue;
    }
    const lane = m.workId ? -m.workId : m.threadId;
    if (!lanes.has(lane)) {
      const rate = read.get(...key, lane);
      const times = rate ? JSON.parse(rate.times).filter(t => t > now - window) : [];
      let until = rate?.pauseUntil ?? 0;
      if (until <= now && times.length >= 12) {
        until = now + window;
        db.prepare('UPDATE wake_rates SET pauseUntil = ? WHERE workspace = ? AND alias = ? AND lane = ?')
          .run(until, ...key, lane);
      }
      if (lane > 0 && times.length >= 6) until = Math.max(until, times.at(-6) + 10 * minute);
      if (until > now) {
        if (defer.run(m.id, until).changes) counts.deferrals++;
        else extend.run(until, m.id, until);
        continue;
      }
      lanes.set(lane, times);
    }
    result.messages.push({ id: m.id, to: alias });
    if (result.messages.length === limit) break;
  }
  if (candidates.length <= 100 && result.messages.length < limit) {
    const last = db.prepare('SELECT max(id) AS id FROM messages WHERE workspace = ? AND recipient = ?').get(...key);
    through = Math.max(through, last.id ?? 0);
  }
  result.through = Math.max(after, through);
  if (result.messages.length) {
    counts.quiet = 0;
    result.batch = randomUUID();
    const offer = JSON.stringify({ subscriber: result.subscriber, timerMs: delivery.timerMs,
      ids: result.messages.map(m => m.id), lanes: [...lanes], through });
    db.prepare(`UPDATE wake_state SET batch = ?, offeredAt = ?, offer = ? WHERE workspace = ? AND alias = ?`)
      .run(result.batch, now, offer, ...key);
  } else {
    db.prepare(`UPDATE wake_state SET cursor = ?, batch = NULL, offer = NULL WHERE workspace = ? AND alias = ?`)
      .run(through, ...key);
  }
  return finish();
}
