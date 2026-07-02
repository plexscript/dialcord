import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('leave')
  .setDescription('Hang up any active call and leave the voice channel');

export async function execute(interaction, ctx) {
  await interaction.deferReply({ ephemeral: true });
  ctx.agentManager?.stop(interaction.guildId); // stop the always-on assistant too
  await ctx.manager.leave(interaction.guildId);
  await interaction.editReply('Left the voice channel.');
}
