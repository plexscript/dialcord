// Voice agent: an in-VC conversational assistant. It listens to speech, and when
// a user addresses it by wake word ("Hey Dialcord, …"), it runs a Claude tool-use
// loop, takes the requested bot action, and speaks a short reply back into the
// channel via TTS.
//
// Audio plumbing reuses the call stack:
//   STT in  : startReceiving() -> transcribePcm()           (Discord -> text)
//   TTS out : synthesizeToPcmStream() -> AudioPlayer         (text -> Discord)
//
// Coexistence with calls (Discord allows ONE receive stream per user/connection):
//   - No active call: the agent runs its own startReceiving.
//   - During a call : the agent's own receiver is gated off (canListen=false) and
//     the CallSession forwards utterances here via feedUtterance(). The agent
//     then replies in TEXT only, so it never fights the live call for playback.

import { createAudioPlayer, NoSubscriberBehavior } from '@discordjs/voice';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { canUse } from '../access.js';
import { startReceiving } from '../discord/voice.js';
import { transcribePcm } from '../audio/transcribe.js';
import { isWakeWordEnabled, detectWake } from '../audio/wakeword.js';
import { synthesizeStreaming, synthesizeToPcmStream } from '../audio/tts.js';
import { createSpeechQueue } from '../audio/speechQueue.js';
import { createSentenceSplitter } from './sentenceSplitter.js';
import { createToolServer, MCP_SERVER_NAME, ALLOWED_TOOL_PREFIX } from './sdkTools.js';
import { runLocalTurn } from './localBackend.js';
import { child } from '../util/log.js';

const log = child({ mod: 'agent' });

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const FILLERS = new Set(['hey', 'ok', 'okay', 'hi', 'yo', 'hello']);
// Consonant skeleton — drops vowels so phonetic mis-hearings of an unusual wake
// word still compare ("dialcord"/"dowelcord"/"daochord" -> dlcrd / dwlcrd / dchrd).
const skeleton = (s) => s.toLowerCase().replace(/[^a-z]/g, '').replace(/[aeiou]/g, '');

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Strip leaked meta-text (system reminders, XML/HTML tags) from a finished reply
// so only spoken words reach the channel post.
function sanitizeText(s) {
  return String(s || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\/no_?think\b/gi, ' ') // Qwen3 reasoning control token can leak on odd input
    .replace(/\s+/g, ' ')
    .trim();
}

// Streaming sanitizer: forwards clean text as deltas arrive, dropping
// <system-reminder> blocks (stateful across deltas) and any tags, and holding
// back an incomplete trailing tag until it resolves. Feeds the TTS pipeline.
function createSpeechSanitizer(onText) {
  let buf = '';
  let inReminder = false;
  const TAIL = 24; // > length of '</system-reminder>'
  return {
    push(delta) {
      buf += delta;
      let out = '';
      for (;;) {
        if (inReminder) {
          const close = buf.search(/<\/system-reminder>/i);
          if (close === -1) { buf = buf.length > TAIL ? buf.slice(-TAIL) : buf; break; }
          buf = buf.slice(close).replace(/^<\/system-reminder>/i, '');
          inReminder = false;
          continue;
        }
        const lt = buf.indexOf('<');
        if (lt === -1) { out += buf; buf = ''; break; }
        out += buf.slice(0, lt);
        buf = buf.slice(lt);
        const open = buf.match(/^<\s*system-reminder[^>]*>/i);
        if (open) { inReminder = true; buf = buf.slice(open[0].length); continue; }
        const gt = buf.indexOf('>');
        if (gt === -1) {
          // Incomplete tag at the end — wait, unless it clearly isn't a tag start.
          if (buf.length > 64 && !/^<\s*\/?[a-z!]/i.test(buf)) { out += buf; buf = ''; }
          break;
        }
        buf = buf.slice(gt + 1); // drop the complete tag
      }
      if (out) { out = out.replace(/\/no_?think\b/gi, ''); if (out) onText(out); }
    },
    flush() {
      if (!inReminder && buf) onText(buf.replace(/<[^>]*>/g, ' ').replace(/\/no_?think\b/gi, ''));
      buf = '';
      inReminder = false;
    },
  };
}

