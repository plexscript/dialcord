import { SlashCommandBuilder } from 'discord.js';
import { normalizeNumber, isPrefixAllowed } from '../../util/number.js';
import { startCallAndPanel } from '../calls.js';

export const data = new SlashCommandBuilder()
  .setName('dial')
  .setDescription('Dial a phone number and bridge it to this voice channel')
  .addStringOption((o) =>
    o.setName('number').setDescription('Number in E.164, e.g. +13105551234').setRequired(true),
  )
  .addStringOption((o) =>
    o
      .setName('callerid')
      .setDescription('Caller ID to present, E.164 (provider may override). Defaults to CALLER_ID.')
      .setRequired(false),
  );

export async function execute(interaction, ctx) {
  const channel = interaction.member?.voice?.channel;
  if (!channel) {
    return interaction.reply({ content: 'Join a voice channel first (or use /join).', ephemeral: true });
  }

  let number;
  try {
    number = normalizeNumber(interaction.options.getString('number'));
  } catch (err) {
    return interaction.reply({ content: err.message, ephemeral: true });
  }
  if (!isPrefixAllowed(number, ctx.config.allowedDialPrefixes)) {
    return interaction.reply({ content: 'That destination is not allowed by policy.', ephemeral: true });
  }

  // Optional per-call caller ID. Normalized like a dial number; the trunk sends
  // digits without a leading '+'.
  let callerId;
  const callerIdRaw = interaction.options.getString('callerid');
  if (callerIdRaw) {
    try {
      callerId = normalizeNumber(callerIdRaw).replace(/^\+/, '');
    } catch (err) {
      return interaction.reply({ content: `Invalid caller ID: ${err.message}`, ephemeral: true });
    }
  }

  // Ephemeral so the keypad + live status panel is private to the dialer. The
  // panel IS this reply (startCallAndPanel drives it via editReply).
  await interaction.deferReply({ ephemeral: true });
  try {
    await startCallAndPanel(interaction, ctx, { number, callerId });
  } catch (err) {
    await interaction.editReply({ content: `❌ Failed to dial: ${err.message}`, components: [] }).catch(() => {});
  }
}
