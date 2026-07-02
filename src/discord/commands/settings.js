import { SlashCommandBuilder } from 'discord.js';
import { buildSettingsView } from '../settings.js';

export const data = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Your personal settings (voice changer, etc.)');

export async function execute(interaction) {
  // Ephemeral so the panel is unique/private to each user.
  await interaction.reply({ ...buildSettingsView(interaction.user.id), ephemeral: true });
}
