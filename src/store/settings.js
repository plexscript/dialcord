// Per-user settings (keyed by Discord user_id), in the shared SQLite DB.

import db from './calls.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS user_settings (
    user_id      TEXT PRIMARY KEY,
    voice_preset TEXT NOT NULL DEFAULT 'none',
    updated_at   TEXT NOT NULL
  );
`);

const getStmt = db.prepare(`SELECT voice_preset FROM user_settings WHERE user_id = ?`);
const upsertStmt = db.prepare(`
  INSERT INTO user_settings (user_id, voice_preset, updated_at)
  VALUES (@user_id, @voice_preset, @updated_at)
  ON CONFLICT(user_id) DO UPDATE SET voice_preset = @voice_preset, updated_at = @updated_at
`);

export function getVoicePreset(userId) {
  return getStmt.get(userId)?.voice_preset || 'none';
}

export function setVoicePreset(userId, preset) {
  upsertStmt.run({ user_id: userId, voice_preset: preset, updated_at: new Date().toISOString() });
}
