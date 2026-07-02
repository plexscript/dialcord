// Bridges one outbound phone call to one Discord voice connection.
//
//   Phone audio (8k mono)  --AudioSocket--> JS upsample --> AudioPlayer --> Discord
//   Discord speech (Opus)  --> decode/mix --> 20ms pacer --AudioSocket--> Phone
//
// CallManager owns per-guild voice connections and the set of active sessions.

import { placeCall } from '../asterisk/originate.js';
import { sendDtmf, playDtmfTones } from '../asterisk/dtmf.js';
import { startBridgeRecording, stopRecording } from '../asterisk/recording.js';
import { Mixer } from '../audio/mixer.js';
import { Pacer, PLAYBACK_CAP_BYTES } from '../audio/jitter.js';
import { createUpsampler } from '../audio/resample.js';
import { isTranscriptionEnabled, transcribePcm, Segmenter } from '../audio/transcribe.js';
import {
  createPhonePlayback,
  startReceiving,
  joinChannel,
  rejoinChannel,
  playHangupTone,
  playRingtoneLoop,
  playConnectedThenLive,
} from '../discord/voice.js';
import { logCallStart, logCallEnd } from '../store/calls.js';
import { child } from '../util/log.js';

const log = child({ mod: 'call' });

class CallSession {
  /**
   * @param {object} deps  { ari, audioSocketServer, connection, config }
   * @param {object} params { number, requestedBy, guildId }
   */
  constructor(deps, params) {
    this.ari = deps.ari;
    this.audioSocketServer = deps.audioSocketServer;
    this.connection = deps.connection;
    this.config = deps.config;
    this.agentManager = deps.agentManager; // optional; forwards utterances to the voice agent
    this.number = params.number;
    this.requestedBy = params.requestedBy;
    this.guildId = params.guildId;
    this.callerId = params.callerId; // optional per-call override
    this.notify = params.notify; // (msg) => post to the Discord text channel
    this.canSpeak = params.canSpeak; // (userId) => may this member's voice be bridged?
    this.onStatus = params.onStatus; // (state) => 'dialing' | 'connected'

    this.tornDown = false;
    this.onEnd = null; // set by manager
    this._resources = {};
  }

