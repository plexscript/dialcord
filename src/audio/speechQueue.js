// Ordered-play / concurrent-synth queue for the voice agent.
//
// Sentences are enqueued in order as the agent streams its reply. Each is
// synthesized as soon as it arrives (bounded look-ahead, so sentence N+1
// synthesizes while N plays), but they PLAY strictly in order on one
// AudioPlayer. This overlaps agent generation, TTS synthesis, and playback.
//
//   enqueue(s)  -> kick off synth, queue the PCM stream
//   end()       -> no more sentences; drain then resolve donePromise
//   flush()     -> stop now, drop pending, resolve donePromise
//
// Playback routing is dynamic per sentence: a Discord connection honors only one
// AudioPlayer, so while a phone call owns it, the agent must NOT use its own
// player (that would kill the ringtone/tones). Instead, when `getOverlay()`
// returns the call's overlay buffer, the agent's speech is MIXED on top of the
// call audio via that overlay (see overlayMix.js). With no call, it plays on the
// agent's own player as usual.

import { createAudioResource, StreamType, AudioPlayerStatus } from '@discordjs/voice';
import { appendOverlay, gain } from './overlayMix.js';

const LOOKAHEAD = 2; // synthesize at most this many sentences ahead of playback
// Amplitude multiplier for the agent's synthesized speech (TTS_GAIN=1.5 -> +50%).
// Applied once at the source so BOTH playback paths (own player and call overlay)
// get it; clamped per-sample in gain(), so peaks clip rather than wrap. 1 = off.
const TTS_GAIN = Number(process.env.TTS_GAIN) || 1;

/**
 * @param {object} opts
 * @param {import('@discordjs/voice').VoiceConnection} opts.connection
 * @param {import('@discordjs/voice').AudioPlayer} opts.player
 * @param {(text: string, signal?: AbortSignal) => Promise<import('node:stream').Readable|null>} opts.synthFn
 * @param {() => ({buf: Buffer}|null|undefined)} [opts.getOverlay]  the active call's overlay, if any
 * @param {AbortSignal} [opts.signal]
 * @param {() => void} [opts.onFirstAudio]  fired when the first sentence starts playing
 * @param {{warn: Function}} opts.log
 */
