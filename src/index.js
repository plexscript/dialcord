import 'dotenv/config';
// An empty-but-set ANTHROPIC_API_KEY would shadow the host's Claude Code login
// and break the voice agent's subscription auth — drop it so the SDK falls back
// to the logged-in session.
if (process.env.ANTHROPIC_API_KEY === '') delete process.env.ANTHROPIC_API_KEY;
import { generateDependencyReport } from '@discordjs/voice';
import { Events } from 'discord.js';
import { createClient } from './discord/client.js';
import { commandMap } from './discord/commands/index.js';
import { handleButton } from './discord/calls.js';
import { handleContactsInteraction } from './discord/contacts.js';
import { handleSettingsInteraction } from './discord/settings.js';
import { canUse } from './access.js';
import { hasAnyGrants, setGrants } from './store/permissions.js';
import { recordAudit } from './store/audit.js';
import { Ari } from './asterisk/ari.js';
import { AudioSocketServer } from './audiosocket/server.js';
import { CallManager } from './bridge/callSession.js';
import { VoiceAgentManager } from './agent/voiceAgent.js';
import { isWakeWordEnabled, releaseWakeWord } from './audio/wakeword.js';
import { allowedUserIds, allowedRoleIds } from '../config/permissions.js';
import { log } from './util/log.js';

// Keep the bot alive and LOG any stray error instead of dying silently (a blank
// crash usually means an unhandled rejection or a native-module fault).
process.on('uncaughtException', (err) => {
  log.error({ err: err?.stack || err?.message || String(err) }, 'uncaughtException — staying up');
});
process.on('unhandledRejection', (reason) => {
  log.error({ err: reason?.stack || reason?.message || String(reason) }, 'unhandledRejection — staying up');
});

function buildConfig() {
  const parseList = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    trunkEndpoint: process.env.TRUNK_ENDPOINT || 'narayana',
    callerId: process.env.CALLER_ID || '',
    audioHost: process.env.AUDIOSOCKET_HOST || '127.0.0.1',
    audioPort: Number(process.env.AUDIOSOCKET_PORT || 9092),
    maxConcurrentCalls: Number(process.env.MAX_CONCURRENT_CALLS || 1),
    recordingEnabled: (process.env.RECORDING_ENABLED || 'true') === 'true',
    allowedDialPrefixes: parseList(process.env.ALLOWED_DIAL_PREFIXES),
    agent: {
      enabled: (process.env.AGENT_ENABLED || 'true') === 'true',
      wakeWord: (process.env.AGENT_WAKE_WORD || 'Dialcord').trim(),
      // 'claude' = Claude Agent SDK (subscription); 'local' = a local OpenAI-
      // compatible LLM (e.g. Ollama + Qwen3) for the lowest latency.
      backend: (process.env.AGENT_BACKEND || 'claude').toLowerCase(),
      model: process.env.AGENT_MODEL || 'claude-haiku-4-5',
      localModel: process.env.LLM_MODEL || 'qwen3:8b',
      // Who may wake the agent: empty = anyone in the channel (default; the wake
      // word gates activation and tool actions stay permission-gated). Set to a
      // permission/command name (e.g. 'agent') to restrict.
      requirePermission: process.env.AGENT_REQUIRE_PERMISSION || '',
      // Stream replies through Chatterbox's /tts streaming endpoint. Default off:
      // the buffered /audio/speech path (finite streams) makes the AudioPlayer end
      // cleanly; the live-streaming path can leave the player buffering. Still
      // pipelined per sentence either way (synth N+1 overlaps playback of N).
      streamingTts: (process.env.AGENT_STREAMING_TTS || 'false') === 'true',
      // Soft audio "ping" when the wake word is heard (feedback while it processes).
      wakePing: (process.env.AGENT_WAKE_PING || 'true') === 'true',
    },
  };
}

// Summarize an interaction into an audit entry (command + options, button id,
// select values, or modal field values).
function auditInteraction(interaction) {
  const base = {
    guildId: interaction.guildId,
    userId: interaction.user?.id,
    username: interaction.user?.username,
  };

  if (interaction.isChatInputCommand()) {
    const parts = [];
    const sub = interaction.options.getSubcommand(false);
    if (sub) parts.push(sub);
    const flatten = (opts) => {
      for (const o of opts) {
        if (o.options) flatten(o.options);
        else if (o.value !== undefined) parts.push(`${o.name}=${o.value}`);
      }
    };
    flatten(interaction.options.data);
    recordAudit({ ...base, action: `/${interaction.commandName}`, detail: parts.join(' ') });
  } else if (interaction.isButton()) {
    recordAudit({ ...base, action: 'button', detail: interaction.customId });
  } else if (interaction.isAnySelectMenu?.()) {
    recordAudit({ ...base, action: 'select', detail: `${interaction.customId} -> ${(interaction.values || []).join(', ')}` });
  } else if (interaction.isModalSubmit()) {
    const fields = interaction.fields?.fields
      ? [...interaction.fields.fields.values()].map((f) => `${f.customId}=${f.value}`).join(' ')
      : '';
    recordAudit({ ...base, action: 'modal', detail: `${interaction.customId} ${fields}`.trim() });
  }
}

