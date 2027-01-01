import { YapError } from './protocol.mjs';

// A work event belongs to exactly one private message. Only the explicitly
// shared fields below may cross the boundary into a work report.
export const workSchema = `
  CREATE TABLE IF NOT EXISTS coordinators (
    workspace TEXT PRIMARY KEY,
    alias TEXT NOT NULL,
    handoff INTEGER REFERENCES messages(id),
    FOREIGN KEY (workspace, alias) REFERENCES members(workspace, alias)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS focus (
    workspace TEXT NOT NULL,
    alias TEXT NOT NULL,
    focus TEXT NOT NULL,
    focusAt INTEGER NOT NULL,
    PRIMARY KEY (workspace, alias),
    FOREIGN KEY (workspace, alias) REFERENCES members(workspace, alias)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS work_items (
    id INTEGER PRIMARY KEY REFERENCES messages(id),
    workspace TEXT NOT NULL,
    title TEXT NOT NULL,
    link TEXT NOT NULL,
    latest INTEGER NOT NULL UNIQUE REFERENCES messages(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_space ON work_items(workspace, id);
  CREATE TABLE IF NOT EXISTS work_events (
    messageId INTEGER PRIMARY KEY REFERENCES messages(id),
    workId INTEGER NOT NULL REFERENCES work_items(id),
    version INTEGER NOT NULL,
    assignee TEXT NOT NULL,
    state TEXT NOT NULL,
    next TEXT NOT NULL,
    waitingOn TEXT NOT NULL,
    evidence TEXT NOT NULL,
    request TEXT NOT NULL,
    notice INTEGER UNIQUE REFERENCES messages(id),
    UNIQUE(workId, version)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS work_history AS
    SELECT w.workspace, e.workId, e.messageId, w.title, w.link, w.latest, e.version,
           e.assignee, e.state, e.next, e.waitingOn, e.evidence,
           m.sender AS actor, m.createdAt AS updatedAt
    FROM work_items w JOIN work_events e ON e.workId = w.id
    JOIN messages m ON m.id = e.messageId AND m.workspace = w.workspace;
  CREATE TABLE IF NOT EXISTS work_meta (
    messageId INTEGER PRIMARY KEY REFERENCES work_events(messageId),
    details TEXT NOT NULL,
    responsibility INTEGER REFERENCES messages(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS work_responsibility ON work_meta(responsibility);
  CREATE TABLE IF NOT EXISTS work_edges (
    workId INTEGER NOT NULL REFERENCES work_items(id),
    prerequisite INTEGER NOT NULL REFERENCES work_items(id),
    PRIMARY KEY(workId, prerequisite)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS incoming_edges ON work_edges(prerequisite);
  CREATE TABLE IF NOT EXISTS work_estimates (
    workId INTEGER PRIMARY KEY REFERENCES work_items(id),
    baseline INTEGER NOT NULL, notified INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS work_alerts (
    workId INTEGER NOT NULL REFERENCES work_items(id), reason TEXT NOT NULL,
    messageId INTEGER NOT NULL UNIQUE REFERENCES messages(id),
    PRIMARY KEY(workId, reason)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS work_board AS
    SELECT h.*, d.details, CASE WHEN d.messageId IS NULL THEN h.messageId
      ELSE d.responsibility END AS responsibility,
      json_extract(e.request,'$.action') AS action
    FROM work_history h JOIN work_events e ON h.messageId = e.messageId
    LEFT JOIN work_meta d ON h.messageId = d.messageId;
`;

const fields = `workId AS id, version, title, assignee, state, link, next, waitingOn, evidence, updatedAt, details`;
const open = `state NOT IN ('verified', 'approved', 'cancelled')`;
const current = 'messageId = latest';