export function createSpeechQueue({ connection, player, synthFn, getOverlay = () => null, signal, onFirstAudio, prelude = null, log }) {
  const resources = []; // ordered Promise<Readable|null>, one per sentence
  let inFlight = 0;
  let nextToSynth = 0;
  const sentences = [];

  let ended = false;
  let aborted = false;
  let started = false;
  let sub = null;
  let unsubscribed = false;

  let notify = null;
  const wake = () => { if (notify) { const n = notify; notify = null; n(); } };
  const waitForMore = () => new Promise((r) => { notify = r; });

  let firstAudioFired = false;

  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  // Start synth for upcoming sentences, bounded by LOOKAHEAD.
  const pump = () => {
    while (!aborted && inFlight < LOOKAHEAD && nextToSynth < sentences.length) {
      const text = sentences[nextToSynth++];
      inFlight++;
      const p = Promise.resolve()
        .then(() => synthFn(text, signal))
        .then((s) => (s && TTS_GAIN !== 1) ? gain(s, TTS_GAIN) : s)
        .catch((e) => { log.warn({ err: e.message }, 'sentence synth failed'); return null; })
        .finally(() => { inFlight--; pump(); });
      resources.push(p);
      wake();
    }
  };

  const cleanup = () => {
    if (!unsubscribed) { unsubscribed = true; try { sub?.unsubscribe(); } catch { /* noop */ } }
  };

  // Play one PCM stream and resolve when it finishes (or errors / is aborted).
  // fireFirst=false for the prelude ping so it doesn't count as the reply's first audio.
  const playOne = (stream, fireFirst = true) =>
    new Promise((resolve) => {
      let done = false;
      const finish = (why) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        player.off(AudioPlayerStatus.Idle, onIdle);
        player.off('error', onErr);
        if (why === 'timeout') log.warn({}, 'speechQueue: playback timed out (player never went idle)');
        resolve();
      };
      const onIdle = () => finish('idle');
      const onErr = () => finish('error');
      // Safety net only — a finite PCM stream makes the player go Idle on its own.
      const timer = setTimeout(() => finish('timeout'), 15000);
      player.once('error', onErr);
      player.on(AudioPlayerStatus.Idle, onIdle);
      try {
        const resource = createAudioResource(stream, { inputType: StreamType.Raw });
        if (fireFirst && !firstAudioFired) { firstAudioFired = true; onFirstAudio?.(); }
        player.play(resource);
      } catch (e) {
        log.warn({ err: e.message }, 'play resource failed');
        finish('error');
      }
    });

  // Mix one PCM stream into a live call's audio (the overlay) and resolve once
  // the call has played it out (the overlay drains in lockstep with playback).
  const playViaOverlay = (overlay, stream, fireFirst = true) =>
    new Promise((resolve) => {
      let done = false;
      let drainTimer = null;
      const onData = (d) => {
        appendOverlay(overlay, d);
        if (fireFirst && !firstAudioFired) { firstAudioFired = true; onFirstAudio?.(); }
      };
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(safety);
        if (drainTimer) clearInterval(drainTimer);
        stream.off('data', onData);
        resolve();
      };
      const onEnd = () => {
        // Wait until the call audio has consumed what we appended.
        drainTimer = setInterval(() => { if (aborted || overlay.buf.length === 0) finish(); }, 20);
      };
      const onAbort = () => { try { stream.destroy?.(); } catch { /* noop */ } overlay.buf = Buffer.alloc(0); finish(); };
      stream.on('data', onData);
      stream.once('end', onEnd);
      stream.once('error', onEnd);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const safety = setTimeout(finish, 30000);
    });

  const playLoop = async () => {
    try {
      // Optional pre-roll played immediately (e.g. the wake "ping"), before any
      // synthesized sentence — reuses the same subscription / overlay routing.
      if (prelude && !aborted) {
        const stream = typeof prelude === 'function' ? prelude() : prelude;
        if (stream) {
          const overlay = getOverlay();
          if (overlay) await playViaOverlay(overlay, stream, false);
          else { if (!sub) sub = connection.subscribe(player); await playOne(stream, false); }
        }
      }
      let i = 0;
      for (;;) {
        if (aborted) break;
        if (i >= resources.length) {
          if (ended) break;
          await waitForMore();
          continue;
        }
        const stream = await resources[i++];
        if (aborted) break;
        if (!stream) continue; // failed synth — skip, keep order
        const overlay = getOverlay();
        if (overlay) {
          await playViaOverlay(overlay, stream); // a call owns the connection — mix in
        } else {
          if (!sub) sub = connection.subscribe(player); // subscribe lazily on first real play
          await playOne(stream);
        }
      }
    } finally {
      cleanup();
      resolveDone();
    }
  };

  // With a prelude (wake ping), start playing right away so the ping sounds the
  // moment the wake word is heard — before the LLM has produced any text.
  if (prelude) { started = true; playLoop(); }

  return {
    donePromise,

    enqueue(sentence) {
      if (aborted) return;
      sentences.push(sentence);
      pump();
      if (!started) { started = true; playLoop(); }
    },

    end() {
      if (aborted) return;
      ended = true;
      if (!started) { resolveDone(); return; } // nothing was ever spoken
      wake();
    },

    // Barge-in: stop immediately, drop everything pending. The shared AbortSignal
    // (aborted by the caller) also kills in-flight ffmpeg/fetch in synthFn.
    flush() {
      if (aborted) return;
      aborted = true;
      try { player.stop(true); } catch { /* noop */ }
      // Destroy any already-synthesized streams we won't play.
      for (const p of resources) Promise.resolve(p).then((s) => { try { s?.destroy?.(); } catch { /* noop */ } }).catch(() => {});
      wake();
      cleanup();
      resolveDone();
    },
  };
}
