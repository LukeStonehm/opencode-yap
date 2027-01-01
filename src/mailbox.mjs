import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { decision, overviewSchema, parseAddress, parseInput, viewerAddress, watchGraceMs, watchReport, YapError } from './protocol.mjs';
import { countDelivery, deliver, deliverySchema, diagnostics } from './delivery.mjs';
import { attention, checkDeadlines, decide, coordinator, eventSnapshot, recordWork, setCoordinator, workReport, workSchema, workWake } from './work.mjs';

const digest = token => createHash('sha256').update(token).digest();
const profile = 'alias, server, state, detail, seenAt';

const schema = `
  CREATE TABLE IF NOT EXISTS members (
    workspace TEXT NOT NULL,
    alias TEXT NOT NULL,
    server TEXT NOT NULL,
    tokenHash BLOB UNIQUE, -- NULL disables a member without deleting their history
    state TEXT NOT NULL DEFAULT 'available',
    detail TEXT NOT NULL DEFAULT '',
    seenAt INTEGER,
    ack INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace, alias)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
    workspace TEXT NOT NULL,
    sender TEXT NOT NULL,
    fromServer TEXT NOT NULL,
    recipient TEXT NOT NULL CHECK (recipient <> sender),
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    topic TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    retryKey TEXT,
    replyTo INTEGER REFERENCES messages(id),
    rootId INTEGER REFERENCES messages(id),
    threadId INTEGER AS (coalesce(rootId, id)),
    FOREIGN KEY (workspace, sender) REFERENCES members(workspace, alias),
    FOREIGN KEY (workspace, recipient) REFERENCES members(workspace, alias),
    UNIQUE (workspace, sender, retryKey)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS inbox ON messages(workspace, recipient, id);
  CREATE INDEX IF NOT EXISTS threads ON messages(workspace, threadId, id);
  CREATE UNIQUE INDEX IF NOT EXISTS answers ON messages(workspace, replyTo) WHERE kind = 'answer';
  CREATE INDEX IF NOT EXISTS blockers ON messages(workspace, sender, createdAt) WHERE kind = 'blocker';
  -- Each message has exactly one recipient. Only keep records above their cursor.
  CREATE TABLE IF NOT EXISTS receipts (
    messageId INTEGER PRIMARY KEY REFERENCES messages(id),
    handled INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS watch_health (
    workspace TEXT NOT NULL,
    alias TEXT NOT NULL,
    checkedAt INTEGER,
    observedAt INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    duplicate INTEGER NOT NULL,
    PRIMARY KEY (workspace, alias),
    FOREIGN KEY (workspace, alias) REFERENCES members(workspace, alias)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS viewers (
    workspace TEXT NOT NULL,
    device TEXT NOT NULL,
    tokenHash BLOB NOT NULL UNIQUE,
    PRIMARY KEY (workspace, device)
  ) STRICT;
  ${workSchema}
  ${deliverySchema}
`;

function checkViewer(fields) {
  if (!viewerAddress.safeParse(fields).success) throw new YapError('INVALID', 'Invalid viewer workspace or device.');
}

// Pending and watch checks share the same rule. Only watches have a time
// window. Neither changes the recipient's cumulative acknowledgement.
const unanswered = `kind = 'question' AND NOT EXISTS (
  SELECT 1 FROM messages reply WHERE reply.workspace = messages.workspace
    AND reply.replyTo = messages.id AND reply.kind = 'answer'
)`;
const outstanding = `NOT EXISTS (SELECT 1 FROM receipts WHERE messageId = messages.id AND handled = 1)`;
const actionable = `${outstanding} AND (kind IN ('answer', 'blocker') OR (${unanswered}) OR ${workWake})`;