async function main() {
  log.info('\n' + generateDependencyReport());

  const config = buildConfig();

  // One-time migration: seed the legacy ALLOWED_* env list into the per-command
  // permission DB for the configured guild. After this, /admin owns permissions.
  const seedGuild = process.env.DISCORD_GUILD_ID;
  if (seedGuild && !hasAnyGrants() && (allowedUserIds.length || allowedRoleIds.length)) {
    for (const cmd of ['dial', 'hangup', 'dtmf', 'join', 'leave', 'contacts', 'settings', 'speak', 'agent']) {
      if (allowedUserIds.length) setGrants(seedGuild, cmd, 'user', allowedUserIds);
      if (allowedRoleIds.length) setGrants(seedGuild, cmd, 'role', allowedRoleIds);
    }
    log.info({ guild: seedGuild }, 'seeded per-command permissions from legacy ALLOWED_* env');
  }

  // AudioSocket TCP server (Asterisk connects out to it).
  const audioSocketServer = new AudioSocketServer({ host: config.audioHost, port: config.audioPort });
  await audioSocketServer.listen();

  // ARI connection + Stasis app.
  const ari = await Ari.connect({
    url: process.env.ARI_URL || 'http://127.0.0.1:8088',
    username: process.env.ARI_USERNAME || 'bridgebot',
    password: process.env.ARI_PASSWORD || '',
    app: process.env.ARI_APP || 'bridgebot',
  });

  const manager = new CallManager({ ari, audioSocketServer, config });

  // Voice agent (optional): runs on the host's Claude Code login (no API key),
  // plus STT (transcribe) and TTS. Toggle with AGENT_ENABLED.
  const agentManager = new VoiceAgentManager({ callManager: manager, config });
  manager.setAgentManager(agentManager); // so live calls forward utterances to the agent
  if (agentManager.isEnabled()) {
    const local = config.agent.backend === 'local';
    log.info(
      {
        backend: config.agent.backend,
        model: local ? config.agent.localModel : config.agent.model,
        wake: config.agent.wakeWord,
        wakeEngine: isWakeWordEnabled() ? 'porcupine' : 'transcript-match',
      },
      `voice agent enabled (${local ? 'local LLM' : 'Claude Code auth'}) — always-on listening`,
    );
  } else {
    log.info('voice agent disabled (AGENT_ENABLED=false)');
  }

  const ctx = { manager, agentManager, config };

  // Discord.
  const client = createClient();
  client.once(Events.ClientReady, (c) => log.info({ tag: c.user.tag }, 'Discord ready'));

  // Follow the bot when a user drags it to another voice channel (otherwise the
  // voice connection is left pointing at the old channel and wake detection dies).
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    if (newState.id !== client.user?.id) return; // only the bot's own moves
    agentManager.handleBotVoiceUpdate(oldState, newState).catch((err) =>
      log.warn({ err: err?.message }, 'bot voice-state follow failed'));
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      // Audit what the user did (best-effort; never blocks the action).
      try { if (!interaction.isAutocomplete()) auditInteraction(interaction); } catch { /* noop */ }

      if (interaction.isAutocomplete()) {
        const command = commandMap.get(interaction.commandName);
        if (command?.autocomplete) await command.autocomplete(interaction);
      } else if (interaction.isChatInputCommand()) {
        const command = commandMap.get(interaction.commandName);
        if (!command) return;
        if (!canUse(interaction.member, interaction.commandName)) {
          return interaction.reply({
            content: `You don't have permission to use \`/${interaction.commandName}\`.`,
            ephemeral: true,
          });
        }
        await command.execute(interaction, ctx);
      } else if (interaction.customId?.startsWith('contacts:')) {
        await handleContactsInteraction(interaction, ctx);
      } else if (interaction.customId?.startsWith('settings:')) {
        await handleSettingsInteraction(interaction);
      } else if (interaction.isButton()) {
        await handleButton(interaction, ctx);
      }
    } catch (err) {
      const label = interaction.isButton?.() ? interaction.customId : interaction.commandName;
      log.error({ err: err?.message, label }, 'interaction error');
      if (interaction.isAutocomplete?.()) return; // can't reply to autocomplete
      const msg = { content: `Error: ${err.message}`, ephemeral: true };
      if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    }
  });

  await client.login(process.env.DISCORD_TOKEN);

  // Graceful shutdown.
  const shutdown = async (sig) => {
    log.info({ sig }, 'shutting down');
    agentManager.stopAll();
    releaseWakeWord();
    for (const guildId of [...manager._sessions.keys()]) {
      await manager.hangup(guildId).catch(() => {});
    }
    audioSocketServer.close();
    await client.destroy();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error({ err: err?.stack || err?.message || err }, 'fatal startup error');
  process.exit(1);
});