// Only the latest request for the responsible party is actionable. Internal
// notice kinds cannot be sent by members. A handoff covers work open at
// the switch. A stop notice is obsolete once the recipient gets the work back.
export const workWake = `
  (kind = 'info' AND EXISTS (
    SELECT 1 FROM work_events origin JOIN work_items w ON w.id = origin.workId
    JOIN work_board h ON h.messageId = w.latest WHERE origin.messageId = messages.id
      AND h.workspace = messages.workspace AND h.responsibility = messages.id AND (
        (messages.recipient = h.assignee AND h.state IN ('assigned', 'in_progress', 'changes_requested', 'cancelled'))
        OR (h.state IN ('blocked', 'awaiting_reply', 'ready_for_review')
          AND messages.recipient = (SELECT alias FROM coordinators WHERE workspace = messages.workspace))
      )
  )) OR (kind = 'work_notice' AND EXISTS (
    SELECT 1 FROM work_alerts a JOIN work_items w ON w.id = a.workId
    WHERE a.messageId = messages.id AND w.workspace = messages.workspace
  )) OR (kind = 'handoff' AND EXISTS (
    SELECT 1 FROM coordinators WHERE workspace = messages.workspace AND handoff = messages.id
  ) AND EXISTS (
    SELECT 1 FROM work_history h WHERE h.workspace = messages.workspace
      AND h.workId < messages.id AND ${current} AND ${open}
  )) OR (kind = 'reassigned' AND EXISTS (
    SELECT 1 FROM work_events e JOIN work_items w ON w.id = e.workId
    WHERE e.notice = messages.id AND w.workspace = messages.workspace AND NOT EXISTS (
      SELECT 1 FROM work_events later WHERE later.workId = e.workId
        AND later.version > e.version AND later.assignee = messages.recipient
    )
  ))`;

export function coordinator(db, workspace) {
  return db.prepare('SELECT alias FROM coordinators WHERE workspace = ?').get(workspace)?.alias ?? null;
}

export function setCoordinator(db, { workspace, alias, replace = false }, now) {
  if (typeof replace !== 'boolean') throw new YapError('INVALID', 'Invalid replacement flag.');
  if (!db.prepare(`SELECT 1 FROM members WHERE workspace = ? AND alias = ? AND tokenHash IS NOT NULL`)
    .get(workspace, alias)) throw new YapError('NOT_FOUND', 'Active workspace member required.');
  const prior = coordinator(db, workspace);
  if (prior === alias) return { workspace, coordinator: alias };
  if (prior && !replace) {
    throw new YapError('CONFLICT', 'Coordinator already set. Replace explicitly.');
  }
  if (db.prepare(`SELECT 1 FROM work_history WHERE workspace = ? AND assignee = ? AND ${current} AND ${open}`)
    .get(workspace, alias)) throw new YapError('CONFLICT', 'Resolve or reassign this member’s open work first.');
  let handoff = null;
  if (prior && db.prepare(`SELECT 1 FROM work_history WHERE workspace = ? AND ${current} AND ${open}`).get(workspace)) {
    // The operator, not the previous session, initiated this transition.
    handoff = db.prepare(`INSERT INTO messages(workspace, sender, fromServer, recipient, kind, text, topic, createdAt)
      VALUES (?, ?, 'broker', ?, 'handoff', 'Yap: the operator changed coordinators. Check the open work report.', '', ?)
      RETURNING id`).get(workspace, prior, alias, now).id;
  }
  db.prepare('INSERT OR REPLACE INTO coordinators(workspace, alias, handoff) VALUES (?, ?, ?)')
    .run(workspace, alias, handoff);
  db.prepare(`DELETE FROM work_alerts WHERE workId IN (SELECT id FROM work_items WHERE workspace = ?)
    AND reason IN ('due','check','delay','decision','unlocked')`).run(workspace);
  return { workspace, coordinator: alias };
}

const closedStates = ['verified', 'approved', 'cancelled'];
const reviewing = ['ready_for_review', 'awaiting_human_review'];

function snapshot({ details, ...row }) {
  return { ...row, ...JSON.parse(details ?? '{}') };
}

function currentItem(db, workspace, id) {
  const row = db.prepare(`SELECT ${fields}, responsibility FROM work_board
    WHERE workspace = ? AND workId = ? AND ${current}`).get(workspace, id);
  return row && snapshot(row);
}

export function eventSnapshot(db, workspace, messageId) {
  return snapshot(db.prepare(`SELECT ${fields} FROM work_board WHERE workspace = ? AND messageId = ?`)
    .get(workspace, messageId));
}