// Keep status details, subjects, bodies and thread identifiers private.
const metrics = `
  (SELECT count(*) FROM messages WHERE workspace = p.workspace AND recipient = p.alias
    AND id > p.ack AND ${actionable}) AS pending,
  (SELECT count(*) FROM messages WHERE workspace = p.workspace AND recipient = p.alias
    AND ${unanswered}) AS unanswered,
  (SELECT max(createdAt) FROM (
    SELECT createdAt FROM messages WHERE workspace = p.workspace AND sender = p.alias AND kind = 'blocker'
    UNION ALL SELECT updatedAt FROM work_history
      WHERE workspace = p.workspace AND actor = p.alias AND actor = assignee AND state = 'blocked'
  )) AS lastBlockerAt`;

export class Mailbox {
  #db;
  #now;

  constructor(filename, { now = Date.now } = {}) {
    this.#now = now;
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    try {
      this.#db.exec('PRAGMA foreign_keys = ON;');
      this.#transaction(() => this.#db.exec(schema));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  // data_version covers the operator CLI's independent connection; total_changes
  // covers this broker. No database writes or mail scans on quiet heartbeats.
  liveRevision() {
    return this.#db.prepare(`SELECT data_version || ':' || total_changes() AS value FROM pragma_data_version`).get().value;
  }

  liveKeys(workspace) {
    return this.#db.prepare('SELECT alias, hex(tokenHash) AS key FROM members WHERE workspace = ? AND tokenHash IS NOT NULL')
      .all(workspace);
  }

  // Upgrade authentication and subsequent checks never advance seenAt or ack.
  // Only watch-eligible changes to this member's own inbox can signal it.
  liveState(viewer, hash) {
    if (viewer) {
      const row = this.#db.prepare('SELECT workspace FROM viewers WHERE tokenHash = ?').get(hash);
      return row && this.#report(row.workspace, {});
    }
    return this.#db.prepare(`
      SELECT workspace, alias, state,
        (SELECT id FROM messages WHERE workspace = p.workspace AND recipient = p.alias
          AND id > p.ack AND ${actionable} ORDER BY id DESC LIMIT 1) AS latest
      FROM members p WHERE tokenHash = ?
    `).get(hash);
  }

  // Lock before authentication and any read/check/write sequence, even across processes.
  #transaction(work, readOnly = false) {
    this.#db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  issue({ workspace, alias, server, rotate = false }, persist) {
    parseAddress({ workspace, alias, server }, true);
    if (typeof rotate !== 'boolean') throw new YapError('INVALID', 'Invalid rotation flag.');
    const token = randomBytes(32).toString('base64url');
    return this.#transaction(() => {
      const { changes } = this.#db.prepare(`
        INSERT INTO members (workspace, alias, server, tokenHash) VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace, alias) DO UPDATE
        SET server = excluded.server, tokenHash = excluded.tokenHash, seenAt = NULL
        WHERE ?
      `).run(workspace, alias, server, digest(token), Number(rotate));
      if (!changes) throw new YapError('CONFLICT', 'Alias already exists. Rotate its grant explicitly.');
      if (rotate) {
        this.#clearWatch(workspace, alias);
        // A new grant inherits handled mail, but must fetch outstanding content itself.
        this.#db.prepare(`DELETE FROM receipts WHERE handled = 0 AND messageId IN (
          SELECT id FROM messages WHERE workspace = ? AND recipient = ?
        )`).run(workspace, alias);
      }
      const grant = { workspace, alias, server, token };
      // The CLI synchronously saves the only copy before invalidating the old grant.
      persist?.(grant);
      return grant;
    });
  }

  revoke({ workspace, alias }) {
    parseAddress({ workspace, alias });
    const { changes } = this.#db.prepare(`
      UPDATE members SET tokenHash = NULL
      WHERE workspace = ? AND alias = ? AND tokenHash IS NOT NULL
    `).run(workspace, alias);
    return { revoked: changes > 0 };
  }

  setCoordinator({ workspace, alias, replace }) {
    parseAddress({ workspace, alias });
    return this.#transaction(() => setCoordinator(this.#db, { workspace, alias, replace }, this.#now()));
  }

  review(args) {
    const parsed = decision.safeParse(args);
    if (!parsed.success) throw new YapError('INVALID', 'Invalid operator review.');
    return this.#transaction(() => decide(this.#db, parsed.data, this.#now()));
  }

  issueViewer({ workspace, device, rotate = false }, persist) {
    checkViewer({ workspace, device });
    if (typeof rotate !== 'boolean') throw new YapError('INVALID', 'Invalid rotation flag.');
    const token = randomBytes(32).toString('base64url');
    return this.#transaction(() => {
      const { changes } = this.#db.prepare(`
        INSERT INTO viewers(workspace, device, tokenHash) VALUES (?, ?, ?)
        ON CONFLICT(workspace, device) DO UPDATE SET tokenHash = excluded.tokenHash WHERE ?
      `).run(workspace, device, digest(token), Number(rotate));
      if (!changes) throw new YapError('CONFLICT', 'Device already exists. Rotate its viewer grant explicitly.');
      const grant = { workspace, device, token };
      persist?.(grant);
      return grant;
    });
  }

  revokeViewer({ workspace, device }) {
    checkViewer({ workspace, device });
    const { changes } = this.#db.prepare('DELETE FROM viewers WHERE workspace = ? AND device = ?')
      .run(workspace, device);
    return { revoked: changes > 0 };
  }

  #clearWatch(workspace, alias) {
    this.#db.prepare('UPDATE wake_state SET checkedAt = NULL WHERE workspace = ? AND alias = ?').run(workspace, alias);
    this.#db.prepare('DELETE FROM watch_health WHERE workspace = ? AND alias = ?').run(workspace, alias);
  }

  // Only an adapter with this member's grant can report its observations.
  // Never change last contact, acknowledge mail or accept client timestamps.
  recordWatch(token, args) {
    return this.#transaction(() => {
      const member = this.#db.prepare('SELECT workspace, alias, state FROM members WHERE tokenHash = ?')
        .get(digest(token));
      if (!member) throw new YapError('UNAUTHORIZED', 'Invalid grant.');
      const result = watchReport.safeParse(args);
      if (!result.success) throw new YapError('INVALID', 'Invalid watch report.');
      const { workspace, alias, state } = member;
      const { outcome, duplicate } = result.data;
      if (outcome === 'ended' || state === 'stopped') {
        this.#clearWatch(workspace, alias);
      } else {
        const now = this.#now();
        this.#db.prepare(`
          INSERT INTO watch_health(workspace, alias, checkedAt, observedAt, failed, duplicate)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace, alias) DO UPDATE SET
            checkedAt = coalesce(excluded.checkedAt, watch_health.checkedAt),
            observedAt = excluded.observedAt, failed = excluded.failed, duplicate = excluded.duplicate
        `).run(workspace, alias, outcome === 'checked' ? now : null, now, Number(outcome === 'failed'), Number(duplicate));
      }
      return {};
    });
  }

  #report(workspace, query, caller) {
    const lead = coordinator(this.#db, workspace);
    const specialist = caller && caller !== lead ? caller : null;
    const agents = this.#db.prepare(`
      SELECT p.alias, p.state, p.seenAt, coalesce(f.focus, '') AS focus, f.focusAt
             ${specialist ? '' : `, ${metrics}`}
      FROM members p LEFT JOIN focus f USING (workspace, alias)
      WHERE p.workspace = ? AND p.tokenHash IS NOT NULL ORDER BY p.alias
    `).all(workspace).map(row => ({ ...row }));
    if (!specialist) {
      const records = this.#db.prepare('SELECT * FROM watch_health WHERE workspace = ?').all(workspace);
      const health = new Map(records.map(row => [row.alias, row]));
      const now = this.#now();
      for (const agent of agents) {
        const row = health.get(agent.alias);
        agent.watch = !row ? 'unknown' : now >= row.observedAt + watchGraceMs ? 'delayed'
          : row.failed ? 'failed' : 'active';
        agent.watchCheckedAt = row?.checkedAt ?? null;
        agent.watchObservedAt = row?.observedAt ?? null;
        agent.watchDuplicate = Boolean(row?.duplicate) && agent.watch !== 'delayed';
      }
    }
    const result = { workspace, watchPolicy: 2, coordinator: lead, agents, ...workReport(this.#db, workspace, query, specialist) };
    if (!specialist) {
      const now = this.#now();
      if (!query.id) {
        Object.assign(result, attention(this.#db, workspace, now), { delivery: diagnostics(this.#db, workspace, now) });
      }
      const upgraded = new Set(this.#db.prepare('SELECT alias FROM wake_state WHERE workspace = ? AND checkedAt > ?')
        .all(workspace, now - watchGraceMs).map(row => row.alias));
      for (const agent of agents) if (upgraded.has(agent.alias)) agent.deliveryWatch = true;
    }
    return result;
  }

  // A viewer is never a member. Use a single read snapshot for authentication
  // and reporting so even repeated refreshes cannot affect member presence.
  overview(token, args = {}) {
    if (typeof token !== 'string' || !token) throw new YapError('UNAUTHORIZED', 'Invalid viewer grant.');
    return this.#transaction(() => {
      const viewer = this.#db.prepare('SELECT workspace FROM viewers WHERE tokenHash = ?').get(digest(token));
      if (!viewer) throw new YapError('UNAUTHORIZED', 'Invalid viewer grant.');
      const query = overviewSchema.safeParse(args);
      if (!query.success) throw new YapError('INVALID', 'Invalid overview arguments.');
      return this.#report(viewer.workspace, query.data);
    }, true);
  }

  call(token, tool, args = {}) {
    if (typeof token !== 'string' || !token) throw new YapError('UNAUTHORIZED', 'Invalid grant.');
    return this.#transaction(() => {
      const now = this.#now();
      const member = this.#db.prepare(`
        UPDATE members SET seenAt = ? WHERE tokenHash = ?
        RETURNING workspace, alias, server, state, ack
      `).get(now, digest(token));
      if (!member) throw new YapError('UNAUTHORIZED', 'Invalid grant.');
      const { workspace, alias } = member;
      const input = parseInput(tool, args);
      // SQLite would replace unpaired surrogates, changing the content on a retry.
      if (Object.values(input).some(value => typeof value === 'string' && !value.isWellFormed())) {
        throw new YapError('INVALID', 'Expected valid Unicode.');
      }
      switch (tool) {
        case 'who': {
          if (input.work) return { self: alias, ...this.#report(workspace, input.work, alias) };
          const agents = this.#db.prepare(`
            SELECT ${profile} FROM members
            WHERE workspace = ? AND tokenHash IS NOT NULL ORDER BY alias
          `).all(workspace).map(row => ({ ...row }));
          return { workspace, self: alias, agents };
        }
        case 'status':
          if (input.state === 'stopped') this.#clearWatch(workspace, alias);
          if (input.focus !== undefined) {
            this.#db.prepare(`INSERT OR REPLACE INTO focus(workspace, alias, focus, focusAt) VALUES (?, ?, ?, ?)`)
              .run(workspace, alias, input.focus, now);
          }
          return { ...this.#db.prepare(`
            UPDATE members SET state = ?, detail = ? WHERE workspace = ? AND alias = ?
            RETURNING ${profile}
          `).get(input.state, input.detail, workspace, alias) };
        case 'send':
          return this.#send(member, input, now);
        case 'inbox':
          if (input.delivery) {
            if (member.state === 'available') checkDeadlines(this.#db, member, now);
            return deliver(this.#db, member, input, actionable, now);
          }
          return this.#inbox(member, input);
        case 'thread':
          return this.#thread(member, input);
        default:
          throw new YapError('NOT_FOUND', 'Unknown tool.');
      }
    });
  }

  #send(member, { to, kind, text, topic, replyTo = null, key = null, work }, now) {
    const { workspace, alias, server } = member;
    if (to === alias) throw new YapError('INVALID', 'Cannot send to yourself.');
    if (work && (!key || kind !== 'info')) {
      throw new YapError('INVALID', 'Structured work requires a retry key and kind info.');
    }
    // A lost receipt remains recoverable even if the recipient has since left.
    if (key !== null) {
      const prior = this.#db.prepare(`
        SELECT id, threadId, recipient, kind, text, topic, replyTo, e.request
        FROM messages LEFT JOIN work_events e ON e.messageId = messages.id
        WHERE workspace = ? AND sender = ? AND retryKey = ?
      `).get(workspace, alias, key);
      if (prior) {
        if (prior.recipient !== to || prior.kind !== kind || prior.text !== text ||
            prior.topic !== topic || prior.replyTo !== replyTo || prior.request !== (work ? JSON.stringify(work) : null)) {
          throw new YapError('CONFLICT', 'Retry key already used for a different message.');
        }
        countDelivery(this.#db, workspace, now, { duplicates: 1 });
        const receipt = { id: prior.id, threadId: prior.threadId, duplicate: true };
        if (work) receipt.work = eventSnapshot(this.#db, workspace, prior.id);
        return receipt;
      }
    }

    // A coordinator may close existing work after revocation. recordWork
    // still checks the role, recipient, version and transition atomically.
    const closing = work?.action === 'cancel' || work?.action === 'verify';
    const target = this.#db.prepare(`
      SELECT tokenHash IS NOT NULL AS enabled FROM members WHERE workspace = ? AND alias = ?
    `).get(workspace, to);
    if (!target || (!target.enabled && !closing)) throw new YapError('NOT_FOUND', 'Recipient not found.');

    let parent;
    if (replyTo !== null) {
      parent = this.#db.prepare(`
        SELECT threadId, kind FROM messages
        WHERE workspace = ? AND id = ? AND sender = ? AND recipient = ?
      `).get(workspace, replyTo, to, alias);
      if (!parent) throw new YapError('NOT_FOUND', 'Incoming message not found.');
    }
    if (kind === 'answer') {
      if (parent?.kind !== 'question') throw new YapError('INVALID', 'Answer must reply to a question.');
      const answered = this.#db.prepare(`
        SELECT 1 FROM messages WHERE workspace = ? AND replyTo = ? AND kind = 'answer'
      `).get(workspace, replyTo);
      if (answered) throw new YapError('CONFLICT', 'Question already answered.');
    }

    const result = this.#db.prepare(`
      INSERT INTO messages (workspace, sender, fromServer, recipient, kind, text, topic,
                            createdAt, retryKey, replyTo, rootId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, threadId
    `).get(workspace, alias, server, to, kind, text, topic, now, key, replyTo, parent?.threadId ?? null);
    if (work) result.work = recordWork(this.#db, member, to, result.id, work, now);
    return { ...result, duplicate: false };
  }

  // A full page establishes eligibility only. Never infer processing from
  // delivery, work transitions, replies, watch cursors or a summary.
  #fetched({ alias, ack }, page) {
    const record = this.#db.prepare('INSERT OR IGNORE INTO receipts(messageId) VALUES (?)');
    for (const message of page.messages) {
      if (message.to === alias && message.id > ack) record.run(message.id);
    }
  }

  #acknowledge({ workspace, alias, ack }, ids) {
    const incoming = this.#db.prepare(`
      SELECT (${unanswered}) AS needsAnswer FROM messages
      WHERE workspace = ? AND recipient = ? AND id = ?
    `);
    const mark = this.#db.prepare('UPDATE receipts SET handled = 1 WHERE messageId = ?');
    for (const id of ids) {
      const row = incoming.get(workspace, alias, id);
      if (!row) throw new YapError('NOT_FOUND', 'Incoming message not found.');
      if (id <= ack) continue; // Retry of a compacted receipt.
      if (row.needsAnswer) throw new YapError('CONFLICT', 'Answer the question before acknowledging it.');
      if (!mark.run(id).changes) throw new YapError('CONFLICT', 'Fetch full mail before acknowledging it.');
    }

    // A later receipt can close a gap, including receipts from previous calls.
    // Global IDs between two incoming messages may belong to anyone.
    const next = this.#db.prepare(`
      SELECT id FROM messages WHERE workspace = ? AND recipient = ? AND id > ?
        AND ${outstanding} ORDER BY id LIMIT 1
    `).get(workspace, alias, ack);
    const through = this.#db.prepare(`
      SELECT max(id) AS id FROM messages WHERE workspace = ? AND recipient = ? AND id < ?
    `).get(workspace, alias, next?.id ?? Infinity).id ?? 0;
    if (through > ack) {
      this.#db.prepare('UPDATE members SET ack = ? WHERE workspace = ? AND alias = ?')
        .run(through, workspace, alias);
      this.#db.prepare(`DELETE FROM receipts WHERE messageId IN (
        SELECT id FROM messages WHERE workspace = ? AND recipient = ? AND id > ? AND id <= ?
      )`).run(workspace, alias, ack, through);
    }
    return { acknowledged: ids.length, ackThrough: through };
  }

  #inbox(member, { after, limit, summary, ackIds, wakeSince }) {
    if (ackIds) return this.#acknowledge(member, ackIds);
    const { workspace, alias, state, ack } = member;
    const filter = 'workspace = ? AND recipient = ?';
    const start = Math.max(after, ack);
    if (wakeSince !== undefined) {
      if (!summary) {
        throw new YapError('INVALID', 'Wake checks require summary and cannot acknowledge mail.');
      }
      const recent = `${filter} AND createdAt >= ? AND ${actionable}`;
      const page = this.#page(recent, [workspace, alias, wakeSince], start, limit, true);
      for (const message of page.messages) {
        if (message.kind === 'info') message.workWake = true;
      }
      if (!page.hasMore) {
        const last = this.#db.prepare(`SELECT max(id) AS id FROM messages WHERE ${filter}`).get(workspace, alias);
        page.through = Math.max(page.through, last.id ?? 0);
      }
      return { workspace, self: alias, state, ...page };
    }
    const page = this.#page(`${filter} AND ${outstanding}`, [workspace, alias], start, limit, summary);
    if (!summary) this.#fetched(member, page);
    return { workspace, self: alias, state, ...page };
  }

  #thread(member, { id, after, limit }) {
    const { workspace, alias } = member;
    const message = this.#db.prepare(`
      SELECT threadId FROM messages
      WHERE workspace = ? AND id = ? AND (sender = ? OR recipient = ?)
    `).get(workspace, id, alias, alias);
    if (!message) throw new YapError('NOT_FOUND', 'Message not found.');
    const { threadId } = message;
    const page = this.#page('workspace = ? AND threadId = ? AND (sender = ? OR recipient = ?)',
      [workspace, threadId, alias, alias], after, limit);
    this.#fetched(member, page);
    return { threadId, ...page };
  }

  #page(filter, params, after, limit, summary = false) {
    const rows = this.#db.prepare(`
      SELECT id, threadId, sender AS "from", fromServer, recipient AS "to", kind,
             createdAt, replyTo ${summary ? '' : `, text, topic,
               EXISTS (SELECT 1 FROM work_events WHERE messageId = messages.id) AS hasWork`}
      FROM messages WHERE ${filter} AND id > ? ORDER BY id LIMIT ?
    `).all(...params, after, limit + 1);
    const messages = rows.slice(0, limit).map(({ hasWork, ...row }) => {
      if (hasWork) row.work = eventSnapshot(this.#db, params[0], row.id);
      return row;
    });
    return { messages, through: messages.at(-1)?.id ?? after, hasMore: rows.length > limit };
  }
}
