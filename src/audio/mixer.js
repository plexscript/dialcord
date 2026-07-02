// Multi-speaker mixer for the Discord -> Phone direction.
//
// Each speaking user feeds 48 kHz stereo S16LE PCM (decoded from Opus) via
// write(). On every 20 ms tick, read20ms() pulls one 20 ms chunk from each
// active user, sums them (clipping to int16), then downmixes + downsamples to a
// single 320-byte 8 kHz mono frame ready for AudioSocket.
//
// Per-user queues act as small jitter buffers. They are capped (MAX_BUFFER_MS)
// so a user whose audio runs ahead can't add unbounded latency.

import { createDownsampler } from './resample.js';

const CHUNK_BYTES = (48000 / 50) * 2 * 2; // 20ms @ 48k stereo s16le = 960 frames * 4 = 3840
const SILENCE_48K = Buffer.alloc(CHUNK_BYTES); // one 20ms 48k stereo frame of silence
const MAX_BUFFER_MS = 200;
const MAX_BUFFER_BYTES = (MAX_BUFFER_MS / 20) * CHUNK_BYTES;

export class Mixer {
  constructor() {
    /** @type {Map<string, Buffer>} per-user 48k stereo PCM backlog */
    this._queues = new Map();
    // Stateful anti-alias downsampler (48k stereo -> 8k mono).
    this._down = createDownsampler();
  }

  hasUser(userId) {
    return this._queues.has(userId);
  }

  addUser(userId) {
    if (!this._queues.has(userId)) this._queues.set(userId, Buffer.alloc(0));
  }

  removeUser(userId) {
    this._queues.delete(userId);
  }

  /**
   * Append decoded 48k stereo PCM for a user.
   * @param {string} userId
   * @param {Buffer} pcm48Stereo
   */
  write(userId, pcm48Stereo) {
    const prev = this._queues.get(userId) ?? Buffer.alloc(0);
    let next = prev.length ? Buffer.concat([prev, pcm48Stereo]) : pcm48Stereo;
    if (next.length > MAX_BUFFER_BYTES) {
      // Drop the oldest audio to bound latency.
      next = next.subarray(next.length - MAX_BUFFER_BYTES);
    }
    this._queues.set(userId, next);
  }

  /**
   * Produce one mixed 20 ms frame as 8 kHz mono S16LE (320 bytes).
   * Returns silence when nobody is speaking.
   * @returns {Buffer}
   */
  read20ms() {
    /** @type {Buffer[]} 48k stereo chunks contributing this tick */
    const contributions = [];
    for (const [userId, queue] of this._queues) {
      if (queue.length === 0) continue;
      const take = Math.min(CHUNK_BYTES, queue.length);
      let chunk = queue.subarray(0, take);
      this._queues.set(userId, queue.subarray(take));
      if (take < CHUNK_BYTES) {
        chunk = Buffer.concat([chunk, Buffer.alloc(CHUNK_BYTES - take)]); // zero-pad
      }
      contributions.push(chunk);
    }

    // Feed silence through the filter too, so its state stays continuous.
    let mixed48;
    if (contributions.length === 0) {
      mixed48 = SILENCE_48K;
    } else if (contributions.length === 1) {
      mixed48 = contributions[0];
    } else {
      mixed48 = Buffer.allocUnsafe(CHUNK_BYTES);
      for (let off = 0; off < CHUNK_BYTES; off += 2) {
        let acc = 0;
        for (const c of contributions) acc += c.readInt16LE(off);
        if (acc > 32767) acc = 32767;
        else if (acc < -32768) acc = -32768;
        mixed48.writeInt16LE(acc, off);
      }
    }

    return this._down(mixed48);
  }
}