function issueKey(link) {
  const url = new URL(link);
  if (url.hostname !== 'github.com') return url.href;
  const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/i.exec(url.pathname);
  return match ? `${match[1]}/${match[2]}#${Number(match[3])}`.toLowerCase() : url.href;
}

function dependencies(db, workspace, id, ids) {
  const exists = db.prepare('SELECT 1 FROM work_items WHERE workspace = ? AND id = ?');
  const cycle = db.prepare(`WITH RECURSIVE reachable(id) AS (
    SELECT ? UNION SELECT prerequisite FROM work_edges JOIN reachable ON workId = reachable.id
  ) SELECT 1 FROM reachable WHERE id = ?`);
  db.prepare('DELETE FROM work_edges WHERE workId = ?').run(id);
  for (const dep of ids) {
    if (!exists.get(workspace, dep)) throw new YapError('NOT_FOUND', 'Dependency not found.');
    if (cycle.get(dep, id)) throw new YapError('CONFLICT', 'Circular dependency.');
    db.prepare('INSERT INTO work_edges VALUES (?, ?)').run(id, dep);
  }
}

function waiting(db, workspace, id) {
  return db.prepare(`SELECT h.workId AS id, h.assignee, h.state FROM work_edges e
    JOIN work_history h ON h.workId = e.prerequisite
    WHERE h.workspace = ? AND e.workId = ? AND h.messageId = h.latest
      AND h.state NOT IN ('verified','approved') ORDER BY h.workId`).all(workspace, id);
}

function clear(db, id, reason) {
  db.prepare('DELETE FROM work_alerts WHERE workId = ? AND reason = ?').run(id, reason);
}

// System notices retain their history after resolution. Removing the alert
// only withdraws eligibility; it never modifies an inbox acknowledgement.
function alert(db, workspace, id, reason, from, to, text, now) {
  if (db.prepare('SELECT 1 FROM work_alerts WHERE workId = ? AND reason = ?').get(id, reason)) return;
  const { id: messageId } = db.prepare(`INSERT INTO messages(workspace,sender,fromServer,recipient,kind,text,topic,createdAt)
    VALUES(?,?,'broker',?,'work_notice',?,'',?) RETURNING id`)
    .get(workspace, from, to, `Work #${id}: ${text}. Check the current work report.`, now);
  db.prepare('INSERT INTO work_alerts VALUES (?,?,?)').run(id, reason, messageId);
}

// A small follow-up edit cannot resolve a material slip. Compare with the
// schedule before the delay, keeping minor revisions cumulative. Re-arm
// only after recovery or another material slip beyond the last alert.
function estimate(db, workspace, id, assignee, lead, now, expected, prior, reset) {
  if (reset) {
    db.prepare('DELETE FROM work_estimates WHERE workId = ?').run(id);
    clear(db, id, 'delay');
    return false;
  }
  const previous = db.prepare('SELECT * FROM work_estimates WHERE workId = ?').get(id);
  const base = Math.min(previous?.baseline ?? prior ?? Infinity, expected ?? Infinity);
  if (!Number.isFinite(base)) return false;
  const threshold = 30 * 60_000;
  let notified = previous?.notified ?? null;
  const delayed = !expected || expected - base >= threshold;
  if (!delayed) {
    clear(db, id, 'delay');
    notified = null;
  } else if (!expected || !notified || expected - notified >= threshold) {
    clear(db, id, 'delay');
    alert(db, workspace, id, 'delay', assignee, lead, 'delivery estimate slipped or withdrawn', now);
    notified = expected ?? null;
  }
  db.prepare('INSERT OR REPLACE INTO work_estimates VALUES (?,?,?)').run(id, base, notified);
  return delayed;
}

