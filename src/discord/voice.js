// Discord voice helpers: join a channel, play the phone's audio into it, and
// capture members' speech back out.
//
// Phone -> Discord: write 48 kHz stereo S16LE into the returned `input` stream;
// it is wrapped as a Raw AudioResource and played by an AudioPlayer.
//
// Discord -> Phone: startReceiving() subscribes to each speaking member, decodes
// Opus to 48 kHz stereo, and feeds it into the Mixer.
//
// CAVEAT (DAVE E2EE, since 2026-03-02): voice *receive* may fail under enforced
// end-to-end encryption on current @discordjs/voice. Playback is unaffected. See
// README "Discord -> Phone" for the py-cord sidecar fallback.

import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  NoSubscriberBehavior,
  EndBehaviorType,
  entersState,
  VoiceConnectionStatus,
  AudioPlayerStatus,
} from '@discordjs/voice';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import prism from 'prism-media';
import { child } from '../util/log.js';
import { createHangupTone, createConnectedTone, createRingbackTone } from '../audio/tones.js';
import { pickRingtone } from '../audio/ringtone.js';
import { createVoiceFx } from '../audio/voicefx.js';
import { getVoicePreset } from '../store/settings.js';
import { createOverlay, mixOverlay, gain, decodeFileToPcm } from '../audio/overlayMix.js';

const log = child({ mod: 'voice' });

/**
 * Play the hangup (busy) tone on the player, replacing whatever it was playing.
 * Used on teardown so users hear the call end.
 * @param {import('@discordjs/voice').AudioPlayer} player
 * @param {{buf: Buffer}} [overlay] mix the agent's voice in (see overlayMix.js)
 */
export function playHangupTone(player, overlay) {
  if (!player) return;
  try {
    const tone = overlay ? mixOverlay(createHangupTone(), overlay) : createHangupTone();
    player.play(createAudioResource(tone, { inputType: StreamType.Raw }));
  } catch {
    /* best-effort feedback only */
  }
}

/**
 * Join a voice channel. selfDeaf must be false so we can receive audio.
 * @param {import('discord.js').VoiceBasedChannel} channel
 */
export async function joinChannel(channel) {
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
    debug: true,
  });

  // Surface why a voice connection stalls (close codes, DAVE errors, etc.).
  connection.on('stateChange', (oldS, newS) => {
    const extra = {};
    if (newS.status === VoiceConnectionStatus.Disconnected) {
      extra.reason = newS.reason;
      if (newS.closeCode !== undefined) extra.closeCode = newS.closeCode;
    }
    log.info({ from: oldS.status, to: newS.status, ...extra }, 'voice state change');
  });
  connection.on('error', (err) => log.warn({ err: err.message }, 'voice connection error'));
  if (process.env.VOICE_DEBUG === 'true') {
    connection.on('debug', (msg) => log.debug({ voice: msg }, 'voice debug'));
  }

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20000);
  } catch (err) {
    log.error({ err: err.message, state: connection.state.status }, 'voice connection failed to become Ready');
    try { connection.destroy(); } catch { /* noop */ }
    throw err;
  }
  log.info({ guild: channel.guild.id, channel: channel.id }, 'joined voice channel');
  return connection;
}

/**
 * Re-target an existing connection at a new channel (used when a user drags the
 * bot to another voice channel). The same connection.receiver is kept, so audio
 * receiving / wake detection resume once it's Ready on the new channel.
 */
export async function rejoinChannel(connection, channelId) {
  connection.rejoin({ channelId });
  await entersState(connection, VoiceConnectionStatus.Ready, 20000);
  log.info({ channel: channelId }, 'rejoined new voice channel after move');
}

/**
 * Set up phone -> Discord playback. Returns the player and a writable `input`
 * (48 kHz stereo S16LE) for the live phone audio. The player does NOT start on
 * `input` — the caller drives it through ringtone -> connected tone -> live.
 * @param {import('@discordjs/voice').VoiceConnection} connection
 */
export function createPhonePlayback(connection) {
  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Play },
  });
  const input = new PassThrough();
  // Shared overlay buffer: the voice agent appends its speech here and it is
  // mixed on top of whatever the call is currently playing (ring/tone/live).
  const overlay = createOverlay();
  connection.subscribe(player);
  player.on('error', (err) => log.warn({ err: err.message }, 'audio player error'));
  return { player, input, overlay };
}

/**
 * Play a random ringtone file (from src/ringtone/) on a loop while dialing, or a
 * generated ringback tone if there are no files. Returns a stop function.
 */
export function playRingtoneLoop(player, overlay) {
  const file = pickRingtone();
  let stopped = false;
  let killCurrent = null;
  const playOnce = () => {
    if (stopped) return;
    try {
      // Decode to PCM (so the agent overlay can be summed in) and halve the
      // ringtone — gain is applied BEFORE the overlay, so the agent stays full.
      let pcm;
      if (file) {
        const d = decodeFileToPcm(file);
        killCurrent = d.kill;
        pcm = gain(d.stream, 0.5);
      } else {
        killCurrent = null;
        pcm = gain(createRingbackTone(), 0.5);
      }
      const src = overlay ? mixOverlay(pcm, overlay) : pcm;
      player.play(createAudioResource(src, { inputType: StreamType.Raw }));
    } catch (err) {
      log.warn({ err: err.message }, 'ringtone play failed');
    }
  };
  const onIdle = () => playOnce(); // loop until stopped
  player.on(AudioPlayerStatus.Idle, onIdle);
  playOnce();
  return () => {
    stopped = true;
    player.off(AudioPlayerStatus.Idle, onIdle);
    try { killCurrent?.(); } catch { /* noop */ }
  };
}

