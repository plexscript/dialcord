import { Client, GatewayIntentBits } from 'discord.js';

// GuildVoiceStates is required for voice connections and to know which channel a
// member is in. Message content is NOT needed — everything is slash commands.
//
// GuildMembers (privileged) lets the voice agent resolve members by name for
// moderation even when they aren't cached / not in voice. It must be enabled in
// the Discord Developer Portal ("Server Members Intent") AND turned on here via
// DISCORD_MEMBERS_INTENT=true — otherwise login fails. Without it, the agent can
// still act on members who are in voice or otherwise cached.
export function createClient() {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];
  if (process.env.DISCORD_MEMBERS_INTENT === 'true') intents.push(GatewayIntentBits.GuildMembers);
  return new Client({ intents });
}
