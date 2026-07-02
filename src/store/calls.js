// Call metadata log (SQLite via better-sqlite3).

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '../../data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'calls.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS calls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    discord_user  TEXT NOT NULL,
    guild_id      TEXT,
    dialed_number TEXT NOT NULL,
    started_at    TEXT NOT NULL,
    ended_at      TEXT,
    duration_s    INTEGER,
    recording_path TEXT,
    status        TEXT NOT NULL DEFAULT 'active'
  );
`);

const insertStmt = db.prepare(
  `INSERT INTO calls (discord_user, guild_id, dialed_number, started_at, recording_path, status)
   VALUES (@discord_user, @guild_id, @dialed_number, @started_at, @recording_path, 'active')`,
);
const endStmt = db.prepare(
  `UPDATE calls SET ended_at = @ended_at, duration_s = @duration_s, status = @status WHERE id = @id`,
);

/**
 * @returns {number} row id
 */
export function logCallStart({ discordUser, guildId, dialedNumber, recordingPath }) {
  const startedAt = new Date().toISOString();
  const info = insertStmt.run({
    discord_user: discordUser,
    guild_id: guildId ?? null,
    dialed_number: dialedNumber,
    started_at: startedAt,
    recording_path: recordingPath ?? null,
  });
  return { id: Number(info.lastInsertRowid), startedAt };
}

export function logCallEnd({ id, startedAt, status = 'completed' }) {
  if (!id) return;
  const endedAt = new Date();
  const durationS = startedAt ? Math.round((endedAt - new Date(startedAt)) / 1000) : null;
  endStmt.run({ id, ended_at: endedAt.toISOString(), duration_s: durationS, status });
}

const lastNumberStmt = db.prepare(
  `SELECT dialed_number FROM calls WHERE guild_id = ? ORDER BY id DESC LIMIT 1`,
);
/** Most recently dialed number in this guild (for redial), or null. */
export function lastDialedNumber(guildId) {
  return lastNumberStmt.get(guildId)?.dialed_number ?? null;
}

const recentStmt = db.prepare(
  `SELECT dialed_number, started_at, duration_s, status FROM calls
   WHERE guild_id = ? ORDER BY id DESC LIMIT ?`,
);
/** Recent calls in this guild, newest first. */
export function recentCalls(guildId, limit = 5) {
  return recentStmt.all(guildId, Math.min(20, Math.max(1, limit | 0)));
}

export default db;
