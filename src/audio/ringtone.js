// Picks a random ringtone file to play while a call is dialing.
// Drop audio files (mp3/wav/ogg/m4a/flac) into src/ringtone/.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RINGTONE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../ringtone');
const EXT = /\.(mp3|wav|ogg|opus|m4a|flac|aac|webm)$/i;

/** @returns {string|null} a random ringtone file path, or null if none exist */
export function pickRingtone() {
  try {
    const files = fs.readdirSync(RINGTONE_DIR).filter((f) => EXT.test(f));
    if (!files.length) return null;
    return path.join(RINGTONE_DIR, files[Math.floor(Math.random() * files.length)]);
  } catch {
    return null; // dir missing or unreadable -> caller falls back to a generated tone
  }
}