// A barge-in "stop" — the only command honored while the agent is mid-reply, so
// "Hey Dialcord, stop" cuts the TTS off. Matches only when the whole command is a
// stop phrase (after dropping a leading "please" / trailing punctuation), so a
// real request like "stop the music" still routes normally once the reply ends.
function isStopCommand(cmd) {
  const c = String(cmd || '').trim().toLowerCase()
    .replace(/^(ok(ay)?|please|just|yo|hey)\s+/g, '')
    .replace(/[\s.!?,]+$/, '');
  return /^(stop( talking| it| now| please| speaking)?|be quiet|quiet|shut up|shush|cancel|enough|that'?s enough|never ?mind|nvm)$/.test(c);
}

function buildSystemPrompt(botName) {
  return [
	`You are ${botName}, a voice assistant living in a Discord voice channel for a phone-dialing bot.`,
    'Users speak to you out loud and your replies are read aloud by text-to-speech.',
    'Keep every reply short, natural, and conversational — one or two sentences. No markdown, no bullet lists, no emoji, no stage directions.',
    'Your tools let you: place calls (by number or saved contact, optionally with a caller ID), redial the last number, hang up, send touch-tones (DTMF), report the current call status and recent call history; manage saved contacts (list, add, update, delete); set the speaker\'s voice-changer effect; and leave the voice channel.',
    'You can also manage the Discord server: send a message to a channel, disconnect/move/mute/deafen a user in voice, kick/ban/timeout members, set nicknames, and add/remove roles. These respect the speaker\'s Discord permissions. Refer to members and channels by the name the user spoke. The mute/deafen/disconnect tools act on ONE named member; to mute, deafen, disconnect, or move EVERYONE in the voice channel at once, use the mass_voice_action tool instead.',
    'When the user asks for an action, use the matching tool, then briefly confirm what happened in plain speech.',
    'If a tool returns an error or says it could not do something, tell the user the SPECIFIC reason it gave (for example that your role is not high enough, that they lack permission, or that the member or channel was not found) — do NOT shorten it to just "I can\'t." Then do not retry.',
    "If the user is just chatting or asking a question, answer briefly without using a tool.",
    'Never spell out a phone number digit-by-digit unless explicitly asked to.',
    'Output ONLY the words to be spoken aloud — never include XML/HTML tags, system reminders, code, JSON, or any meta-commentary in your reply.',
  ].join(' ');
}

class VoiceAgentSession {
  /**
   * @param {object} deps { callManager, connection, guild, voiceChannel, textChannel, config }
   */
  constructor(deps) {
    this.callManager = deps.callManager;
    this.agentManager = deps.agentManager;
    this.connection = deps.connection;
    this.guild = deps.guild;
    this.voiceChannel = deps.voiceChannel;
    this.textChannel = deps.textChannel;
    this.config = deps.config;

    const a = this.config.agent;
    this.model = a.model;
    // Which brain runs the agent: 'claude' (Agent SDK on the host login) or
    // 'local' (a local OpenAI-compatible LLM, e.g. Ollama + Qwen3 — lowest latency).
    this.backend = (a.backend || 'claude').toLowerCase();
    this.localModel = a.localModel || 'qwen3:8b';
    this.localBaseUrl = process.env.LLM_BASE_URL || 'http://127.0.0.1:11434/v1';
    this.localApiKey = process.env.LLM_API_KEY || '';
    // Multi-turn memory for the local backend, keyed by speaker. PER-SPEAKER so
    // one person's "you = <name>" context never bleeds into another's turn (a
    // shared history made it answer the next speaker with the previous speaker's name).
    this.localHistories = new Map(); // userId -> messages[]
    this.botName = a.wakeWord.replace(/\b\w/g, (c) => c.toUpperCase());
    this.system = buildSystemPrompt(this.botName);

    // Match the wake word at the start of an utterance. STT often splits an
    // unusual wake word across tokens ("Dialcord" -> "dial cord"), so allow
    // optional whitespace/punctuation between every letter. A leading
    // "hey/ok/hi" and trailing punctuation are optional too:
    //   "Hey dial cord. call mom" -> "call mom"
    const letters = a.wakeWord.toLowerCase().replace(/[^a-z0-9]/g, '');
    const spaced = [...letters].map((c) => escapeRegExp(c)).join("[\\s.,'_-]*");
    this.wakeRe = new RegExp(`^\\s*(?:hey|ok|okay|hi|yo)?[\\s,]*${spaced}[\\s,.:!?-]*`, 'i');
    // For the fuzzy phonetic fallback (handles Whisper's varying renders of an
    // unusual wake word like "dowel cord" / "dao chord" for "Dialcord").
    this.wakeSkel = skeleton(a.wakeWord);
    this.wakeFuzz = Math.max(1, Math.round(this.wakeSkel.length / 3));

    // The Agent SDK (Claude Code) drives the loop and runs these tools. Auth comes
    // from the host's Claude Code login — no ANTHROPIC_API_KEY needed.
    this.turnCtx = null; // set per turn; read by the MCP tool handlers
    this.toolServer = createToolServer(() => this.turnCtx);
    this.sdkSessionId = null; // resume token -> multi-turn memory across utterances

    this.streamingTts = this.config.agent.streamingTts;
    this.active = null; // the in-flight turn { abort, queue, done } — at most one
    this.stopped = false;
    this._stopReceiving = null;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.player.on('error', (e) => log.warn({ err: e.message }, 'agent player error'));
  }

  start() {
    // Always-on: listen to anyone in the channel (the wake word gates activation;
    // bot ACTIONS like dialing stay permission-gated in the tools). Set
    // AGENT_REQUIRE_PERMISSION to a command name to restrict who can wake it.
    // Never listen while a call owns the receive stream (the call forwards instead).
    const requirePerm = this.config.agent.requirePermission;
    const canListen = (userId) => {
      if (this.callManager.getSession(this.guild.id)) return false;
      const m = this.guild.members.cache.get(userId);
      if (!m) return false;
      return requirePerm ? canUse(m, requirePerm) : true;
    };
    this._stopReceiving = startReceiving(this.connection, null, {
      onUtterance: (userId, pcm) => this.onUtterance(userId, pcm),
      canSpeak: canListen,
      // Wait ~1s of silence before ending an utterance so a pause after the wake
      // word ("Hey Dialcord, … do X") is captured as ONE command, not split.
      silenceMs: 1000,
    });
    log.info({ guild: this.guild.id, channel: this.voiceChannel.id }, 'voice agent listening');
  }

  /** Entry point for one captured utterance (from our receiver, or forwarded from a call). */
  async onUtterance(userId, pcm) {
    const timing = { capture: performance.now() };
    log.info({ user: userId, bytes: pcm?.length || 0, wakeEngine: isWakeWordEnabled() }, 'agent: utterance received');
    let member = this.guild.members.cache.get(userId);
    if (!member) {
      try { member = await this.guild.members.fetch(userId); } catch { /* REST fetch; no privileged intent needed */ }
    }
    if (!member) { log.warn({ user: userId }, 'agent: member not resolved, ignoring'); return; }

    let rawText = '';
    let command;
    if (isWakeWordEnabled()) {
      // Wake-word gate: only transcribe utterances that actually contain "Hey
      // Dialcord" (instant local detection), so we never run Whisper on chatter.
      if (!detectWake(pcm)) return;
      try {
        rawText = (await transcribePcm(pcm, 48000, 2)) || '';
      } catch (e) { log.warn({ err: e.message }, 'agent transcribe failed'); return; }
      timing.transcript = performance.now();
      // Wake confirmed acoustically; strip a leading "hey dialcord" if Whisper
      // wrote it, else use the whole transcript as the command.
      const stripped = this.stripWake(rawText);
      command = stripped !== null ? stripped : rawText.trim();
    } else {
      // Fallback (no wake engine configured): transcribe everything and match the
      // wake word in the transcript.
      try {
        rawText = (await transcribePcm(pcm, 48000, 2)) || '';
      } catch (e) { log.warn({ err: e.message }, 'agent transcribe failed'); return; }
      timing.transcript = performance.now();
      const stripped = this.stripWake(rawText);
      log.info({ user: userId, rawText: rawText || '(empty)', matched: stripped !== null }, 'agent: transcript');
      if (!rawText) return;
      if (stripped === null) return; // not addressed to the agent — ignore
      command = stripped;
    }

    log.info({ user: userId, speaker: member.displayName, command, sttMs: Math.round(timing.transcript - timing.capture) }, 'agent: command');

    // Show the directed command in the channel for visibility.
    this.textChannel?.send(`🎙️ <@${userId}>: ${rawText || '(command)'}`).catch(() => {});

    // One turn at a time. While a reply is in flight we ignore new commands —
    // EXCEPT a bare "stop", which barges in and cuts off the current TTS.
    if (this.active) {
      if (isStopCommand(command)) {
        log.info({ user: userId }, 'agent: stop command — interrupting current reply');
        this._abortActive('user said stop');
      } else {
        log.info({ user: userId }, 'agent: busy with a reply, ignoring this command');
      }
      return;
    }
    this._startTurn(member, command, timing);
  }

  _abortActive(reason) {
    const a = this.active;
    if (!a) return;
    log.info({ reason }, 'agent: turn interrupted');
    try { a.abort.abort(); } catch { /* noop */ }
    try { a.queue.flush(); } catch { /* noop */ }
    // a.done's finally clears this.active.
  }

  /** Kick off one turn: stream the agent reply through the SpeechQueue. */
  _startTurn(member, command, timing) {
    const abort = new AbortController();

    const synthFn = this.streamingTts ? synthesizeStreaming : (t) => synthesizeToPcmStream(t);
    const queue = createSpeechQueue({
      connection: this.connection,
      player: this.player,
      synthFn,
      // During a call, mix the agent's voice on top of the call audio via the
      // call's overlay (so the ringtone/tones keep playing). With no call, the
      // agent plays on its own player.
      getOverlay: () => this.callManager.getSession(this.guild.id)?.getPlaybackOverlay?.() || null,
      signal: abort.signal,
      onFirstAudio: () => { timing.firstAudio = performance.now(); },
      log,
    });

    const done = (async () => {
      try {
        if (!command) {
          this._postReply('Yes? How can I help?');
          queue.enqueue('Yes? How can I help?');
          queue.end();
        } else if (this.backend === 'local') {
          await this._runTurnLocal(command, member, queue, abort, timing);
        } else {
          const res = this._beginQuery(command, member, abort);
          await this._consumeStream(res, queue, abort, timing);
        }
      } catch (e) {
        if (!abort.signal.aborted) {
          log.warn({ err: e.message }, 'agent turn failed');
          try { queue.flush(); } catch { /* noop */ }
          this._postReply('Sorry, something went wrong.');
        }
      } finally {
        await queue.donePromise.catch(() => {});
        timing.done = performance.now();
        this._logTiming(timing, abort.signal.aborted);
        if (this.active && this.active.abort === abort) this.active = null;
      }
    })();

    this.active = { abort, queue, done };
  }

  /** System prompt for one turn, naming the current speaker (so "mute me" / "what's
   *  my name" work and self-targeted actions resolve to them). */
  _systemForTurn(member) {
    const who = member?.displayName || member?.user?.username || 'someone';
    return `${this.system} The person speaking to you right now is "${who}". When they refer to themselves ("me", "myself", "my name", "mute me"), the target is them — pass "me" as the user.`;
  }

  /** Local-LLM turn: stream the reply (think-stripped) into the SpeechQueue. */
  async _runTurnLocal(command, member, queue, abort, timing) {
    this.turnCtx = {
      callManager: this.callManager,
      agentManager: this.agentManager,
      config: this.config,
      guild: this.guild,
      voiceChannel: this.voiceChannel,
      textChannel: this.textChannel,
      member,
    };
    const splitter = createSentenceSplitter({ onSentence: (s) => queue.enqueue(s) });
    const sanitizer = createSpeechSanitizer((clean) => splitter.push(clean));
    let firstToken = false;
    const result = await runLocalTurn({
      baseUrl: this.localBaseUrl,
      apiKey: this.localApiKey,
      model: this.localModel,
      system: this._systemForTurn(member),
      history: this.localHistories.get(member.id) || [],
      command,
      ctx: this.turnCtx,
      signal: abort.signal,
      onDelta: (text) => {
        if (!firstToken) { firstToken = true; timing.firstToken = performance.now(); }
        sanitizer.push(text);
      },
      log,
    });
    sanitizer.flush();
    splitter.flush();
    queue.end();
    this.localHistories.set(member.id, result.history); // carry this speaker's thread forward
    this._postReply(sanitizeText(result.text) || "Sorry, I didn't catch that.");
  }

  /** Consume the SDK stream: text deltas -> sentences -> SpeechQueue; capture session id. */
  async _consumeStream(res, queue, abort, timing) {
    const splitter = createSentenceSplitter({ onSentence: (s) => queue.enqueue(s) });
    const sanitizer = createSpeechSanitizer((clean) => splitter.push(clean));
    let firstToken = false;
    let fullText = '';
    for await (const msg of res) {
      if (abort.signal.aborted) break;
      if (msg.type === 'stream_event') {
        const ev = msg.event;
        const delta = ev?.delta;
        if (ev?.type === 'content_block_delta' && delta?.type === 'text_delta' && delta.text) {
          if (!firstToken) { firstToken = true; timing.firstToken = performance.now(); }
          sanitizer.push(delta.text); // strip leaked tags/reminders before TTS
        }
      } else if (msg.type === 'result') {
        if (msg.session_id) this.sdkSessionId = msg.session_id;
        if (msg.subtype === 'success' && typeof msg.result === 'string') fullText = msg.result;
      }
    }
    // Fallback: if partial streaming yielded nothing but we have a final text.
    if (!firstToken && fullText) sanitizer.push(fullText);
    sanitizer.flush();
    splitter.flush();
    queue.end();
    this._postReply(sanitizeText(fullText) || "Sorry, I didn't catch that.");
  }

  /** Start the SDK query for `command`. Returns the response generator. */
  _beginQuery(command, member, abort) {
    this.turnCtx = {
      callManager: this.callManager,
      agentManager: this.agentManager,
      config: this.config,
      guild: this.guild,
      voiceChannel: this.voiceChannel,
      textChannel: this.textChannel,
      member,
    };
    return query({ prompt: command, options: this._buildOptions(abort, this.sdkSessionId, this._systemForTurn(member)) });
  }

  _buildOptions(abort, resume, system) {
    return {
      model: this.model,
      systemPrompt: system || this.system,
      mcpServers: { [MCP_SERVER_NAME]: this.toolServer },
      strictMcpConfig: true, // ONLY our tools — don't load/connect the host's claude.ai
                             // MCP connectors (Gmail/Calendar/Drive). They add seconds of
                             // per-turn startup latency and leak system-reminders into replies.
      settingSources: [], // don't load project CLAUDE.md / settings — full isolation
      maxTurns: 6,
      includePartialMessages: true, // stream text deltas for low-latency TTS
      thinking: { type: 'disabled' }, // voice replies are short; skip extended thinking
      effort: 'low',
      abortController: abort,
      ...(resume ? { resume } : {}),
      // Allow only our tools; deny built-ins (bash/file/web).
      canUseTool: async (toolName, input) =>
        toolName.startsWith(ALLOWED_TOOL_PREFIX)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Only Dialcord tools are permitted.' },
    };
  }

  _postReply(text) {
    this.textChannel?.send(`🔊 **${this.botName}:** ${text}`).catch(() => {});
  }

  _logTiming(t, aborted) {
    const ms = (a, b) => (a != null && b != null ? Math.round(b - a) : null);
    log.info(
      {
        aborted,
        ms: {
          stt: ms(t.capture, t.transcript),
          ttft: ms(t.transcript, t.firstToken),
          synth: ms(t.firstToken, t.firstAudio),
          firstAudio: ms(t.capture, t.firstAudio),
          total: ms(t.capture, t.done),
        },
      },
      'agent turn timing',
    );
  }

  /** Returns the command after the wake word, '' if only the wake word, or null if not addressed. */
  stripWake(text) {
    // Exact-ish match (handles "dial cord", "dialcord", etc.).
    const m = text.match(this.wakeRe);
    if (m) return text.slice(m[0].length).trim();

    // Fuzzy phonetic fallback: compare the leading 1–3 words (after an optional
    // "hey/ok") to the wake word by consonant skeleton + small edit distance.
    const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    let start = FILLERS.has(words[0]) ? 1 : 0;
    for (let n = 1; n <= 3 && start + n <= words.length; n++) {
      const cand = skeleton(words.slice(start, start + n).join(''));
      if (cand && Math.abs(cand.length - this.wakeSkel.length) <= this.wakeFuzz + 1 &&
          levenshtein(cand, this.wakeSkel) <= this.wakeFuzz) {
        return words.slice(start + n).join(' ').trim();
      }
    }
    return null;
  }

  stop() {
    this.stopped = true;
    try { this._stopReceiving?.(); } catch { /* noop */ }
    if (this.active) this._abortActive('stop');
    try { this.player.stop(true); } catch { /* noop */ }
    log.info({ guild: this.guild.id }, 'voice agent stopped');
  }
}

export class VoiceAgentManager {
  /**
   * @param {object} deps { callManager, config }
   */
  constructor(deps) {
    this.callManager = deps.callManager;
    this.config = deps.config;
    /** @type {Map<string, VoiceAgentSession>} */
    this.sessions = new Map();
  }

  /** Whether the agent is enabled (it runs on the host's Claude Code login). */
  isEnabled() {
    return this.config.agent.enabled;
  }

  hasSession(guildId) {
    return this.sessions.has(guildId);
  }

  /** Join (reusing the guild's voice connection) and start listening. */
  async start({ voiceChannel, textChannel }) {
    const guildId = voiceChannel.guild.id;
    const existing = this.sessions.get(guildId);
    if (existing) return existing;

    const connection = await this.callManager.ensureConnection(voiceChannel);
    const session = new VoiceAgentSession({
      callManager: this.callManager,
      agentManager: this,
      connection,
      guild: voiceChannel.guild,
      voiceChannel,
      textChannel,
      config: this.config,
    });
    session.start();
    this.sessions.set(guildId, session);
    return session;
  }

  stop(guildId) {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    session.stop();
    this.sessions.delete(guildId);
    return true;
  }

  /** Forward an utterance captured by an active CallSession to the agent (if any). */
  feedUtterance(guildId, userId, pcm) {
    const session = this.sessions.get(guildId);
    if (session) session.onUtterance(userId, pcm).catch(() => {});
  }

  /** React to the BOT's own voice-state change: follow when a user drags it to a
   *  new channel (so wake detection keeps working), or stop if it's removed. */
  async handleBotVoiceUpdate(oldState, newState) {
    const guildId = newState.guild.id;
    const session = this.sessions.get(guildId);
    if (!session) return;
    const newChannelId = newState.channelId;
    if (!newChannelId) {
      log.info({ guild: guildId }, 'agent: bot removed from voice, stopping session');
      this.stop(guildId);
      return;
    }
    if (oldState.channelId && oldState.channelId !== newChannelId) {
      const newChannel = newState.channel;
      log.info({ guild: guildId, from: oldState.channelId, to: newChannelId }, 'agent: bot moved channels — following');
      try {
        await this.callManager.followMove(guildId, newChannel);
        if (newChannel) session.voiceChannel = newChannel; // tools/context target the new channel
      } catch (e) {
        log.warn({ err: e.message }, 'agent: failed to follow channel move');
      }
    }
  }

  stopAll() {
    for (const guildId of [...this.sessions.keys()]) this.stop(guildId);
  }
}
