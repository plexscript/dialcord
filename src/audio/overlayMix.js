// Lets the voice agent's speech be mixed ON TOP of a live phone call's audio
// (ringtone, tones, live phone audio) into the one Discord AudioPlayer a
// connection allows.
//
// How it works: the call's AudioPlayer keeps driving playback (so all the
// existing ring/connected/live sequencing and latency handling are unchanged).
// Each call-audio source is piped through a MixTransform that sums in — and
// consumes from — a shared `overlay` buffer, in lockstep with playback (the
// player pulls at real time, so the overlay drains at real time). The agent
// appends its 48 kHz stereo PCM to `overlay.buf`; when empty, the call audio
// passes through untouched.

import { Transform } from 'node:stream';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

const clamp = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : v);
// Keep transform buffering small so it doesn't add to the call's playback latency.
const HWM = (48000 / 50) * 2 * 2 * 2; // ~40ms @ 48k stereo

/** Shared overlay state. The agent appends to `buf`; MixTransform consumes it. */
export function createOverlay() {
  return { buf: Buffer.alloc(0) };
}

/** Append agent PCM (48k stereo S16LE) to the overlay. */
export function appendOverlay(overlay, pcm) {
  if (!pcm?.length) return;
  overlay.buf = overlay.buf.length ? Buffer.concat([overlay.buf, pcm]) : pcm;
}

class MixTransform extends Transform {
  constructor(overlay) {
    super({ highWaterMark: HWM });
    this.overlay = overlay;
  }
  _transform(chunk, _enc, cb) {
    const ov = this.overlay.buf;
    if (!ov.length) return cb(null, chunk);
    const n = Math.min(chunk.length, ov.length) & ~1; // 16-bit aligned
    const out = Buffer.from(chunk); // don't mutate the source buffer
    for (let off = 0; off < n; off += 2) {
      out.writeInt16LE(clamp(out.readInt16LE(off) + ov.readInt16LE(off)), off);
    }
    this.overlay.buf = ov.subarray(n); // consume what we summed
    cb(null, out);
  }
}

/** Pipe a 48k-stereo-PCM Readable through the agent overlay mixer. */
export function mixOverlay(pcmReadable, overlay) {
  const t = new MixTransform(overlay);
  pcmReadable.on('error', () => { try { t.end(); } catch { /* noop */ } });
  return pcmReadable.pipe(t);
}

class GainTransform extends Transform {
  constructor(factor) {
    super({ highWaterMark: HWM });
    this.f = factor;
  }
  _transform(chunk, _enc, cb) {
    const n = chunk.length & ~1;
    for (let off = 0; off < n; off += 2) {
      chunk.writeInt16LE(clamp(Math.round(chunk.readInt16LE(off) * this.f)), off);
    }
    cb(null, chunk);
  }
}

/** Scale a PCM Readable's amplitude (e.g. ringtone at half volume). */
export function gain(pcmReadable, factor) {
  const t = new GainTransform(factor);
  pcmReadable.on('error', () => { try { t.end(); } catch { /* noop */ } });
  return pcmReadable.pipe(t);
}

/** Decode an audio file to a 48k stereo S16LE PCM Readable via ffmpeg. */
export function decodeFileToPcm(file) {
  const ff = spawn(ffmpegPath, [
    '-loglevel', 'error', '-i', file,
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ]);
  ff.stderr.resume();
  ff.on('error', () => {});
  ff.stdout.on('error', () => {});
  return { stream: ff.stdout, kill: () => { try { ff.kill('SIGKILL'); } catch { /* noop */ } } };
}