/**
 * Play the "connected" chime, then switch the player to the live phone audio.
 * @returns {() => void} cleanup (remove the pending transition listener)
 */
export function playConnectedThenLive(player, input, overlay) {
  const toLive = () => {
    player.off(AudioPlayerStatus.Idle, toLive);
    try {
      const live = overlay ? mixOverlay(input, overlay) : input;
      player.play(createAudioResource(live, { inputType: StreamType.Raw }));
    } catch (err) {
      log.warn({ err: err.message }, 'live playback failed');
    }
  };
  player.on(AudioPlayerStatus.Idle, toLive);
  try {
    const chime = overlay ? mixOverlay(createConnectedTone(), overlay) : createConnectedTone();
    player.play(createAudioResource(chime, { inputType: StreamType.Raw }));
  } catch {
    toLive(); // no chime -> straight to live
  }
  return () => player.off(AudioPlayerStatus.Idle, toLive);
}

/**
 * Start capturing speech from everyone in the channel into the mixer.
 *
 * `mixer` may be null — the voice agent (src/agent/) captures speech for
 * transcription only and has no phone leg to mix into. With no mixer, no
 * voice-changer fx is applied (fx only matters for the mixed phone audio).
 * @param {import('@discordjs/voice').VoiceConnection} connection
 * @param {import('../audio/mixer.js').Mixer | null} mixer
 * @returns {() => void} stop function
 */
export function startReceiving(connection, mixer, { onUtterance, canSpeak, onSpeakingStart, silenceMs } = {}) {
  const receiver = connection.receiver;
  const active = new Map(); // userId -> { decoder, opusStream }
  // How long a pause ends one utterance. Short (100ms) for live call bridging
  // (low latency). Long (~1s) for agent command capture, so a natural pause after
  // the wake word ("Hey Dialcord, … ban Bob") doesn't split the command into two
  // segments (which produced empty "Yes?" turns and truncated commands).
  const endSilence = silenceMs ?? 100;

  const onStart = (userId) => {
    if (active.has(userId)) return;
    // Only bridge the voice of members granted the 'speak' permission.
    if (canSpeak && !canSpeak(userId)) { log.info({ userId }, 'receiver: speaking start (gated out)'); return; }
    log.info({ userId }, 'receiver: speaking start (capturing)');
    // Earliest possible signal that a permitted member began talking — used by
    // the voice agent for barge-in (onUtterance only fires after 100ms silence).
    onSpeakingStart?.(userId);
    mixer?.addUser(userId);

    const opusStream = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: endSilence },
    });
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    decoder.on('error', () => {});

    // Apply this user's voice-changer preset (if any) before mixing into the
    // phone leg. Skipped entirely when there's no mixer (agent capture).
    const fx = mixer ? createVoiceFx(getVoicePreset(userId)) : null;
    if (fx) {
      fx.on('error', () => {});
      fx.on('data', (pcm) => mixer.write(userId, pcm));
      decoder.pipe(fx);
    } else if (mixer) {
      decoder.on('data', (pcm) => mixer.write(userId, pcm));
    }

    // Capture the raw (pre-fx) utterance audio for transcription, and track how
    // many decoded PCM bytes actually arrived (0 => packets never reached us).
    const speech = onUtterance ? [] : null;
    let bytes = 0;
    decoder.on('data', (pcm) => { bytes += pcm.length; if (speech) speech.push(pcm); });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(watchdog);
      active.delete(userId);
      mixer?.removeUser(userId);
      try { decoder.destroy(); } catch { /* noop */ }
      try { fx?.destroy(); } catch { /* noop */ }
      log.info({ userId, bytes }, 'receiver: speaking end');
      if (speech && speech.length) onUtterance(userId, Buffer.concat(speech));
    };

    // Safety net for a stream that receives ZERO packets — e.g. a stale "speaking"
    // state replayed when we attach, or a sender whose media we can't decode.
    // @discordjs/voice only arms its AfterSilence end-timer once a packet arrives,
    // so such a stream never ends; without this, the active-map guard above would
    // lock that user out of ALL future capture. Release them so the next real
    // speaking-start re-subscribes cleanly.
    const watchdog = setTimeout(() => {
      if (bytes === 0) { log.warn({ userId }, 'receiver: no audio received, releasing'); cleanup(); }
    }, endSilence + 2000);

    opusStream.on('end', cleanup);
    opusStream.on('error', cleanup);
    opusStream.pipe(decoder);

    active.set(userId, { decoder, opusStream, fx });
  };

  receiver.speaking.on('start', onStart);

  return function stop() {
    receiver.speaking.off('start', onStart);
    for (const { decoder, opusStream, fx } of active.values()) {
      try { opusStream.destroy(); } catch { /* noop */ }
      try { decoder.destroy(); } catch { /* noop */ }
      try { fx?.destroy(); } catch { /* noop */ }
    }
    active.clear();
  };
}
