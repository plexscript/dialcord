import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('hangup')
  .setDescription('End the active call');

export async function execute(interaction, ctx) {
  await interaction.deferReply({ ephemeral: true });
  const ended = await ctx.manager.hangup(interaction.guildId);
  await interaction.editReply(ended ? '☎️ Call ended.' : 'No active call.');
}
