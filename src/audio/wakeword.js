// Instant wake-word detection via Picovoice Porcupine. Runs locally and fires in
// real time on a custom phrase ("Hey Dialcord"), so the agent can gate Whisper
// transcription behind the wake word instead of transcribing all speech.
//
// Setup (one-time): get a free AccessKey at console.picovoice.ai, train a custom
// "Hey Dialcord" keyword there (select platform Linux x86) -> download the .ppn,
// then set:
//   PICOVOICE_ACCESS_KEY=...
//   PORCUPINE_KEYWORD_PATH=/abs/path/Hey-Dialcord_en_linux.ppn
// Or, to test immediately with no training, set a built-in keyword:
//   PORCUPINE_KEYWORD=COMPUTER
// If neither is configured, detection is disabled and the agent falls back to
// matching the wake word in the Whisper transcript (the old behavior).

import { Porcupine, BuiltinKeyword } from '@picovoice/porcupine-node';
import { child } from '../util/log.js';

const log = child({ mod: 'wakeword' });

let porcupine = null;
let initialized = false;

function init() {
  if (initialized) return porcupine;
  initialized = true;

  const key = process.env.PICOVOICE_ACCESS_KEY;
  if (!key) {
    log.info('wake-word engine off (no PICOVOICE_ACCESS_KEY) — using transcript matching');
    return null;
  }
  const sensitivity = Math.min(1, Math.max(0, Number(process.env.PORCUPINE_SENSITIVITY || 0.6)));
  const keywordPath = process.env.PORCUPINE_KEYWORD_PATH;
  const builtin = (process.env.PORCUPINE_KEYWORD || '').toUpperCase();
  try {
    if (keywordPath) {
      porcupine = new Porcupine(key, [keywordPath], [sensitivity]);
      log.info({ keywordPath, sensitivity }, 'wake-word engine ready (custom keyword)');
    } else if (builtin && BuiltinKeyword[builtin] !== undefined) {
      porcupine = new Porcupine(key, [BuiltinKeyword[builtin]], [sensitivity]);
      log.info({ keyword: builtin, sensitivity }, 'wake-word engine ready (built-in keyword)');
    } else {
      log.warn('PICOVOICE_ACCESS_KEY set but no PORCUPINE_KEYWORD_PATH / PORCUPINE_KEYWORD — wake engine off');
    }
  } catch (e) {
    log.warn({ err: e.message }, 'wake-word engine init failed — using transcript matching');
    porcupine = null;
  }
  return porcupine;
}

export function isWakeWordEnabled() {
  return !!init();
}

// Windowed-sinc (Hamming) low-pass for the 48k -> 16k decimation (anti-alias).
const FIR = (() => {
  const taps = 48;
  const fc = 6500;
  const fs = 48000;
  const h = new Float32Array(taps);
  const M = taps - 1;
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - M / 2;
    const fcn = fc / fs;
    const sinc = x === 0 ? 2 * fcn : Math.sin(2 * Math.PI * fcn * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / M);
    h[n] = sinc * w;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
})();

/** 48 kHz stereo S16LE Buffer -> 16 kHz mono Int16Array (Porcupine's input format). */
function to16kMono(pcm) {
  const frames = pcm.length >> 2; // 4 bytes per 48k stereo frame
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    mono[i] = (pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2)) * 0.5;
  }
  const taps = FIR.length;
  const half = taps >> 1;
  const outLen = Math.floor(frames / 3);
  const out = new Int16Array(outLen);
  for (let j = 0; j < outLen; j++) {
    const center = j * 3;
    let acc = 0;
    for (let k = 0; k < taps; k++) {
      const idx = center + k - half;
      if (idx >= 0 && idx < frames) acc += mono[idx] * FIR[k];
    }
    out[j] = acc > 32767 ? 32767 : acc < -32768 ? -32768 : Math.round(acc);
  }
  return out;
}

/**
 * Returns true if the wake word occurs anywhere in this utterance. Synchronous
 * (Porcupine.process is fast), so concurrent utterances can't interleave its state.
 * @param {Buffer} pcm48Stereo
 */
export function detectWake(pcm48Stereo) {
  const p = init();
  if (!p || !pcm48Stereo?.length) return false;
  const samples = to16kMono(pcm48Stereo);
  const fl = p.frameLength;
  for (let off = 0; off + fl <= samples.length; off += fl) {
    try {
      if (p.process(samples.subarray(off, off + fl)) >= 0) return true;
    } catch (e) {
      log.warn({ err: e.message }, 'wake detect error');
      return false;
    }
  }
  return false;
}

export function releaseWakeWord() {
  try { porcupine?.release?.(); } catch { /* noop */ }
  porcupine = null;
}