export function checkDeadlines(db, { workspace, alias }, now) {
  if (alias !== coordinator(db, workspace)) return;
  // Run only in the coordinator's existing watch transaction. No timer,
  // viewer writes, synthetic progress or work version changes.
  for (const [field, reason, label] of [
    ['expectedAt', 'due', 'delivery overdue'], ['checkInBy', 'check', 'check-in overdue'],
  ]) {
    const due = db.prepare(`SELECT workId, assignee FROM work_board h
      WHERE workspace = ? AND ${current} AND ${open}
        AND state NOT IN ('ready_for_review','awaiting_human_review')
        AND json_extract(details, ?) <= ?
        AND NOT EXISTS (SELECT 1 FROM work_alerts a WHERE a.workId = h.workId AND a.reason = ?)
      LIMIT 25`).all(workspace, '$.' + field, now, reason);
    for (const item of due) alert(db, workspace, item.workId, reason, item.assignee, alias, label, now);
  }
}

function unlocked(db, workspace, id, lead, now) {
  for (const row of db.prepare(`SELECT h.workId, h.assignee FROM work_edges e JOIN work_history h ON h.workId = e.workId
    WHERE h.workspace = ? AND e.prerequisite = ? AND h.messageId = h.latest AND ${open}`).all(workspace, id)) {
    if (waiting(db, workspace, row.workId).length) continue;
    alert(db, workspace, row.workId, 'resume', lead, row.assignee, 'all dependencies cleared', now);
    alert(db, workspace, row.workId, 'unlocked', row.assignee, lead, 'all dependencies cleared', now);
  }
}

export function decide(db, { workspace, id, version, action, next }, now) {
  const lead = coordinator(db, workspace);
  const item = currentItem(db, workspace, id);
  if (!item) throw new YapError('NOT_FOUND', 'Assignment not found.');
  if (item.version !== version || item.state !== 'awaiting_human_review') {
    throw new YapError('CONFLICT', 'Review changed or no longer pending.');
  }
  const message = db.prepare(`INSERT INTO messages(workspace,sender,fromServer,recipient,kind,text,topic,createdAt)
    VALUES(?,?,'broker',?,'info',?,'',?) RETURNING id`)
    .get(workspace, lead, item.assignee, action === 'approve' ? 'Operator approved.' : 'Operator requested changes.', now);
  const result = recordWork(db, { workspace, alias: lead, server: 'broker' }, item.assignee,
    message.id, { action, id, version, next }, now);
  alert(db, workspace, id, 'decision', item.assignee, lead, result.state === 'approved'
    ? 'operator approved' : 'operator requested changes', now);
  return result;
}

