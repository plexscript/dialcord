// Live transcription via OpenAI Whisper (set OPENAI_API_KEY + TRANSCRIPTION_ENABLED=true).
//
// Audio is segmented into utterances (the phone side by a simple VAD here; the
// Discord side by @discordjs/voice speaking events) and each segment is sent to
// Whisper, then posted to the channel.

import { child } from '../util/log.js';

const log = child({ mod: 'transcribe' });

export function isTranscriptionEnabled() {
  // Enabled with an OpenAI key, OR a custom (e.g. local) OpenAI-compatible server.
  return (
    process.env.TRANSCRIPTION_ENABLED === 'true' &&
    !!(process.env.OPENAI_API_KEY || process.env.TRANSCRIBE_BASE_URL)
  );
}

/** Wrap raw S16LE PCM in a WAV container. */
export function pcmToWav(pcm, sampleRate, channels) {
  const byteRate = sampleRate * channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Downmix interleaved 16-bit stereo PCM to mono (halves the upload). */
export function downmixToMono(stereo) {
  const frames = stereo.length >> 2;
  const mono = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    const l = stereo.readInt16LE(i * 4);
    const r = stereo.readInt16LE(i * 4 + 2);
    mono.writeInt16LE((l + r) >> 1, i * 2);
  }
  return mono;
}

// Collapse consecutive duplicate sentences (Whisper's repetition hallucination).
export function collapseRepeats(text) {
  if (!text) return text;
  const parts = text.match(/[^.!?]+[.!?]*/g) || [text];
  const out = [];
  let prevNorm = null;
  let runs = 0;
  for (const p of parts) {
    const t = p.trim();
    if (!t) continue;
    const norm = t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    if (norm && norm === prevNorm) {
      runs++;
      if (runs >= 1) continue; // keep first occurrence only
    } else {
      runs = 0;
    }
    out.push(t);
    prevNorm = norm;
  }
  return out.join(' ');
}

/**
 * Transcribe a PCM buffer. Returns trimmed text, or null on error/empty.
 * @param {Buffer} pcm S16LE
 * @param {number} sampleRate
 * @param {number} channels
 */
export async function transcribePcm(pcm, sampleRate, channels) {
  const base = (process.env.TRANSCRIBE_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const key = process.env.OPENAI_API_KEY;
  if ((!key && !process.env.TRANSCRIBE_BASE_URL) || !pcm?.length) return null;

  let data = pcm;
  let ch = channels;
  if (channels === 2) {
    data = downmixToMono(pcm);
    ch = 1;
  }
  const wav = pcmToWav(data, sampleRate, ch);

  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', process.env.TRANSCRIBE_MODEL || 'whisper-1');
  form.append('response_format', 'text');
  form.append('temperature', '0');
  // faster-whisper / Speaches extras: skip non-speech (curbs repetition loops on
  // pauses/hold audio) and don't carry prior text forward (also reduces loops).
  // Ignored by servers that don't support them.
  form.append('vad_filter', 'true');
  form.append('condition_on_previous_text', 'false');
  // Bias the recognizer toward the agent's command vocabulary (Whisper otherwise
  // mishears uncommon words like "deafen" -> "deaf and"/"def"). This is Whisper's
  // initial_prompt; costs no VRAM. Override/extend via TRANSCRIBE_PROMPT.
  const prompt = process.env.TRANSCRIBE_PROMPT
    || 'Dialcord. Hey Dialcord. Voice commands: deafen, undeafen, mute, unmute, server deafen, server mute, disconnect, move, kick, ban, timeout, nickname.';
  if (prompt) form.append('prompt', prompt);

  try {
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      body: form,
    });
    if (!res.ok) {
      log.warn({ status: res.status, body: (await res.text()).slice(0, 200) }, 'whisper request failed');
      return null;
    }
    const text = collapseRepeats((await res.text()).trim());
    return text || null;
  } catch (err) {
    log.warn({ err: err.message }, 'transcribe error');
    return null;
  }
}

/**
 * Energy-based voice-activity segmenter for the phone leg. Push 8k mono S16LE
 * frames; onSegment(pcm) fires with one utterance when the far end pauses.
 */
export class Segmenter {
  constructor({ onSegment, threshold = 600, hangMs = 500, minMs = 400, maxMs } = {}) {
    this.onSegment = onSegment;
    this.threshold = threshold;
    this.hangMs = hangMs; // pause (ms) that ends a segment
    this.minMs = minMs;
    // Force-flush continuous speech this often, so the transcript updates
    // regularly instead of waiting for a long talker (e.g. an IVR) to pause.
    this.maxMs = maxMs ?? Number(process.env.TRANSCRIBE_MAX_SEGMENT_MS || 4000);
    this._chunks = [];
    this._ms = 0;
    this._silenceMs = 0;
    this._inSpeech = false;
  }

  push(frame) {
    let peak = 0;
    for (let i = 0; i + 1 < frame.length; i += 2) {
      const s = Math.abs(frame.readInt16LE(i));
      if (s > peak) peak = s;
    }
    const frameMs = (frame.length / 2 / 8000) * 1000;

    if (peak > this.threshold) {
      if (!this._inSpeech) {
        this._inSpeech = true;
        this._chunks = [];
        this._ms = 0;
      }
      this._chunks.push(frame);
      this._ms += frameMs;
      this._silenceMs = 0;
    } else if (this._inSpeech) {
      this._chunks.push(frame); // keep trailing silence so words aren't clipped
      this._ms += frameMs;
      this._silenceMs += frameMs;
      if (this._silenceMs >= this.hangMs) this._flush();
    }
    if (this._inSpeech && this._ms >= this.maxMs) this._flush();
  }

  /** Force-flush any buffered speech (e.g. on hangup). */
  flush() {
    if (this._inSpeech) this._flush();
  }

  _flush() {
    const pcm = Buffer.concat(this._chunks);
    const speechMs = this._ms - this._silenceMs;
    this._inSpeech = false;
    this._chunks = [];
    this._ms = 0;
    this._silenceMs = 0;
    if (speechMs >= this.minMs && pcm.length) {
      Promise.resolve(this.onSegment(pcm)).catch(() => {});
    }
  }
}
