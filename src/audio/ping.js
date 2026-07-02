// A short, soft "ping" played the moment the agent hears a wake command, as an
// audio acknowledgement that it heard you and is processing. Synthesized (no asset
// file): a gentle two-tone chime (fundamental + octave) with a soft attack and an
// exponential decay, rendered as 48 kHz stereo S16LE — the same raw format the
// SpeechQueue plays/mixes, so it drops straight into the agent's audio path.

import { Readable } from 'node:stream';

const RATE = 48000;

function build() {
  const ms = 240;
  const n = Math.floor((RATE * ms) / 1000);
  const f1 = 880;   // A5
  const f2 = 1320;  // E6 (a fifth above) — adds a soft sparkle
  const amp = 0.16; // quiet on purpose
  const buf = Buffer.alloc(n * 4); // stereo, 2 bytes/sample
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const decay = Math.exp(-t * 16);
    const attack = Math.min(1, i / (RATE * 0.006)); // ~6ms ramp-in (no click)
    const fade = Math.min(1, (n - i) / (RATE * 0.01)); // ~10ms ramp-out
    const s = (Math.sin(2 * Math.PI * f1 * t) + 0.5 * Math.sin(2 * Math.PI * f2 * t))
      * amp * decay * attack * fade;
    let v = Math.round(Math.max(-1, Math.min(1, s)) * 32767);
    buf.writeInt16LE(v, i * 4);
    buf.writeInt16LE(v, i * 4 + 2);
  }
  return buf;
}

let cached = null;

/** A fresh Readable of the ping PCM (48 kHz stereo S16LE). Built once, cached. */
export function pingStream() {
  if (!cached) cached = build();
  return Readable.from(cached);
}
