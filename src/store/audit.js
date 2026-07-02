// Audit log: who did what, when. Persisted to SQLite and echoed to the console.

import db from './calls.js';
import { child } from '../util/log.js';

const log = child({ mod: 'audit' });

db.exec(`
  CREATE TABLE IF NOT EXISTS audit_log (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    ts       TEXT NOT NULL,
    guild_id TEXT,
    user_id  TEXT,
    username TEXT,
    action   TEXT NOT NULL,
    detail   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
`);

const insertStmt = db.prepare(
  `INSERT INTO audit_log (ts, guild_id, user_id, username, action, detail)
   VALUES (@ts, @guild_id, @user_id, @username, @action, @detail)`,
);

/**
 * Record a user action.
 * @param {{guildId?:string, userId?:string, username?:string, action:string, detail?:string}} entry
 */
export function recordAudit({ guildId, userId, username, action, detail }) {
  const ts = new Date().toISOString();
  try {
    insertStmt.run({
      ts,
      guild_id: guildId ?? null,
      user_id: userId ?? null,
      username: username ?? null,
      action,
      detail: detail || null,
    });
  } catch (err) {
    log.warn({ err: err.message }, 'audit insert failed');
  }
  log.info({ user: username || userId, action, detail: detail || undefined }, 'audit');
}
