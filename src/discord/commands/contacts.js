import { SlashCommandBuilder } from 'discord.js';
import { buildContactsView } from '../contacts.js';

export const data = new SlashCommandBuilder()
  .setName('contacts')
  .setDescription('View and manage saved contacts');

export async function execute(interaction) {
  // Non-ephemeral so the Add Contact modal can refresh this message in place.
  await interaction.reply(buildContactsView(interaction.guildId));
}
