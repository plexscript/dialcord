// Per-command permission grants (per guild), stored in the shared SQLite DB.
// A grant is (guild, command, type=user|role, principal_id).

import db from './calls.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS permissions (
    guild_id     TEXT NOT NULL,
    command      TEXT NOT NULL,
    type         TEXT NOT NULL,   -- 'user' | 'role'
    principal_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, command, type, principal_id)
  );
`);

const listStmt = db.prepare(`SELECT type, principal_id FROM permissions WHERE guild_id = ? AND command = ?`);
const delTypeStmt = db.prepare(`DELETE FROM permissions WHERE guild_id = ? AND command = ? AND type = ?`);
const insStmt = db.prepare(`INSERT OR IGNORE INTO permissions (guild_id, command, type, principal_id) VALUES (?, ?, ?, ?)`);

/** @returns {{users: string[], roles: string[]}} */
export function getGrants(guildId, command) {
  const rows = listStmt.all(guildId, command);
  return {
    users: rows.filter((r) => r.type === 'user').map((r) => r.principal_id),
    roles: rows.filter((r) => r.type === 'role').map((r) => r.principal_id),
  };
}

const addStmt = db.prepare(`INSERT OR IGNORE INTO permissions (guild_id, command, type, principal_id) VALUES (?, ?, ?, ?)`);
const removeStmt = db.prepare(`DELETE FROM permissions WHERE guild_id = ? AND command = ? AND type = ? AND principal_id = ?`);

/** Add a single grant. */
export function addGrant(guildId, command, type, id) {
  addStmt.run(guildId, command, type, id);
}

/** Remove a single grant. */
export function removeGrant(guildId, command, type, id) {
  removeStmt.run(guildId, command, type, id);
}

/** Replace all grants of one type (user|role) for a command. */
export function setGrants(guildId, command, type, ids) {
  const tx = db.transaction(() => {
    delTypeStmt.run(guildId, command, type);
    for (const id of ids) insStmt.run(guildId, command, type, id);
  });
  tx();
}

const countStmt = db.prepare(`SELECT COUNT(*) AS n FROM permissions`);

/** True if any permission grant exists (used to seed legacy env once). */
export function hasAnyGrants() {
  return countStmt.get().n > 0;
}

/** True if the user or any of their roles is granted the command. */
export function hasGrant(guildId, command, userId, roleIds = []) {
  for (const r of listStmt.all(guildId, command)) {
    if (r.type === 'user' && r.principal_id === userId) return true;
    if (r.type === 'role' && roleIds.includes(r.principal_id)) return true;
  }
  return false;
}
