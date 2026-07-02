import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('dtmf')
  .setDescription('Send touch-tones to the call (for phone menus / IVRs)')
  .addStringOption((o) =>
    o.setName('digits').setDescription('Digits to send, e.g. 1234#').setRequired(true),
  );

export async function execute(interaction, ctx) {
  const session = ctx.manager.getSession(interaction.guildId);
  if (!session) {
    return interaction.reply({ content: 'No active call.', ephemeral: true });
  }
  const digits = interaction.options.getString('digits');
  await interaction.deferReply({ ephemeral: true });
  try {
    await session.sendDtmf(digits);
    await interaction.editReply(`Sent: \`${digits}\``);
  } catch (err) {
    await interaction.editReply(`Failed: ${err.message}`);
  }
}
