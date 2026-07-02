import { SlashCommandBuilder } from 'discord.js';

export const data = new SlashCommandBuilder()
  .setName('join')
  .setDescription('Have the bot join your current voice channel');

export async function execute(interaction, ctx) {
  const channel = interaction.member?.voice?.channel;
  if (!channel) {
    return interaction.reply({ content: 'Join a voice channel first.', ephemeral: true });
  }
  await interaction.deferReply({ ephemeral: true });
  await ctx.manager.ensureConnection(channel);

  // The voice assistant listens automatically while the bot is in a channel.
  let note = '';
  if (ctx.agentManager?.isEnabled()) {
    try {
      await ctx.agentManager.start({ voiceChannel: channel, textChannel: interaction.channel });
      const name = ctx.config.agent.wakeWord;
      note = ` 🤖 The assistant is listening — say _"Hey ${name}, …"_.`;
    } catch { /* agent is best-effort */ }
  }
  await interaction.editReply(`Joined **${channel.name}**.${note}`);
}