  async start() {
    const { ari, audioSocketServer, config } = this;

    const recordingName = config.recordingEnabled
      ? `call-${Date.now()}-${this.number.replace(/\D/g, '')}`
      : null;

    const { uuid, trunkId, extId, bridge } = await placeCall(ari, {
      endpoint: config.trunkEndpoint,
      number: this.number,
      callerId: this.callerId || config.callerId,
      audioHost: config.audioHost,
      audioPort: config.audioPort,
    });
    this.trunkId = trunkId;
    this.extId = extId;
    this.bridge = bridge;

    // Claim the AudioSocket connection Asterisk opened for this call.
    const audioConn = await audioSocketServer.waitForConnection(uuid);
    this.audioConn = audioConn;

    // ---- audio flow counters (logged every 3s for diagnostics) ----
    const stats = { framesIn: 0, peakIn: 0, framesOut: 0, peakOut: 0 };

    // ---- Phone -> Discord ----
    // Upsample 8k mono -> 48k stereo in JS (no FFmpeg, which buffered) and feed
    // the player. Drop frames when the backlog exceeds the cap so playback
    // latency can't accumulate over the call (the old 8s-lag bug).
    const { player, input, overlay } = createPhonePlayback(this.connection);
    this._resources.player = player;
    this._resources.input = input;
    this._resources.overlay = overlay;
    this.playbackOverlay = overlay; // the voice agent mixes its speech in via this
    const upsample = createUpsampler();

    // Live transcription (optional): phone side segmented by VAD here.
    const transcribe = isTranscriptionEnabled();
    const segmenter = transcribe
      ? new Segmenter({
          onSegment: async (pcm8) => {
            const text = await transcribePcm(pcm8, 8000, 1);
            if (text) this._addTranscript(`📞 **${this.number}**: ${text}`);
          },
        })
      : null;
    this._resources.segmenter = segmenter;

    audioConn.on('audio', (pcm8) => {
      stats.framesIn++;
      for (let i = 0; i + 1 < pcm8.length; i += 2) {
        const s = Math.abs(pcm8.readInt16LE(i));
        if (s > stats.peakIn) stats.peakIn = s;
      }
      if (segmenter) segmenter.push(pcm8);
      const backlog = input.readableLength + input.writableLength;
      if (backlog < PLAYBACK_CAP_BYTES) input.write(upsample(pcm8));
      // else drop this 20ms frame to keep latency bounded
    });

    // ---- Discord -> Phone ----
    const mixer = new Mixer();
    // Capture utterances when transcription is on OR a voice agent is listening
    // in this guild (it shares this single receive stream — see voiceAgent.js).
    const wantUtterances = transcribe || this.agentManager?.hasSession(this.guildId);
    const onUtterance = wantUtterances
      ? async (userId, pcm48stereo) => {
          // Forward to the agent first so wake-word commands ("hang up") still
          // work mid-call; the agent does its own transcription.
          this.agentManager?.feedUtterance(this.guildId, userId, pcm48stereo);
          if (transcribe) {
            const text = await transcribePcm(pcm48stereo, 48000, 2);
            if (text) this._addTranscript(`🗣️ <@${userId}>: ${text}`);
          }
        }
      : undefined;
    const stopReceiving = startReceiving(this.connection, mixer, { onUtterance, canSpeak: this.canSpeak });
    const pacer = new Pacer(20, () => {
      const frame = mixer.read20ms();
      stats.framesOut++;
      for (let i = 0; i + 1 < frame.length; i += 2) {
        const s = Math.abs(frame.readInt16LE(i));
        if (s > stats.peakOut) stats.peakOut = s;
      }
      audioConn.writeAudio(frame);
    });
    pacer.start();
    this._resources.pacer = pacer;
    this._resources.stopReceiving = stopReceiving;

    // Peak ranges 0..32767. peakIn>0 => phone audio is reaching the bot;
    // peakOut>0 => Discord speech is being sent to the phone.
    this._resources.stats = setInterval(() => {
      log.info(
        {
          ...stats,
          bufMs: Math.round(((input.readableLength + input.writableLength) / 4 / 48000) * 1000),
          player: player.state.status,
        },
        'audio 3s: framesIn(phone->bot) framesOut(bot->phone) peaks bufMs(playback latency)',
      );
      stats.framesIn = stats.peakIn = stats.framesOut = stats.peakOut = 0;
    }, 3000);

    // Far-end DTMF (e.g. IVR feedback) — just log for now.
    audioConn.on('dtmf', (digit) => log.info({ digit }, 'DTMF from far end'));

    // ---- Recording + logging ----
    if (recordingName) {
      const rec = await startBridgeRecording(ari, bridge.id, recordingName);
      this.recordingName = rec ? recordingName : null;
      // When the WAV is finalized (after the call ends), hand it to the Discord
      // layer to upload. onRecordingReady is set by startCallAndPanel.
      if (this.recordingName) {
        ari.once(`rec:${this.recordingName}`, () => {
          this.onRecordingReady?.(this.recordingName, this.number);
        });
      }
    }
    const { id, startedAt } = logCallStart({
      discordUser: this.requestedBy,
      guildId: this.guildId,
      dialedNumber: this.number,
      recordingPath: this.recordingName ? `data/recordings/${this.recordingName}.wav` : null,
    });
    this.dbId = id;
    this.startedAt = startedAt;

    // ---- Dialing -> Connected: play a random ringtone into Discord while it
    //      rings, then a connected chime + the live audio when the far end answers.
    this.onStatus?.('dialing');
    const stopRingtone = playRingtoneLoop(player, overlay);
    this._resources.stopRingtone = stopRingtone;

    let connected = false;
    const onConnected = () => {
      if (connected) return;
      connected = true;
      stopRingtone();
      playConnectedThenLive(player, input, overlay);
      this.onStatus?.('connected');
    };
    const onState = (state) => { if (state === 'Up') onConnected(); };
    ari.on(`state:${trunkId}`, onState);
    this._resources.offState = () => ari.off(`state:${trunkId}`, onState);
    // Guard against a very fast answer that fired 'Up' before we hooked the event.
    try {
      const ch = await ari.client.channels.get({ channelId: trunkId });
      if (ch.state === 'Up') onConnected();
    } catch { /* channel may already be gone */ }

    // ---- End triggers ----
    ari.once(`end:${trunkId}`, () => this.teardown('remote-hangup'));
    audioConn.once('close', () => this.teardown('audiosocket-closed'));

    log.info({ number: this.number, trunkId, uuid }, 'call session started');
    return this;
  }

  _addTranscript(line) {
    this.onTranscript?.(line); // live posting (set by startCallAndPanel)
  }

  /** The overlay buffer the voice agent mixes its speech into during this call. */
  getPlaybackOverlay() {
    return this.tornDown ? null : this.playbackOverlay;
  }

  async sendDtmf(digits) {
    if (this.tornDown) throw new Error('No active call.');
    await sendDtmf(this.ari, this.trunkId, digits);
    // Audible keypad feedback into the bridge (Discord + far end hear the tone).
    try {
      await playDtmfTones(this.ari, this.bridge.id, digits);
    } catch (err) {
      log.warn({ err: err.message }, 'could not play DTMF tone');
    }
  }

