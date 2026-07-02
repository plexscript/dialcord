// Interactive call UI: a control panel posted when a call starts (DTMF keypad +
// Hang Up), which swaps to a Redial button when the call ends. Also the button
// interaction handler.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import { canUse } from '../access.js';
import { isTranscriptionEnabled } from '../audio/transcribe.js';
import { child } from '../util/log.js';

const log = child({ mod: 'calls' });

// Posts a running call transcript by editing one message, rolling over near
// Discord's 2000-char limit. Edits are serialized to avoid races.
class TranscriptPoster {
  constructor(channel) {
    this.channel = channel;
    this.msg = null;
    this.body = '';
    this._chain = Promise.resolve();
  }

  add(line) {
    this._chain = this._chain.then(() => this._add(line)).catch(() => {});
    return this._chain;
  }

  async _add(line) {
    const HEADER = '📝 **Live transcript**';
    const next = this.body ? `${this.body}\n${line}` : line;
    if (!this.msg || HEADER.length + 1 + next.length > 1950) {
      this.body = line;
      this.msg = await this.channel.send(`${HEADER}\n${this.body}`).catch(() => null);
    } else {
      this.body = next;
      await this.msg.edit(`${HEADER}\n${this.body}`).catch(() => {});
    }
  }
}

const RECORDINGS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/recordings');
const UPLOAD_LIMIT = 24 * 1024 * 1024; // ~24MB, just under Discord's default 25MB

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll until the file exists and its size stops growing (Asterisk finished it).
async function waitForStableFile(p, tries = 20, intervalMs = 250) {
  let last = -1;
  for (let i = 0; i < tries; i++) {
    try {
      const { size } = fs.statSync(p);
      if (size > 0 && size === last) return p;
      last = size;
    } catch { /* not there yet */ }
    await sleep(intervalMs);
  }
  return fs.existsSync(p) && fs.statSync(p).size > 0 ? p : null;
}

// Transcode the 8kHz WAV to a small Opus/OGG (plays inline in Discord).
function transcodeToOpus(input, output) {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath, ['-y', '-loglevel', 'error', '-i', input, '-c:a', 'libopus', '-b:a', '24k', output], {
      stdio: 'ignore',
    });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
}

/**
 * Upload a finished call recording to the channel. Transcodes WAV -> Opus to
 * keep it small; falls back to the WAV, and to a note if it's still too big.
 */
export async function uploadRecording(channel, name, number) {
  const wav = path.join(RECORDINGS_DIR, `${name}.wav`);
  const ready = await waitForStableFile(wav);
  if (!ready) return; // nothing usable was recorded

  const ogg = path.join(RECORDINGS_DIR, `${name}.ogg`);
  let uploadPath = wav;
  let ext = 'wav';
  try {
    await transcodeToOpus(wav, ogg);
    uploadPath = ogg;
    ext = 'ogg';
  } catch (err) {
    log.warn({ err: err.message }, 'recording transcode failed; uploading raw WAV');
  }

  try {
    const size = fs.statSync(uploadPath).size;
    if (size > UPLOAD_LIMIT) {
      await channel.send(
        `🎙️ Recording for **${number}** is ${(size / 1048576).toFixed(1)} MB — too large to attach. Saved on the server at \`data/recordings/${name}.wav\`.`,
      );
    } else {
      const file = new AttachmentBuilder(uploadPath, { name: `call-${String(number).replace(/\D/g, '')}.${ext}` });
      await channel.send({ content: `🎙️ Recording — call with **${number}**`, files: [file] });
    }
  } catch (err) {
    log.warn({ err: err.message }, 'recording upload failed');
  } finally {
    if (uploadPath === ogg) fs.unlink(ogg, () => {}); // keep the WAV archive, drop the temp transcode
  }
}

const KEYPAD = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['*', '0', '#'],
];

/** Build the in-call control panel: DTMF keypad rows + a Hang Up row. */
export function buildCallControls() {
  const rows = KEYPAD.map((r) =>
    new ActionRowBuilder().addComponents(
      r.map((d) =>
        new ButtonBuilder().setCustomId(`dtmf:${d}`).setLabel(d).setStyle(ButtonStyle.Secondary),
      ),
    ),
  );
  rows.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('hangup').setLabel('Hang Up').setEmoji('📞').setStyle(ButtonStyle.Danger),
    ),
  );
  return rows;
}

/** Build the post-call panel: a single Redial button (carries number + caller ID). */
export function buildEndedControls(number, callerId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`redial:${number}:${callerId || ''}`)
        .setLabel(`Redial ${number}`)
        .setEmoji('🔁')
        .setStyle(ButtonStyle.Success),
    ),
  ];
}

