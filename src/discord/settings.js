// /settings UI: a private (ephemeral) per-user panel. Currently a Voice Changer
// preset picker; structured so more settings sections can be added later.

import { EmbedBuilder, ActionRowBuilder, StringSelectMenuBuilder } from 'discord.js';
import { getVoicePreset, setVoicePreset } from '../store/settings.js';
import { VOICE_PRESETS } from '../audio/voicefx.js';
import { canUse } from '../access.js';

/** Build the (ephemeral) settings message for a specific user. */
export function buildSettingsView(userId) {
  const preset = getVoicePreset(userId);
  const current = VOICE_PRESETS[preset] || VOICE_PRESETS.none;

  const embed = new EmbedBuilder()
    .setTitle('⚙️ Your Settings')
    .setColor(0x5865f2)
    .addFields({ name: '🎙️ Voice Changer', value: `${current.emoji} **${current.label}**` })
    .setFooter({ text: 'Only you can see this. Your voice changer applies to your mic on calls.' });

  const menu = new StringSelectMenuBuilder()
    .setCustomId('settings:voice')
    .setPlaceholder('🎙️ Voice Changer — pick a preset…')
    .addOptions(
      Object.entries(VOICE_PRESETS).map(([key, p]) => ({
        label: p.label,
        value: key,
        emoji: p.emoji,
        default: key === preset,
      })),
    );

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
}

/** Handle the settings select-menu interaction. */
export async function handleSettingsInteraction(interaction) {
  if (interaction.isStringSelectMenu() && interaction.customId === 'settings:voice') {
    if (!canUse(interaction.member, 'settings')) {
      return interaction.reply({ content: `You don't have permission to change settings.`, ephemeral: true });
    }
    const preset = interaction.values[0];
    if (!VOICE_PRESETS[preset]) {
      return interaction.reply({ content: 'Unknown preset.', ephemeral: true });
    }
    setVoicePreset(interaction.user.id, preset);
    await interaction.update(buildSettingsView(interaction.user.id));
  }
}
