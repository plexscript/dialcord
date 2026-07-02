// Audio format conversion between the phone leg and Discord.
//
//   Phone leg (AudioSocket):  8 kHz, mono,   16-bit signed LE PCM
//   Discord:                 48 kHz, stereo, 16-bit signed LE PCM  (StreamType.Raw / Opus)
//
// Both directions use stateful windowed-sinc FIR filters in pure JS (no FFmpeg,
// which buffered and added latency): polyphase interpolation for upsampling, and
// FIR low-pass + decimation for downsampling.

export const PHONE_RATE = 8000;
export const DISCORD_RATE = 48000;
export const RATE_FACTOR = DISCORD_RATE / PHONE_RATE; // 6

const clampI16 = (v) => (v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v));

/**
 * Design a windowed-sinc (Hamming) low-pass FIR with unity DC gain.
 * @param {number} fc cutoff Hz
 * @param {number} fs sample rate Hz
 * @param {number} numTaps
 * @returns {Float64Array}
 */
function designLowpass(fc, fs, numTaps) {
  const taps = new Float64Array(numTaps);
  const fcn = fc / fs;
  const M = numTaps - 1;
  let sum = 0;
  for (let n = 0; n < numTaps; n++) {
    const x = n - M / 2;
    const sinc = x === 0 ? 2 * fcn : Math.sin(2 * Math.PI * fcn * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / M); // Hamming
    taps[n] = sinc * w;
    sum += taps[n];
  }
  for (let n = 0; n < numTaps; n++) taps[n] /= sum; // normalize to unity DC gain
  return taps;
}

// Anti-imaging / anti-aliasing cutoffs (just below the 4 kHz Nyquist of 8 kHz).
const UP_TAPS = designLowpass(3800, DISCORD_RATE, 120); // multiple of RATE_FACTOR
const DOWN_TAPS = designLowpass(3500, DISCORD_RATE, 128);

/**
 * Create a stateful 8 kHz mono -> 48 kHz stereo upsampler. Polyphase FIR
 * interpolation (zero-stuff + windowed-sinc low-pass) removes the imaging that
 * plain linear interpolation leaves behind. Stateful for click-free streaming.
 * @returns {(mono8: Buffer) => Buffer}
 */
export function createUpsampler() {
  const L = RATE_FACTOR;
  const proto = Float64Array.from(UP_TAPS, (t) => t * L); // interpolation gain
  const subLen = proto.length / L;
  const phases = [];
  for (let p = 0; p < L; p++) {
    const sub = new Float64Array(subLen);
    for (let m = 0; m < subLen; m++) sub[m] = proto[p + L * m];
    phases.push(sub);
  }
  const hist = new Float64Array(subLen);
  let widx = 0;

  return function (mono8) {
    const inSamples = mono8.length >> 1;
    const out = Buffer.allocUnsafe(inSamples * L * 4);
    let o = 0;
    for (let i = 0; i < inSamples; i++) {
      hist[widx] = mono8.readInt16LE(i * 2);
      widx = (widx + 1) % subLen;
      for (let p = 0; p < L; p++) {
        const sub = phases[p];
        let acc = 0;
        for (let m = 0; m < subLen; m++) {
          acc += sub[m] * hist[(widx - 1 - m + 2 * subLen) % subLen];
        }
        const v = clampI16(acc);
        out.writeInt16LE(v, o);
        out.writeInt16LE(v, o + 2);
        o += 4;
      }
    }
    return out;
  };
}

/**
 * Create a stateful 48 kHz stereo -> 8 kHz mono downsampler. Downmix, then a
 * windowed-sinc FIR low-pass before decimating by 6 — proper anti-aliasing so
 * Discord's wide-band audio doesn't fold into the phone band. Stateful for
 * click-free streaming.
 * @returns {(stereo48: Buffer) => Buffer}
 */
export function createDownsampler() {
  const taps = DOWN_TAPS;
  const N = taps.length;
  const hist = new Float64Array(N);
  let widx = 0;
  let phase = 0;

  return function (stereo48) {
    const frames = stereo48.length >> 2;
    const out = [];
    for (let i = 0; i < frames; i++) {
      const s = (stereo48.readInt16LE(i * 4) + stereo48.readInt16LE(i * 4 + 2)) / 2;
      hist[widx] = s;
      widx = (widx + 1) % N;
      if (++phase === RATE_FACTOR) {
        phase = 0;
        let acc = 0; // symmetric FIR — tap alignment order is irrelevant
        for (let k = 0; k < N; k++) acc += taps[k] * hist[(widx + k) % N];
        out.push(clampI16(acc));
      }
    }
    const buf = Buffer.allocUnsafe(out.length * 2);
    for (let i = 0; i < out.length; i++) buf.writeInt16LE(out[i], i * 2);
    return buf;
  };
}
