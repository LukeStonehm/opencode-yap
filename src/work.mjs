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
`;

const fields = `workId AS id, version, title, assignee, state, link, next, waitingOn, evidence, updatedAt`;
const open = `state NOT IN ('verified', 'cancelled')`;
const current = 'messageId = latest';

// Only the latest request for the responsible party is actionable. Internal
// notice kinds cannot be sent by members. A handoff covers work open at
// the switch. A stop notice is obsolete once the recipient gets the work back.
export const workWake = `
  (kind = 'info' AND EXISTS (
    SELECT 1 FROM work_history h WHERE h.workspace = messages.workspace
      AND h.messageId = messages.id AND h.latest = messages.id AND (
        (h.actor <> h.assignee AND h.state IN ('assigned', 'in_progress', 'cancelled'))
        OR (h.state IN ('blocked', 'awaiting_reply', 'ready_for_review')
          AND messages.recipient = (SELECT alias FROM coordinators WHERE workspace = messages.workspace))
      )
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
  return { workspace, coordinator: alias };
}

export function eventSnapshot(db, workspace, messageId) {
  return { ...db.prepare(`SELECT ${fields} FROM work_history WHERE workspace = ? AND messageId = ?`)
    .get(workspace, messageId) };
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
  if (action === 'assign') {
    db.prepare('INSERT INTO work_items(id, workspace, title, link, latest) VALUES (?, ?, ?, ?, ?)')
      .run(messageId, workspace, work.title, work.link ?? '', messageId);
  } else {
    previous = db.prepare(`SELECT ${fields} FROM work_history WHERE workspace = ? AND workId = ? AND ${current}`)
      .get(workspace, work.id);
    if (!previous || (isUpdate && alias !== previous.assignee)) {
      throw new YapError('NOT_FOUND', 'Assignment not found.');
    }
    if (work.version !== previous.version || ['verified', 'cancelled'].includes(previous.state)) {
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
    if (isUpdate && previous.state === 'ready_for_review') {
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
  } else if (action === 'request_changes') state = 'in_progress';
  else if (action === 'verify') state = 'verified';
  else if (action === 'cancel') state = 'cancelled';

  const closed = state === 'verified' || state === 'cancelled';
  db.prepare(`INSERT INTO work_events(messageId, workId, version, assignee, state, next, waitingOn, evidence, request, notice)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(messageId, workId, (previous?.version ?? 0) + 1, isUpdate ? alias : to, state,
      work.next ?? '', work.waitingOn ?? '', closed ? previous.evidence : work.evidence ?? '', JSON.stringify(work), notice);
  return eventSnapshot(db, workspace, messageId);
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
  const work = db.prepare(`SELECT ${fields} FROM work_history
    WHERE ${where} AND ${current}${active} AND workId < ?
    ORDER BY workId DESC LIMIT ?`).all(...params, before ?? Infinity, pageSize + 1);
  const restricted = specialist || openOnly
    ? ` AND workId IN (SELECT workId FROM work_history WHERE ${where} AND ${current}${active})` : '';
  const activity = db.prepare(`SELECT messageId AS id, workId, title, actor, assignee, state, updatedAt AS createdAt
    FROM work_history WHERE ${where}${restricted} AND messageId < ?
    ORDER BY messageId DESC LIMIT ?`).all(...params, ...(restricted ? params : []), activityBefore ?? Infinity, pageSize + 1);
  return {
    work: work.slice(0, pageSize).map(row => ({ ...row })),
    activity: activity.slice(0, pageSize).map(row => ({ ...row })),
    nextBefore: work.length > pageSize ? work[pageSize - 1].id : null,
    nextActivityBefore: activity.length > pageSize ? activity[pageSize - 1].id : null,
  };
}
