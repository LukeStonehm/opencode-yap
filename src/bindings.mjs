import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { grantSchema, sessionSchema, YapError } from './protocol.mjs';
import { brokerOrigin, request } from './gateway.mjs';
import { readRegular } from './files.mjs';

export function homePath() {
  return resolve(process.env.YAP_HOME || join(homedir(), '.local', 'share', 'opencode-yap'));
}

// Keep local secrets separate from repository files, including after a change of cwd.
export function privateFile(home, filename) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, filename);
  // DatabaseSync otherwise creates the file with the caller's default umask.
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new YapError('INVALID', `Expected a private regular file for ${filename} (mode 0600).`);
  }
  return path;
}

export function readGrant(path) {
  try {
    return grantSchema.parse(JSON.parse(readRegular(path, 4096).toString('utf8')));
  } catch {
    throw new YapError('INVALID', 'Expected a valid private grant file (mode 0600).');
  }
}

export function validateSession(id) {
  if (!sessionSchema.safeParse(id).success) throw new YapError('INVALID', 'Expected an OpenCode session ID (ses_…).');
  return id;
}

// One stdio process may serve many sessions. Look up each caller afresh, including
// after a local unbind. The model never selects a route or sees its credentials.
export class Bindings {
  #db;

  constructor(home) {
    this.#db = new DatabaseSync(privateFile(home, 'bindings.sqlite'), { timeout: 5000 });
    this.#db.exec(`CREATE TABLE IF NOT EXISTS bindings (
      sessionID TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      alias TEXT NOT NULL,
      server TEXT NOT NULL,
      url TEXT NOT NULL,
      token TEXT NOT NULL,
      watchVersion TEXT NOT NULL,
      UNIQUE(workspace, alias)
    ) STRICT`);
  }

  get(sessionID) {
    const row = this.#db.prepare('SELECT * FROM bindings WHERE sessionID = ?').get(validateSession(sessionID));
    if (!row) throw new YapError('UNBOUND', 'This OpenCode session has no Yap binding. Ask the operator to run yap bind.');
    return row;
  }

  list() {
    return this.#db.prepare('SELECT sessionID, workspace, alias, server FROM bindings ORDER BY workspace, alias').all();
  }

  async bind(sessionID, grant, url, replace = false) {
    validateSession(sessionID);
    const origin = brokerOrigin(url);
    const { workspace, alias, server, token } = grant;
    const roster = await request({ url: origin, token }, 'who', {});
    if (roster.workspace !== workspace || roster.self !== alias ||
        !roster.agents?.some((a) => a.alias === alias && a.server === server)) {
      throw new YapError('INVALID', 'The grant and the broker disagree about this identity.');
    }
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const match = db.prepare('SELECT * FROM bindings WHERE sessionID=? OR (workspace=? AND alias=?)')
        .all(sessionID, workspace, alias);
      const unchanged = match.length === 1 && match[0].sessionID === sessionID &&
        match[0].url === origin && match[0].token === token;
      if (match.length && !unchanged && !replace) {
        throw new YapError('CONFLICT', 'This session or alias is already bound. Unbind it or explicitly use --replace.');
      }
      if (!unchanged) {
        db.prepare(`INSERT OR REPLACE INTO bindings(sessionID,workspace,alias,server,url,token,watchVersion)
                    VALUES (?,?,?,?,?,?,?)`).run(sessionID, workspace, alias, server, origin, token, randomUUID());
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { sessionID, workspace, alias, server };
  }

  unbind(sessionID) {
    const result = this.#db.prepare('DELETE FROM bindings WHERE sessionID=?').run(validateSession(sessionID));
    return { unbound: result.changes === 1 };
  }

  async call({ sessionID, tool, args }, observe) {
    const binding = this.get(sessionID);
    if (tool === 'status' && args.state === 'stopped') {
      // Disarm existing watches even if the broker is offline or the operator
      // sets available again before the next tick. This ID conveys no access.
      this.#db.prepare('UPDATE bindings SET watchVersion = ? WHERE sessionID = ? AND token = ?')
        .run(randomUUID(), sessionID, binding.token);
    }
    const checking = tool === 'inbox' && (args.wakeSince !== undefined || args.delivery !== undefined);
    if (tool === 'inbox' && args.delivery && binding.watchVersion !== args.delivery.watchVersion) {
      throw new YapError('UNBOUND', 'This watch belongs to an earlier binding.');
    }
    const result = await request(binding, tool, args);
    // Presence is best-effort. A local unbind or socket failure after a
    // committed send must never discard its delivery receipt.
    if (observe) {
      try {
        const current = this.get(sessionID);
        if (current.token === binding.token && current.url === binding.url) {
          observe(current, checking &&
            current.watchVersion === binding.watchVersion && result.state !== 'stopped');
        }
      } catch { /* Recheck on the next authenticated call. */ }
    }
    if (checking) {
      result.watchVersion = this.get(sessionID).watchVersion;
    }
    return result;
  }

  close() { this.#db.close(); }
}