  async teardown(reason = 'hangup') {
    if (this.tornDown) return;
    this.tornDown = true;
    log.info({ reason, number: this.number }, 'tearing down call session');

    const r = this._resources;
    try { clearInterval(r.stats); } catch { /* noop */ }
    try { r.stopRingtone?.(); } catch { /* noop */ }
    try { r.offState?.(); } catch { /* noop */ }
    try { r.pacer?.stop(); } catch { /* noop */ }
    try { r.stopReceiving?.(); } catch { /* noop */ }
    try { r.segmenter?.flush(); } catch { /* noop */ } // capture the final far-end utterance
    // Play a hangup tone in Discord on a real call end; just stop on a failed dial.
    if (reason === 'failed') {
      try { r.player?.stop(true); } catch { /* noop */ }
    } else {
      try { playHangupTone(r.player, r.overlay); } catch { /* noop */ }
    }

    // Always send AudioSocket terminate before closing to avoid the Asterisk
    // externalMedia TCP-drop crash on some builds.
    try { this.audioConn?.terminate(); } catch { /* noop */ }

    if (this.recordingName) {
      try { await stopRecording(this.ari, this.recordingName); } catch (err) { log.warn({ err: err.message }, 'stopRecording failed'); }
    }

    try { await this.ari.client.channels.hangup({ channelId: this.trunkId }); } catch { /* gone */ }
    try { await this.ari.client.channels.hangup({ channelId: this.extId }); } catch { /* gone */ }
    try { await this.bridge?.destroy(); } catch { /* gone */ }

    try {
      logCallEnd({ id: this.dbId, startedAt: this.startedAt, status: reason === 'hangup' ? 'completed' : reason });
    } catch (err) {
      log.warn({ err: err.message }, 'logCallEnd failed');
    }

    // Tell the Discord channel the call ended (skip 'failed' — /dial already
    // reports that). Only meaningful once the call actually started.
    if (reason !== 'failed' && this.notify && this.startedAt) {
      const secs = Math.max(0, Math.round((Date.now() - new Date(this.startedAt).getTime()) / 1000));
      const mmss = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
      const why = reason === 'remote-hangup' ? ' — the other party hung up' : '';
      this.notify(`☎️ Call to **${this.number}** ended${why} (duration ${mmss}).`);
    }

    // Swap the control panel's keypad for a Redial button (set by startCallAndPanel).
    try { this.updatePanel?.(); } catch { /* noop */ }

    this.onEnd?.(this);
  }
}

export class CallManager {
  /**
   * @param {object} deps { ari, audioSocketServer, config }
   */
  constructor(deps) {
    this.ari = deps.ari;
    this.audioSocketServer = deps.audioSocketServer;
    this.config = deps.config;
    this.agentManager = null; // set via setAgentManager once the agent is constructed
    /** @type {Map<string, import('@discordjs/voice').VoiceConnection>} */
    this._connections = new Map();
    /** @type {Map<string, CallSession>} */
    this._sessions = new Map();
  }

  /** Wire in the voice-agent manager (constructed after this one). */
  setAgentManager(agentManager) {
    this.agentManager = agentManager;
  }

  activeCount() {
    return this._sessions.size;
  }

  hasConnection(guildId) {
    return this._connections.has(guildId);
  }

  /** Join (or reuse) a voice connection for the guild. */
  async ensureConnection(voiceChannel) {
    const guildId = voiceChannel.guild.id;
    const existing = this._connections.get(guildId);
    if (existing) return existing;
    const connection = await joinChannel(voiceChannel);
    connection.once('stateChange', () => {});
    this._connections.set(guildId, connection);
    return connection;
  }

  /** Follow the bot to a new channel after a user dragged it there. Keeps the same
   *  VoiceConnection (and its receiver), so the agent keeps hearing wake commands. */
  async followMove(guildId, newChannel) {
    const connection = this._connections.get(guildId);
    if (!connection || !newChannel) return;
    await rejoinChannel(connection, newChannel.id);
  }

  /**
   * Start an outbound call. Caller must have validated the number & permissions.
   * @returns {Promise<CallSession>}
   */
  async dial({ voiceChannel, number, requestedBy, callerId, notify, canSpeak, onStatus }) {
    const guildId = voiceChannel.guild.id;
    if (this._sessions.has(guildId)) throw new Error('A call is already active in this server.');
    if (this.activeCount() >= this.config.maxConcurrentCalls) {
      throw new Error('Maximum concurrent calls reached. Try again later.');
    }
    const connection = await this.ensureConnection(voiceChannel);
    const session = new CallSession(
      { ari: this.ari, audioSocketServer: this.audioSocketServer, connection, config: this.config, agentManager: this.agentManager },
      { number, requestedBy, guildId, callerId, notify, canSpeak, onStatus },
    );
    session.onEnd = () => this._sessions.delete(guildId);
    this._sessions.set(guildId, session);
    try {
      await session.start();
    } catch (err) {
      this._sessions.delete(guildId);
      log.error({ err: err?.message, stack: err?.stack, number }, 'dial failed during setup');
      await session.teardown('failed').catch(() => {});
      throw err;
    }
    return session;
  }

  getSession(guildId) {
    return this._sessions.get(guildId);
  }

  async hangup(guildId) {
    const session = this._sessions.get(guildId);
    if (!session) return false;
    try {
      await session.teardown('hangup');
    } finally {
      // Guarantee the slot frees even if teardown threw, so the next /dial works.
      this._sessions.delete(guildId);
    }
    return true;
  }

  async leave(guildId) {
    await this.hangup(guildId);
    const connection = this._connections.get(guildId);
    if (connection) {
      try { connection.destroy(); } catch { /* noop */ }
      this._connections.delete(guildId);
    }
  }
}
