// Saved contacts (per Discord guild), stored in the shared SQLite DB.

import db from './calls.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS contacts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT NOT NULL,
    name       TEXT NOT NULL,
    number     TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_contacts_guild ON contacts(guild_id);
`);

const insertStmt = db.prepare(
  `INSERT INTO contacts (guild_id, name, number, created_by, created_at)
   VALUES (@guild_id, @name, @number, @created_by, @created_at)`,
);
const listStmt = db.prepare(
  `SELECT id, name, number FROM contacts WHERE guild_id = ? ORDER BY name COLLATE NOCASE`,
);
const getStmt = db.prepare(`SELECT id, name, number FROM contacts WHERE id = ? AND guild_id = ?`);
const updateStmt = db.prepare(`UPDATE contacts SET name = @name, number = @number WHERE id = @id AND guild_id = @guild_id`);
const deleteStmt = db.prepare(`DELETE FROM contacts WHERE id = ? AND guild_id = ?`);

export function addContact({ guildId, name, number, createdBy }) {
  insertStmt.run({
    guild_id: guildId,
    name,
    number,
    created_by: createdBy ?? null,
    created_at: new Date().toISOString(),
  });
}

export function listContacts(guildId) {
  return listStmt.all(guildId);
}

export function getContact(id, guildId) {
  return getStmt.get(id, guildId);
}

export function updateContact({ id, guildId, name, number }) {
  updateStmt.run({ id, guild_id: guildId, name, number });
}

export function deleteContact(id, guildId) {
  deleteStmt.run(id, guildId);
}
