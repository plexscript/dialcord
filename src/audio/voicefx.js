// Voice-changer presets for the Discord -> Phone leg, implemented in pure JS
// (no FFmpeg). Each preset is a chain of per-sample DSP processors applied to a
// member's mic before mixing, wrapped in a Transform so decoder.pipe(fx) works.

import { Transform } from 'node:stream';

const SR = 48000;

// ---- DSP building blocks (each returns a stateful (sample)=>sample fn) ----

// Pitch shift preserving tempo: 2-tap delay line with Hann crossfade (granular).
// ratio > 1 raises pitch, < 1 lowers it. 1:1 sample rate, so no drift.
function pitchShift(ratio) {
  const N = 1024;
  const buf = new Float32Array(N);
  let widx = 0;
  let delay = 0;
  const rate = 1 - ratio; // delay change per sample
  const read = (d) => {
    let pos = widx - d;
    if (pos < 0) pos += N;
    const i0 = Math.floor(pos);
    const a = buf[i0 % N];
    const b = buf[(i0 + 1) % N];
    return a + (b - a) * (pos - i0);
  };
  return (x) => {
    buf[widx] = x;
    const ph = delay / N;
    const g1 = 0.5 * (1 - Math.cos(2 * Math.PI * ph));
    const g2 = 0.5 * (1 - Math.cos(2 * Math.PI * ((ph + 0.5) % 1)));
    const out = read(delay) * g1 + read((delay + N / 2) % N) * g2;
    widx = (widx + 1) % N;
    delay += rate;
    while (delay < 0) delay += N;
    while (delay >= N) delay -= N;
    return out;
  };
}

// Vibrato: LFO-modulated delay (adds a pitch wobble).
function vibrato(rateHz, depthMs) {
  const depth = (depthMs / 1000) * SR;
  const N = Math.ceil(depth) + 4;
  const buf = new Float32Array(N);
  let widx = 0;
  let phase = 0;
  const inc = (2 * Math.PI * rateHz) / SR;
  return (x) => {
    buf[widx] = x;
    const d = depth * 0.5 * (1 + Math.sin(phase));
    phase += inc;
    let pos = widx - d;
    if (pos < 0) pos += N;
    const i0 = Math.floor(pos);
    const a = buf[i0 % N];
    const b = buf[(i0 + 1) % N];
    widx = (widx + 1) % N;
    return a + (b - a) * (pos - i0);
  };
}

// Ring modulation: multiply by a low carrier -> buzzy robot voice.
function ringMod(carrierHz) {
  let phase = 0;
  const inc = (2 * Math.PI * carrierHz) / SR;
  return (x) => {
    const out = x * Math.sin(phase);
    phase += inc;
    if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    return out;
  };
}

// Feedback echo (for the demon tail).
function echo(delayMs, decay) {
  const D = Math.max(1, Math.floor((delayMs / 1000) * SR));
  const buf = new Float32Array(D);
  let idx = 0;
  return (x) => {
    const out = x + decay * buf[idx];
    buf[idx] = out;
    idx = (idx + 1) % D;
    return out * 0.85;
  };
}

// ---- Presets: make() returns the processor chain, or null for 'none' ----
export const VOICE_PRESETS = {
  none: { label: 'Normal (off)', emoji: '🎙️', make: () => null },
  man: { label: 'Man', emoji: '👨', make: () => [pitchShift(0.82)] },
  woman: { label: 'Woman', emoji: '👩', make: () => [pitchShift(1.18)] },
  kid: { label: 'Kid', emoji: '🧒', make: () => [pitchShift(1.35)] },
  oldman: { label: 'Old Man', emoji: '👴', make: () => [pitchShift(0.88), vibrato(6, 1.5)] },
  oldwoman: { label: 'Old Woman', emoji: '👵', make: () => [pitchShift(1.1), vibrato(6, 1.5)] },
  chipmunk: { label: 'Chipmunk', emoji: '🐿️', make: () => [pitchShift(1.6)] },
  robot: { label: 'Robot', emoji: '🤖', make: () => [ringMod(60)] },
  demon: { label: 'Demon', emoji: '😈', make: () => [pitchShift(0.62), echo(20, 0.4)] },
};

// Applies a processor chain to 48 kHz stereo S16LE: downmix to mono, run the
// chain, write the result to both channels.
class VoiceFx extends Transform {
  constructor(chain) {
    super();
    this._chain = chain;
    this._rem = Buffer.alloc(0);
  }

  _transform(chunk, _enc, cb) {
    const data = this._rem.length ? Buffer.concat([this._rem, chunk]) : chunk;
    const frames = data.length >> 2; // 4 bytes / stereo frame
    this._rem = data.subarray(frames * 4); // carry a partial frame to the next chunk
    const out = Buffer.allocUnsafe(frames * 4);
    for (let i = 0; i < frames; i++) {
      let s = (data.readInt16LE(i * 4) + data.readInt16LE(i * 4 + 2)) / 65536; // mono, ~-1..1
      for (const fn of this._chain) s = fn(s);
      let v = Math.round(s * 32768);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      out.writeInt16LE(v, i * 4);
      out.writeInt16LE(v, i * 4 + 2);
    }
    cb(null, out);
  }
}

/**
 * Build a voice-changer Transform for the preset, or null for 'none'/unknown.
 * Write 48 kHz stereo S16LE in, read the effected 48 kHz stereo S16LE out.
 * @param {string} preset
 * @returns {Transform | null}
 */
export function createVoiceFx(preset) {
  const chain = VOICE_PRESETS[preset]?.make();
  return chain ? new VoiceFx(chain) : null;
}
