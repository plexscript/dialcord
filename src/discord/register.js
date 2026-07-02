// Register slash commands. Run once after changing commands:  npm run register
//
// With DISCORD_GUILD_ID set, commands register to that guild instantly (best for
// dev). Without it, they register globally (can take up to ~1h to appear).

import 'dotenv/config';
import { REST, Routes } from 'discord.js';
import { commands } from './commands/index.js';
import { log } from '../util/log.js';

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.DISCORD_CLIENT_ID;
const guildId = process.env.DISCORD_GUILD_ID;

if (!token || !clientId) {
  log.error('DISCORD_TOKEN and DISCORD_CLIENT_ID are required in .env');
  process.exit(1);
}

const body = commands.map((c) => c.data.toJSON());
const rest = new REST({ version: '10' }).setToken(token);

const route = guildId
  ? Routes.applicationGuildCommands(clientId, guildId)
  : Routes.applicationCommands(clientId);

try {
  await rest.put(route, { body });
  log.info({ count: body.length, scope: guildId ? `guild ${guildId}` : 'global' }, 'slash commands registered');
} catch (err) {
  log.error({ err: err?.message }, 'failed to register commands');
  process.exit(1);
}
