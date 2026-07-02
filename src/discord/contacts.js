// /contacts UI: list view with Add (modal), Call (dropdown), and a Manage mode
// with Edit (pre-filled modal) and Delete dropdowns.

import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
} from 'discord.js';
import { canUse } from '../access.js';
import { listContacts, getContact, addContact, updateContact, deleteContact } from '../store/contacts.js';
import { normalizeNumber } from '../util/number.js';
import { startCallAndPanel } from './calls.js';
import { child } from '../util/log.js';

const log = child({ mod: 'contacts' });

function contactsEmbed(contacts) {
  const embed = new EmbedBuilder().setTitle('📇 Contacts').setColor(0x5865f2);
  if (contacts.length === 0) {
    embed.setDescription('_No contacts yet._ Click **Add Contact** to create one.');
  } else {
    embed.setDescription(contacts.map((c) => `**${c.name}** — \`${c.number}\``).join('\n'));
    embed.setFooter({ text: `${contacts.length} contact${contacts.length === 1 ? '' : 's'}` });
  }
  return embed;
}

const contactOptions = (contacts) =>
  contacts.slice(0, 25).map((c) => ({ label: c.name.slice(0, 100), description: c.number.slice(0, 100), value: String(c.id) }));

/** Build the contacts message. `manage` shows Edit/Delete instead of Call. */
export function buildContactsView(guildId, { manage = false } = {}) {
  const contacts = listContacts(guildId);
  const embed = contactsEmbed(contacts);
  const rows = [];

  if (manage && contacts.length) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('contacts:edit').setPlaceholder('✏️ Edit a contact…').addOptions(contactOptions(contacts)),
      ),
    );
    rows.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('contacts:delete').setPlaceholder('🗑️ Remove a contact…').addOptions(contactOptions(contacts)),
      ),
    );
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('contacts:back').setLabel('Back').setEmoji('⬅️').setStyle(ButtonStyle.Secondary),
      ),
    );
    return { embeds: [embed], components: rows };
  }

  // Default view (also used when there's nothing left to manage).
  if (contacts.length) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId('contacts:call').setPlaceholder('📞 Call a contact…').addOptions(contactOptions(contacts)),
      ),
    );
  }
  const buttons = [new ButtonBuilder().setCustomId('contacts:add').setLabel('Add Contact').setEmoji('➕').setStyle(ButtonStyle.Success)];
  if (contacts.length) {
    buttons.push(new ButtonBuilder().setCustomId('contacts:manage').setLabel('Manage').setEmoji('✏️').setStyle(ButtonStyle.Secondary));
  }
  rows.push(new ActionRowBuilder().addComponents(buttons));
  return { embeds: [embed], components: rows };
}

function buildContactModal({ id, name = '', number = '' } = {}) {
  return new ModalBuilder()
    .setCustomId(id ? `contacts:editmodal:${id}` : 'contacts:addmodal')
    .setTitle(id ? 'Edit Contact' : 'Add Contact')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('name').setLabel('Name').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(80).setValue(name),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('number')
          .setLabel('Number (E.164, e.g. +13105551234)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(20)
          .setValue(number),
      ),
    );
}

async function refresh(interaction, view) {
  if (interaction.isFromMessage?.()) await interaction.update(view);
  else await interaction.reply(view);
}

/** Route a contacts button / select / modal interaction. */
export async function handleContactsInteraction(interaction, ctx) {
  const parts = interaction.customId.split(':');
  const action = parts[1];
  const guildId = interaction.guildId;
  // Calling a contact needs 'dial'; managing contacts needs 'contacts'.
  const cmd = action === 'call' ? 'dial' : 'contacts';
  if (!canUse(interaction.member, cmd)) {
    return interaction.reply({ content: `You don't have permission to do that.`, ephemeral: true });
  }

  // Open the add-contact modal.
  if (interaction.isButton() && action === 'add') {
    return interaction.showModal(buildContactModal());
  }

  // Toggle manage / back views.
  if (interaction.isButton() && action === 'manage') return interaction.update(buildContactsView(guildId, { manage: true }));
  if (interaction.isButton() && action === 'back') return interaction.update(buildContactsView(guildId));

  // Open a pre-filled edit modal for the selected contact.
  if (interaction.isStringSelectMenu() && action === 'edit') {
    const contact = getContact(Number(interaction.values[0]), guildId);
    if (!contact) return interaction.reply({ content: 'Contact not found.', ephemeral: true });
    return interaction.showModal(buildContactModal(contact));
  }

  // Delete the selected contact.
  if (interaction.isStringSelectMenu() && action === 'delete') {
    const contact = getContact(Number(interaction.values[0]), guildId);
    if (contact) deleteContact(contact.id, guildId);
    const remaining = listContacts(guildId).length;
    await interaction.update(buildContactsView(guildId, { manage: remaining > 0 }));
    return interaction.followUp({ content: contact ? `🗑️ Removed **${contact.name}**.` : 'Already gone.', ephemeral: true });
  }

  // Save an added or edited contact.
  if (interaction.isModalSubmit() && (action === 'addmodal' || action === 'editmodal')) {
    const name = interaction.fields.getTextInputValue('name').trim();
    let number;
    try {
      number = normalizeNumber(interaction.fields.getTextInputValue('number'));
    } catch (err) {
      return interaction.reply({ content: `Invalid number: ${err.message}`, ephemeral: true });
    }
    let label;
    if (action === 'editmodal') {
      updateContact({ id: Number(parts[2]), guildId, name, number });
      label = `✏️ Updated **${name}** — \`${number}\``;
    } else {
      addContact({ guildId, name, number, createdBy: interaction.user.id });
      label = `✅ Added **${name}** — \`${number}\``;
    }
    try {
      await refresh(interaction, buildContactsView(guildId, { manage: action === 'editmodal' }));
      await interaction.followUp({ content: label, ephemeral: true });
    } catch (err) {
      log.warn({ err: err.message }, 'failed to refresh contacts view');
      await interaction.reply({ content: label, ephemeral: true }).catch(() => {});
    }
    return;
  }

  // Dial a selected contact.
  if (interaction.isStringSelectMenu() && action === 'call') {
    const contact = getContact(Number(interaction.values[0]), guildId);
    if (!contact) return interaction.reply({ content: 'Contact not found.', ephemeral: true });
    const channel = interaction.member?.voice?.channel;
    if (!channel) return interaction.reply({ content: 'Join a voice channel first, then pick a contact.', ephemeral: true });
    await interaction.deferReply({ ephemeral: true }); // the panel is this ephemeral reply
    try {
      await startCallAndPanel(interaction, ctx, { number: contact.number });
    } catch (err) {
      await interaction.editReply({ content: `❌ Failed to dial: ${err.message}`, components: [] }).catch(() => {});
    }
  }
}
