// Text-to-speech for the voice agent (src/agent/). Talks to any OpenAI-compatible
// /audio/speech endpoint — a self-hosted server (TTS_BASE_URL) or OpenAI itself —
// then transcodes the returned audio to 48 kHz stereo S16LE so it can be played
// straight into a Discord voice channel as a Raw AudioResource.
//
// Mirrors the STT setup in transcribe.js: point TTS_BASE_URL at a local server
// and leave the key blank, or set a key for the cloud.

import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import ffmpegPath from 'ffmpeg-static';
import { child } from '../util/log.js';

const log = child({ mod: 'tts' });

// Chatterbox speaks English; non-Latin scripts (Arabic, Hebrew, CJK, Cyrillic, …)
// come out as gibberish. Strip them from the SPOKEN text only — the channel text
// post keeps the original. Latin text incl. accents (Altaïr, café, naïve), digits
// and punctuation are preserved; an all-non-Latin sentence collapses to '' and is
// skipped by the callers' empty check.
export function stripUnspeakable(s) {
  return String(s).normalize('NFC')
    .replace(/[\p{L}\p{M}]/gu, (c) => /\p{Script=Latin}/u.test(c) ? c : '')
    .replace(/\s+([.,!?;:])/g, '$1') // tidy a space orphaned before punctuation
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function isTtsEnabled() {
  return !!(process.env.TTS_BASE_URL || process.env.TTS_API_KEY || process.env.OPENAI_API_KEY);
}

/** Request speech audio bytes from an OpenAI-compatible /audio/speech endpoint. */
async function fetchSpeech(text) {
  const base = (process.env.TTS_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const key = process.env.TTS_API_KEY || process.env.OPENAI_API_KEY;
  const res = await fetch(`${base}/audio/speech`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      model: process.env.TTS_MODEL || 'tts-1',
      voice: process.env.TTS_VOICE || 'alloy',
      input: text,
      // wav is the cheapest to decode; ffmpeg below copes with whatever comes back.
      response_format: process.env.TTS_FORMAT || 'wav',
    }),
  });
  if (!res.ok) {
    throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Transcode arbitrary audio bytes -> 48 kHz stereo S16LE PCM via ffmpeg (no temp files). */
function toPcm48Stereo(input) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, [
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-f', 's16le', '-ar', '48000', '-ac', '2',
      'pipe:1',
    ]);
    const chunks = [];
    let err = '';
    ff.stdout.on('data', (d) => chunks.push(d));
    ff.stderr.on('data', (d) => { err += d.toString(); });
    ff.on('error', reject);
    ff.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(0, 200)}`)),
    );
    ff.stdin.on('error', () => {}); // ignore EPIPE if ffmpeg dies early
    ff.stdin.end(input);
  });
}

/**
 * Synthesize `text` into a Readable of 48 kHz stereo S16LE PCM, ready to wrap in
 * createAudioResource({ inputType: StreamType.Raw }). Fully buffered — used as
 * the fallback when streaming TTS is off or the server isn't Chatterbox.
 * Returns null on failure.
 */
export async function synthesizeToPcmStream(text) {
  const trimmed = stripUnspeakable(text ?? '');
  if (!trimmed) return null;
  try {
    const audio = await fetchSpeech(trimmed);
    const pcm = await toPcm48Stereo(audio);
    return Readable.from(pcm);
  } catch (e) {
    log.warn({ err: e.message }, 'tts synthesis failed');
    return null;
  }
}

// Chatterbox serves its native streaming endpoint at the server root, not under
// /v1. Strip a trailing /v1 from TTS_BASE_URL to get it.
function chatterboxRoot() {
  const base = (process.env.TTS_BASE_URL || '').replace(/\/$/, '');
  return base.replace(/\/v1$/, '');
}

/**
 * Streaming synthesis via Chatterbox's native POST /tts (stream:true): the server
 * returns chunked WAV (header first, then PCM as each sentence chunk synthesizes).
 * We pipe that straight through ffmpeg to 48 kHz stereo S16LE and return a LIVE
 * Readable — playback can start on the first chunk instead of waiting for the
 * whole clip. `signal` (an AbortSignal) cancels the HTTP request and kills ffmpeg.
 * Returns null on failure (caller should fall back / skip).
 *
 * @param {string} text
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('node:stream').Readable | null>}
 */
export async function synthesizeStreaming(text, signal) {
  const trimmed = stripUnspeakable(text ?? '');
  if (!trimmed) return null;
  const root = chatterboxRoot();
  if (!root) return synthesizeToPcmStream(trimmed); // no base URL -> buffered/cloud path

  let res;
  try {
    res = await fetch(`${root}/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: trimmed,
        voice_mode: 'predefined',
        predefined_voice_id: process.env.TTS_VOICE || 'Olivia.wav',
        stream: true,
        split_text: true,
        chunk_size: Number(process.env.TTS_CHUNK_SIZE || 120),
      }),
      signal,
    });
  } catch (e) {
    if (e.name !== 'AbortError') log.warn({ err: e.message }, 'streaming tts request failed');
    return null;
  }
  if (!res.ok || !res.body) {
    log.warn({ status: res.status }, 'streaming tts non-ok');
    return null;
  }

  // ffmpeg reads the chunked WAV on stdin and emits 48k stereo PCM progressively.
  // The low-delay input flags (-probesize/-analyzeduration/-fflags nobuffer) stop
  // it from reading ~1.4s ahead before emitting — measured first-PCM drops from
  // ~2.9s to ~1.7s, ~190ms behind the server's first chunk. Source is 24k mono.
  const ff = spawn(ffmpegPath, [
    '-loglevel', 'error', '-nostdin',
    '-probesize', '32', '-analyzeduration', '0', '-fflags', 'nobuffer',
    '-f', 'wav', '-i', 'pipe:0',
    '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
  ]);
  ff.stdin.on('error', () => {}); // ignore EPIPE if ffmpeg dies early
  ff.on('error', () => { try { ff.stdout.destroy(); } catch { /* noop */ } });

  // Bridge the fetch body (web ReadableStream under undici, or a node stream) into stdin.
  const body = typeof res.body.pipe === 'function' ? res.body : Readable.fromWeb(res.body);
  body.on('error', () => { try { ff.stdin.destroy(); } catch { /* noop */ } });
  body.pipe(ff.stdin);

  const onAbort = () => {
    try { ff.kill('SIGKILL'); } catch { /* noop */ }
    try { body.destroy(); } catch { /* noop */ }
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  ff.on('close', () => { if (signal) signal.removeEventListener('abort', onAbort); });

  return ff.stdout;
}