/**
 * Start a call and drive the ephemeral status/keypad panel. The caller MUST have
 * already acknowledged the interaction with deferReply({ephemeral:true}) (commands
 * /selects) or deferUpdate() (the redial button) so editReply edits the (private)
 * panel reliably across all interaction types.
 */
export async function startCallAndPanel(interaction, ctx, { number, callerId }) {
  const channel = interaction.member.voice.channel;
  const notify = (msg) => interaction.channel?.send(msg).catch(() => {});
  // Only bridge the voice of members granted the 'speak' permission.
  const canSpeak = (userId) => {
    const m = interaction.guild?.members?.cache?.get(userId);
    return m ? canUse(m, 'speak') : false;
  };

  // All panel updates go through interaction.editReply (edits the @original
  // ephemeral response) — reliable from commands, buttons, and selects.
  const setPanel = (content, components) => interaction.editReply({ content, components }).catch(() => {});
  await setPanel(`📡 **Connecting** to **${number}**…`, buildCallControls());

  const onStatus = (state) => {
    const content =
      state === 'connected'
        ? `🟢 **Connected** — in call with **${number}**`
        : `📞 **Dialing ${number}**… (ringing)`;
    setPanel(content, buildCallControls());
  };

  // Make sure the always-on assistant is listening before the call starts, so it
  // captures forwarded utterances during the call (and keeps listening after).
  if (ctx.agentManager?.isEnabled()) {
    await ctx.agentManager.start({ voiceChannel: channel, textChannel: interaction.channel }).catch(() => {});
  }

  let session;
  try {
    session = await ctx.manager.dial({
      voiceChannel: channel,
      number,
      requestedBy: interaction.user.id,
      callerId,
      notify,
      canSpeak,
      onStatus,
    });
  } catch (err) {
    // Show the failure, but keep a Redial button so it always remains available.
    await setPanel(`❌ Failed to call **${number}**: ${err.message}`, buildEndedControls(number, callerId));
    throw err;
  }

  // Called by CallSession.teardown() when the call ends -> swap to Redial.
  session.updatePanel = () =>
    setPanel(`☎️ Call with **${number}** ended.`, buildEndedControls(number, callerId));
  // Upload the recording to this channel once it's finalized after the call.
  session.onRecordingReady = (name, num) => uploadRecording(interaction.channel, name, num);
  // Stream a live transcript into this channel (if enabled).
  if (isTranscriptionEnabled()) {
    const poster = new TranscriptPoster(interaction.channel);
    session.onTranscript = (line) => poster.add(line);
  }
  if (session.tornDown) session.updatePanel(); // ended before the panel was posted
  return session;
}

/** Handle a button click from a control panel. */
export async function handleButton(interaction, ctx) {
  const parts = interaction.customId.split(':');
  const action = parts[0];
  if (!['dtmf', 'hangup', 'redial'].includes(action)) return;

  // Map the button to the command permission it requires.
  const cmd = action === 'redial' ? 'dial' : action;
  if (!canUse(interaction.member, cmd)) {
    return interaction.reply({ content: `You don't have permission to use that.`, ephemeral: true });
  }
  const guildId = interaction.guildId;

  if (action === 'dtmf') {
    const digit = parts.slice(1).join(':'); // preserves '*' / '#'
    const session = ctx.manager.getSession(guildId);
    if (!session) return interaction.reply({ content: 'No active call.', ephemeral: true });
    await interaction.deferUpdate();
    try {
      await session.sendDtmf(digit);
    } catch (err) {
      await interaction.followUp({ content: `DTMF failed: ${err.message}`, ephemeral: true });
    }
    return;
  }

  if (action === 'hangup') {
    await interaction.deferUpdate();
    await ctx.manager.hangup(guildId);
    return;
  }

  if (action === 'redial') {
    const number = parts[1];
    const callerId = parts[2] || undefined;
    if (!number) return interaction.reply({ content: 'Nothing to redial.', ephemeral: true });
    const channel = interaction.member?.voice?.channel;
    if (!channel) {
      return interaction.reply({ content: 'Join a voice channel first, then tap Redial.', ephemeral: true });
    }
    await interaction.deferUpdate(); // editReply (in startCallAndPanel) edits this ephemeral message
    try {
      await startCallAndPanel(interaction, ctx, { number, callerId });
    } catch (err) {
      log.warn({ err: err.message }, 'redial failed');
      await interaction.editReply({ content: `❌ Failed to redial: ${err.message}`, components: [] }).catch(() => {});
    }
  }
}
