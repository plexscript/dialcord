// Bot-generated tones played directly into Discord (not through Asterisk).
// Output is 48 kHz stereo S16LE to match the Discord AudioPlayer's Raw input.

import { Readable } from 'node:stream';

const RATE = 48000;
const AMP = 7000;
const CHUNK = (RATE / 50) * 2 * 2; // 20ms @ 48k stereo

// Render a list of segments to a 48k stereo buffer. Each segment:
//   { freqs?: number[], ms: number, gain?: number }   (no freqs => silence)
// A short fade per segment avoids clicks; phase is global (continuous).
function render(segments) {
  const total = segments.reduce((a, s) => a + Math.round((RATE * s.ms) / 1000), 0);
  const buf = Buffer.alloc(total * 4);
  let idx = 0;
  const fadeN = RATE * 0.005; // 5ms
  for (const s of segments) {
    const n = Math.round((RATE * s.ms) / 1000);
    for (let i = 0; i < n; i++, idx++) {
      let v = 0;
      if (s.freqs && s.freqs.length) {
        const t = idx / RATE;
        let sum = 0;
        for (const f of s.freqs) sum += Math.sin(2 * Math.PI * f * t);
        const fade = Math.min(1, i / fadeN, (n - i) / fadeN);
        v = Math.round((AMP * (s.gain ?? 1) * fade * sum) / s.freqs.length);
      }
      buf.writeInt16LE(v, idx * 4);
      buf.writeInt16LE(v, idx * 4 + 2);
    }
  }
  return buf;
}

function streamOf(buf) {
  let pos = 0;
  return new Readable({
    read() {
      if (pos >= buf.length) return this.push(null);
      const end = Math.min(pos + CHUNK, buf.length);
      this.push(buf.subarray(pos, end));
      pos = end;
    },
  });
}

// US busy/disconnect tone (480+620 Hz): beep / gap / beep, ~1.5s.
const BUSY = render([{ freqs: [480, 620], ms: 500 }, { ms: 500 }, { freqs: [480, 620], ms: 500 }]);
// "Connected" chime: a quick ascending two-note (E5 -> A5).
const CONNECTED = render([{ freqs: [659] /*E5*/, ms: 120 }, { freqs: [880] /*A5*/, ms: 200 }]);
// Fallback ringback (one cadence, looped by the caller): 440+480 Hz, 2s on / 4s off.
const RINGBACK = render([{ freqs: [440, 480], ms: 2000 }, { ms: 4000 }]);

export const createHangupTone = () => streamOf(BUSY);
export const createConnectedTone = () => streamOf(CONNECTED);
export const createRingbackTone = () => streamOf(RINGBACK);