// Called inside the same transaction as delivery. A stale report, bad target
// or invalid transition rolls back the message, retry key and contact time.
export function recordWork(db, { workspace, alias, server }, to, messageId, work, now) {
  const lead = coordinator(db, workspace);
  const { action } = work;
  const isUpdate = action === 'update';
  if (!lead || (isUpdate ? to !== lead : alias !== lead)) {
    throw new YapError('INVALID', 'Only the coordinator allocates or reviews work. Report updates to the coordinator.');
  }

  let previous;
  if (action === 'assign' || action === 'adopt') {
    if (work.link && !work.allowDuplicate) {
      const key = issueKey(work.link);
      const duplicate = db.prepare(`SELECT workId,link FROM work_history
        WHERE workspace = ? AND ${current} AND ${open} AND link <> ''`).all(workspace)
        .find(row => issueKey(row.link) === key);
      if (duplicate) throw new YapError('CONFLICT', `Open work #${duplicate.workId} already links this issue. Check it before using allowDuplicate.`);
    }
    db.prepare('INSERT INTO work_items(id, workspace, title, link, latest) VALUES (?, ?, ?, ?, ?)')
      .run(messageId, workspace, work.title, work.link ?? '', messageId);
  } else {
    previous = currentItem(db, workspace, work.id);
    if (!previous || (isUpdate && alias !== previous.assignee)) {
      throw new YapError('NOT_FOUND', 'Assignment not found.');
    }
    if (work.version !== previous.version || closedStates.includes(previous.state)) {
      throw new YapError('CONFLICT', 'Assignment changed or closed. Check who with work.id.');
    }
    if (action === 'reassign' && to === previous.assignee) {
      throw new YapError('INVALID', 'Reassign to a different member.');
    }
    if (!isUpdate && action !== 'reassign' && to !== previous.assignee) {
      throw new YapError('INVALID', 'Address the current assignee.');
    }
    if (['verify', 'request_changes'].includes(action) && previous.state !== 'ready_for_review') {
      throw new YapError('CONFLICT', 'Work is not ready for review.');
    }
    if (reviewing.includes(previous.state) && (isUpdate || action === 'dependencies')) {
      throw new YapError('CONFLICT', 'Waiting for the coordinator to review.');
    }
    db.prepare('UPDATE work_items SET latest = ? WHERE workspace = ? AND id = ?')
      .run(messageId, workspace, work.id);
  }

  const workId = previous?.id ?? messageId;
  let notice = null;
  let state = 'assigned';
  if (isUpdate) {
    state = work.state;
    const waiting = state === 'blocked' || state === 'awaiting_reply';
    if (waiting !== Boolean(work.waitingOn)) {
      throw new YapError('INVALID', waiting ? 'Specify waitingOn.' : 'Clear waitingOn when resuming work.');
    }
    if (state === 'ready_for_review' && !work.evidence) {
      throw new YapError('INVALID', 'Submit evidence for review.');
    }
  } else if (action === 'reassign') {
    // The former assignee gets a separate notice, never the new conversation.
    notice = db.prepare(`INSERT INTO messages(workspace, sender, fromServer, recipient, kind, text, topic, createdAt)
                VALUES (?, ?, ?, ?, 'reassigned', ?, '', ?) RETURNING id`)
      .get(workspace, alias, server, previous.assignee, `Work #${workId} has been reassigned.`, now).id;
  } else if (action === 'request_changes' || action === 'human_changes') state = 'changes_requested';
  else if (action === 'verify') state = previous.humanReview ? 'awaiting_human_review' : 'verified';
  else if (action === 'approve') state = 'approved';
  else if (action === 'cancel') state = 'cancelled';
  else if (action === 'adopt') state = 'in_progress';
  else if (action === 'dependencies') state = previous.state;

  const assignee = isUpdate ? alias : to;
  const closed = closedStates.includes(state);
  const review = reviewing.includes(state);
  const deps = work.dependsOn ?? previous?.dependsOn ?? [];
  if (work.dependsOn) dependencies(db, workspace, workId, deps);
  if (deps.length && (review || ['approved','verified'].includes(state)) && waiting(db, workspace, workId).length) {
    throw new YapError('CONFLICT', 'Resolve outstanding dependencies before review.');
  }
  const details = {};
  if (deps.length) details.dependsOn = deps;
  if (work.humanReview || previous?.humanReview) details.humanReview = true;
  if (action === 'adopt' || previous?.adopted) details.adopted = true;
  const reset = ['reassign', 'request_changes', 'human_changes'].includes(action);
  const prior = reset ? undefined : previous;
  const expected = work.expectedAt === undefined ? prior?.expectedAt : work.expectedAt;
  const check = work.checkInBy === undefined ? prior?.checkInBy : work.checkInBy;
  if (!review && !closed) {
    if (expected) details.expectedAt = expected;
    if (check) details.checkInBy = check;
    if (work.delayReason) details.delayReason = work.delayReason;
    else if (prior?.delayReason && expected === prior.expectedAt) {
      details.delayReason = prior.delayReason;
    }
  }
  if (state === 'awaiting_human_review' || state === 'approved') details.technicallyVerified = true;
  if (closed || review || reset) {
    db.prepare('DELETE FROM work_alerts WHERE workId = ?').run(workId);
  } else {
    if (details.expectedAt !== previous?.expectedAt) clear(db, workId, 'due');
    if (details.checkInBy !== previous?.checkInBy) clear(db, workId, 'check');
    // Routine progress does not settle an outstanding operator decision.
    if (isUpdate && state === 'in_progress' && previous.state !== 'in_progress') {
      clear(db, workId, 'resume');
      clear(db, workId, 'unlocked');
    }
  }
  const sameWait = ['blocked','awaiting_reply'].includes(state) &&
    state === previous?.state && previous.waitingOn === work.waitingOn;
  let responsibility = sameWait ? previous.responsibility : messageId;
  if (action === 'adopt') responsibility = null;
  if (action === 'dependencies') {
    responsibility = previous.responsibility;
    const before = previous.dependsOn ?? [];
    if (before.length !== deps.length || deps.some(id => !before.includes(id)) || previous.next !== work.next) {
      for (const reason of ['resume', 'unlocked', 'plan']) clear(db, workId, reason);
      alert(db, workspace, workId, 'plan', lead, assignee, 'dependencies changed', now);
    }
  }
  db.prepare(`INSERT INTO work_events(messageId, workId, version, assignee, state, next, waitingOn, evidence, request, notice)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(messageId, workId, (previous?.version ?? 0) + 1, assignee, state,
      work.next ?? '', action === 'dependencies' ? previous.waitingOn : work.waitingOn ?? '',
      closed || action === 'verify' || action === 'dependencies' ? previous.evidence : work.evidence ?? '',
      JSON.stringify(work), notice);
  const changed = details.expectedAt !== previous?.expectedAt;
  if (closed || review || reset || changed) {
    const delayed = estimate(db, workspace, workId, assignee, lead, now, details.expectedAt,
      prior?.expectedAt, closed || review || reset);
    if (delayed && prior?.delayReason && !work.delayReason) details.delayReason = prior.delayReason;
  }
  db.prepare('INSERT INTO work_meta VALUES(?,?,?)').run(messageId, JSON.stringify(details), responsibility);
  if (['verified', 'approved'].includes(state)) unlocked(db, workspace, workId, lead, now);
  return eventSnapshot(db, workspace, messageId);
}

export function attention(db, workspace, now) {
  const rows = db.prepare(`SELECT workId AS id,title,assignee,state,version,
    json_extract(details,'$.expectedAt') AS expectedAt,
    json_extract(details,'$.checkInBy') AS checkInBy
    FROM work_board WHERE workspace = ? AND ${current} AND ${open}
      AND (state IN ('awaiting_human_review','ready_for_review','blocked','awaiting_reply')
        OR expectedAt <= ? OR checkInBy <= ?)
    ORDER BY state = 'awaiting_human_review' DESC, state = 'ready_for_review' DESC, updatedAt LIMIT 26`)
    .all(workspace, now, now);
  return { attention: rows.slice(0, 25).map(r => ({ ...r })), moreAttention: rows.length > 25 };
}

export function workReport(db, workspace, query, specialist = null) {
  const { before, activityBefore, id, openOnly } = query;
  // A replacement coordinator can see shared history, never old threads.
  // Specialists only see their own events on items still assigned to them.
  const filter = ['workspace = ?'];
  const params = [workspace];
  if (id) { filter.push('workId = ?'); params.push(id); }
  if (specialist) { filter.push('assignee = ?'); params.push(specialist); }
  const where = filter.join(' AND ');
  const active = openOnly ? ` AND ${open}` : '';
  const pageSize = 25;
  const work = db.prepare(`SELECT ${fields} FROM work_board
    WHERE ${where} AND ${current}${active} AND workId < ?
    ORDER BY workId DESC LIMIT ?`).all(...params, before ?? Infinity, pageSize + 1);
  const restricted = specialist || openOnly
    ? ` AND workId IN (SELECT workId FROM work_history WHERE ${where} AND ${current}${active})` : '';
  const activity = db.prepare(`SELECT messageId AS id, workId, title,
      CASE WHEN action IN ('approve','human_changes') THEN 'Operator' ELSE actor END AS actor,
      assignee, state, action, updatedAt AS createdAt
    FROM work_board WHERE ${where}${restricted} AND messageId < ?
    ORDER BY messageId DESC LIMIT ?`).all(...params, ...(restricted ? params : []), activityBefore ?? Infinity, pageSize + 1);
  return {
    work: work.slice(0, pageSize).map(row => {
      const item = snapshot(row);
      if (item.dependsOn) {
        const pending = waiting(db, workspace, item.id);
        item.waitingFor = specialist ? pending.map(({ id }) => ({ id })) : pending.map(r => ({ ...r }));
      }
      return item;
    }),
    activity: activity.slice(0, pageSize).map(row => ({ ...row })),
    nextBefore: work.length > pageSize ? work[pageSize - 1].id : null,
    nextActivityBefore: activity.length > pageSize ? activity[pageSize - 1].id : null,
  };
}
