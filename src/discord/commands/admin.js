import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { canUse } from '../../access.js';
import { getGrants, addGrant, removeGrant } from '../../store/permissions.js';

// Permission keys whose access can be configured. 'speak' is not a slash command
// — it controls whose voice is bridged from Discord to the phone.
const MANAGED = ['dial', 'hangup', 'dtmf', 'join', 'leave', 'contacts', 'settings', 'speak', 'admin'];
const LABELS = { speak: '🎤 speak (bridge your voice to the phone)' };
const commandChoices = MANAGED.map((c) => ({ name: LABELS[c] || `/${c}`, value: c }));
const cmdOption = (o) =>
  o.setName('command').setDescription('Which command').setRequired(true).addChoices(...commandChoices);

export const data = new SlashCommandBuilder()
  .setName('admin')
  .setDescription('Manage who can use the bot (admin only)')
  .addSubcommand((s) =>
    s
      .setName('grant')
      .setDescription('Grant a user and/or role access to a command')
      .addStringOption(cmdOption)
      .addUserOption((o) => o.setName('user').setDescription('User to grant'))
      .addRoleOption((o) => o.setName('role').setDescription('Role to grant')),
  )
  .addSubcommand((s) =>
    s
      .setName('revoke')
      .setDescription('Revoke a granted user/role from a command')
      .addStringOption(cmdOption)
      .addStringOption((o) =>
        o.setName('entry').setDescription('Start typing a granted user/role…').setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((s) => s.setName('list').setDescription('List who can use a command').addStringOption(cmdOption));

export async function execute(interaction) {
  const guildId = interaction.guildId;
  const sub = interaction.options.getSubcommand();
  const command = interaction.options.getString('command');

  if (sub === 'grant') {
    const user = interaction.options.getUser('user');
    const role = interaction.options.getRole('role');
    if (!user && !role) {
      return interaction.reply({ content: 'Specify a user and/or a role to grant.', ephemeral: true });
    }
    const added = [];
    if (user) {
      addGrant(guildId, command, 'user', user.id);
      added.push(`<@${user.id}>`);
    }
    if (role) {
      addGrant(guildId, command, 'role', role.id);
      added.push(`<@&${role.id}>`);
    }
    return interaction.reply({ content: `✅ Granted \`/${command}\` to ${added.join(' and ')}.`, ephemeral: true });
  }

  if (sub === 'revoke') {
    const [type, id] = (interaction.options.getString('entry') || '').split(':');
    if (!['user', 'role'].includes(type) || !id) {
      return interaction.reply({ content: 'Pick an entry from the suggestions.', ephemeral: true });
    }
    removeGrant(guildId, command, type, id);
    const mention = type === 'user' ? `<@${id}>` : `<@&${id}>`;
    return interaction.reply({ content: `🗑️ Revoked \`/${command}\` from ${mention}.`, ephemeral: true });
  }

  // list
  const { users, roles } = getGrants(guildId, command);
  const embed = new EmbedBuilder()
    .setTitle(`🛡️ /${command} — allowed`)
    .setColor(0xed4245)
    .setDescription(
      (command === 'admin' ? '⚠️ The super-admin always has access.\n\n' : '') +
        `**Users (${users.length}):** ${users.length ? users.map((u) => `<@${u}>`).join(' ') : '_none_'}\n` +
        `**Roles (${roles.length}):** ${roles.length ? roles.map((r) => `<@&${r}>`).join(' ') : '_none_'}`,
    );
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

// Autocomplete the `revoke entry` from the command's CURRENT grants (so you can
// remove any of them, no matter how many).
export async function autocomplete(interaction) {
  if (!canUse(interaction.member, 'admin')) return interaction.respond([]);
  const command = interaction.options.getString('command');
  const focused = (interaction.options.getFocused() || '').toLowerCase();
  if (!command) return interaction.respond([]);

  const { users, roles } = getGrants(interaction.guildId, command);
  const choices = [];
  for (const uid of users) {
    const m = interaction.guild?.members?.cache?.get(uid);
    const name = m ? m.displayName || m.user.username : uid;
    choices.push({ name: `👤 ${name}`.slice(0, 100), value: `user:${uid}` });
  }
  for (const rid of roles) {
    const r = interaction.guild?.roles?.cache?.get(rid);
    choices.push({ name: `🪪 ${r ? r.name : rid}`.slice(0, 100), value: `role:${rid}` });
  }
  await interaction.respond(choices.filter((c) => c.name.toLowerCase().includes(focused)).slice(0, 25));
}
