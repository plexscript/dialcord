// Voice-only Discord server-management tools for the agent (NOT slash commands).
// Lets the assistant send messages, disconnect/move/mute/deafen users in voice,
// kick/ban/timeout, set nicknames, and add/remove roles — all by voice.
//
// SECURITY: each action is gated on the SPEAKER's real Discord permission (e.g.
// only someone with Ban Members can say "ban X"), AND on the bot actually having
// the permission + role hierarchy (via discord.js's kickable/bannable/etc.). So
// the open wake word can't be abused to moderate.
//
// User/channel/role targets are spoken by name and resolved fuzzily. Resolving
// members who aren't cached needs the privileged "Server Members Intent" — see
// DISCORD_MEMBERS_INTENT in client.js / .env.example.

import { PermissionFlagsBits, ChannelType } from 'discord.js';
import { z } from 'zod';

const norm = (s) => String(s ?? '').toLowerCase().trim();
// "Tight" form: lowercase with ALL non-alphanumerics removed. STT renders a
// multi-word channel name inconsistently ("DevVoiceEnv", "devvoiceenv",
// "dev, voice, env"), so collapsing both sides to bare alphanumerics lets any of
// those match a channel actually named "Dev Voice Env" / "dev-voice-env".
const tight = (s) => norm(s).replace(/[^a-z0-9]/g, '');

// Strip combining/zero-width characters so troll names made of them (e.g. "⃟")
// don't render as blanks; fall back through nickname -> global name -> username.
const printable = (s) => String(s ?? '')
  // combining marks (incl. U+20DF "⃟") + zero-width / format chars
  .replace(/[̀-ͯ҃-҉᪰-᫿᷀-᷿⃐-⃿︠-︯​-‏⁠﻿]/g, '')
  .trim();
function displayNameOf(m) {
  return printable(m.displayName) || printable(m.user?.globalName) || m.user?.username || 'someone';
}

function pickMember(collection, q) {
  const arr = [...collection.values()];
  const name = (m) => [norm(m.displayName), norm(m.nickname), norm(m.user?.username), norm(m.user?.globalName)].filter(Boolean);
  return (
    arr.find((m) => name(m).includes(q)) ||
    arr.find((m) => name(m).some((n) => n.startsWith(q))) ||
    arr.find((m) => name(m).some((n) => n.includes(q))) ||
    null
  );
}

// First-person references resolve to the speaker themselves ("mute me").
const SELF_REFS = new Set(['me', 'myself', 'my self', 'i', 'my', 'self', 'this user', 'current user']);
// Second-person references resolve to the BOT itself ("unmute yourself", "move you").
const BOT_REFS = new Set(['you', 'yourself', 'yourselves', 'thyself', 'the bot', 'bot', 'this bot']);

/** Resolve a spoken name to a GuildMember (cache + voice + member-search fallback). */
async function resolveMember(ctx, query) {
  const q = norm(query);
  // "mute me", an empty target, or the model echoing the speaker's own name -> the speaker.
  if (ctx.member && (!q || SELF_REFS.has(q) || q === norm(ctx.member.displayName) || q === norm(ctx.member.user?.username))) {
    return ctx.member;
  }
  // "unmute yourself" / "move you" / the bot's own name -> the bot.
  const me = ctx.guild?.members?.me;
  if (me && (BOT_REFS.has(q) || q === norm(me.displayName) || q === norm(me.user?.username))) {
    return me;
  }
  let m = pickMember(ctx.guild.members.cache, q);
  if (m) return m;
  // Members currently in voice are reliably available even without the intent.
  if (ctx.voiceChannel?.members) {
    m = pickMember(ctx.voiceChannel.members, q);
    if (m) return m;
  }
  try {
    const fetched = await ctx.guild.members.fetch({ query: q, limit: 10 });
    m = pickMember(fetched, q);
    if (m) return m;
  } catch { /* Server Members Intent not enabled, or no match */ }
  return null;
}

function resolveChannel(guild, query, types) {
  const q = norm(query);
  if (!q) return null;
  const chans = [...guild.channels.cache.values()].filter((c) => types.includes(c.type));
  const qt = tight(query);
  return (
    chans.find((c) => norm(c.name) === q) ||
    chans.find((c) => norm(c.name).startsWith(q)) ||
    chans.find((c) => norm(c.name).includes(q)) ||
    // Spacing/punctuation-insensitive fallback (handles STT splitting a name).
    (qt && chans.find((c) => tight(c.name) === qt)) ||
    (qt && chans.find((c) => tight(c.name).startsWith(qt))) ||
    (qt && chans.find((c) => tight(c.name).includes(qt))) ||
    null
  );
}

function resolveRole(guild, query) {
  const q = norm(query);
  if (!q) return null;
  const roles = [...guild.roles.cache.values()].filter((r) => r.id !== guild.id); // skip @everyone
  return roles.find((r) => norm(r.name) === q) || roles.find((r) => norm(r.name).includes(q)) || null;
}

// Speaker must hold the Discord permission for the action.
function speakerCan(ctx, flag) {
  return !!ctx.member?.permissions?.has?.(flag);
}
// Speaker must outrank the target (and target can't be the owner).
function speakerOutranks(ctx, target) {
  const actor = ctx.member;
  if (target.id === actor.id) return false;
  if (target.id === ctx.guild.ownerId) return false;
  if (actor.id === ctx.guild.ownerId) return true;
  return actor.roles.highest.comparePositionTo(target.roles.highest) > 0;
}

export const DISCORD_TOOLS = [
  {
    name: 'list_voice_members',
    description: 'List the members currently in this voice channel. Use for "who is in the channel", "list everyone here", "who is in the call".',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_voice_channels',
    description: 'List the voice channels that exist in this server (the places people can be moved to). Use for "list the voice channels", "what voice channels are there", "where can I move someone". This lists CHANNELS, not the people in them — for who is here, use list_voice_members.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'mass_voice_action',
    description: 'Apply a voice action to EVERYONE at once. ONLY use this when the user says "everyone", "everybody", or "all" with NO specific name (e.g. "deafen everyone", "mute all"). If the user names ANY person — even one, even a garbled-sounding name like "Hitcher" — that is NOT a mass action; use server_deafen / server_mute / disconnect_user / move_user with that name instead. action is one of: mute, unmute, deafen, undeafen, disconnect, move. For "move", also give the target channel. Set scope to "server" when the user means everyone across the whole server ("everyone in the server/discord", "everyone in voice", "round everyone up to lounge"); leave it "channel" (the default) for "everyone here" / "everyone in this channel".',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mute', 'unmute', 'deafen', 'undeafen', 'disconnect', 'move'], description: 'What to do to everyone.' },
        channel: { type: 'string', description: 'Target voice channel name (required when action is "move").' },
        scope: { type: 'string', enum: ['channel', 'server'], description: '"channel" (default) = the speaker\'s current voice channel; "server" = everyone in any voice channel in the server.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'send_message',
    description: 'Send a text message to a named text channel in this server (posted by the bot). Use for "post in general", "send a message to announcements".',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Name of the text channel to post in.' },
        message: { type: 'string', description: 'The message text to send.' },
      },
      required: ['channel', 'message'],
    },
  },
  {
    name: 'disconnect_user',
    description: 'Disconnect one or more SPECIFIC named members from voice. Use for "disconnect X", "disconnect X and Y". List each in users. For everyone, use mass_voice_action.',
    input_schema: {
      type: 'object',
      properties: {
        users: { type: 'array', items: { type: 'string' }, description: 'Members to disconnect, e.g. ["Hitcher"].' },
        user: { type: 'string', description: 'A single member (alternative to users).' },
      },
      required: [],
    },
  },
  {
    name: 'move_user',
    description: 'Move one or more SPECIFIC named members to a voice channel. Use for "move X to lounge" or "move me and you to lounge" — list each person in users (e.g. ["me","you"]). For literally everyone in the channel, use mass_voice_action instead.',
    input_schema: {
      type: 'object',
      properties: {
        users: { type: 'array', items: { type: 'string' }, description: 'Names of the members to move, e.g. ["me","you"].' },
        user: { type: 'string', description: 'A single member to move (alternative to users).' },
        channel: { type: 'string', description: 'Target voice channel name.' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'server_mute',
    description: 'Server-mute or un-mute one or more SPECIFIC named members in voice (e.g. "mute Hitcher", "mute X and Y"). mute=true to mute, false to unmute. For everyone, use mass_voice_action.',
    input_schema: {
      type: 'object',
      properties: {
        users: { type: 'array', items: { type: 'string' }, description: 'Members to (un)mute, e.g. ["Hitcher"].' },
        user: { type: 'string', description: 'A single member (alternative to users).' },
        mute: { type: 'boolean', description: 'true = mute, false = unmute.' },
      },
      required: ['mute'],
    },
  },
  {
    name: 'server_deafen',
    description: 'Server-deafen or un-deafen one or more SPECIFIC named members in voice (e.g. "deafen Hitcher", "deafen X and Y"). deaf=true to deafen, false to undeafen. For everyone, use mass_voice_action.',
    input_schema: {
      type: 'object',
      properties: {
        users: { type: 'array', items: { type: 'string' }, description: 'Members to (un)deafen, e.g. ["Hitcher"].' },
        user: { type: 'string', description: 'A single member (alternative to users).' },
        deaf: { type: 'boolean' },
      },
      required: ['deaf'],
    },
  },
  {
    name: 'kick_user',
    description: 'Kick a member from the server. Use for "kick X from the server".',
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string' }, reason: { type: 'string', description: 'Optional reason.' } },
      required: ['user'],
    },
  },
  {
    name: 'ban_user',
    description: 'Ban a member from the server.',
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string' }, reason: { type: 'string' }, delete_message_hours: { type: 'integer', description: 'Hours of their recent messages to delete (0-168, default 0).' } },
      required: ['user'],
    },
  },
  {
    name: 'timeout_user',
    description: 'Time out (mute everywhere) a member for some minutes. minutes=0 clears the timeout.',
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string' }, minutes: { type: 'integer', description: 'Duration in minutes (0 to clear, max 40320 = 28 days).' }, reason: { type: 'string' } },
      required: ['user', 'minutes'],
    },
  },
  {
    name: 'set_nickname',
    description: "Set, change, RENAME, or clear a member's nickname/display name. Use for \"rename X to Y\", \"change X's nickname to Y\", \"call X <name>\", \"set my nickname to Y\", \"reset X's nickname\". Put the new name in nickname (empty resets it).",
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string' }, nickname: { type: 'string', description: 'New nickname, or empty to reset.' } },
      required: ['user'],
    },
  },
  {
    name: 'set_role',
    description: 'Add or remove a role on a member. add=true to give the role, add=false to remove it.',
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string' }, role: { type: 'string' }, add: { type: 'boolean' } },
      required: ['user', 'role', 'add'],
    },
  },
];

export const DISCORD_SHAPES = {
  list_voice_members: {},
  list_voice_channels: {},
  mass_voice_action: { action: z.enum(['mute', 'unmute', 'deafen', 'undeafen', 'disconnect', 'move']).describe('Action to apply to everyone.'), channel: z.string().optional().describe('Target voice channel (for "move").'), scope: z.enum(['channel', 'server']).optional().describe('"channel" (default) = current channel; "server" = everyone in any voice channel in the server.') },
  send_message: { channel: z.string().describe('Text channel name.'), message: z.string().describe('Message text.') },
  disconnect_user: { users: z.array(z.string()).optional().describe('Members to disconnect, e.g. ["Hitcher"].'), user: z.string().optional().describe('A single member (alternative to users).') },
  move_user: { users: z.array(z.string()).optional().describe('Members to move, e.g. ["me","you"].'), user: z.string().optional().describe('A single member (alternative to users).'), channel: z.string().describe('Target voice channel.') },
  server_mute: { users: z.array(z.string()).optional().describe('Members to (un)mute.'), user: z.string().optional(), mute: z.boolean().describe('true=mute, false=unmute.') },
  server_deafen: { users: z.array(z.string()).optional().describe('Members to (un)deafen.'), user: z.string().optional(), deaf: z.boolean().describe('true=deafen, false=undeafen.') },
  kick_user: { user: z.string(), reason: z.string().optional() },
  ban_user: { user: z.string(), reason: z.string().optional(), delete_message_hours: z.number().int().optional() },
  timeout_user: { user: z.string(), minutes: z.number().int().describe('0 to clear.'), reason: z.string().optional() },
  set_nickname: { user: z.string(), nickname: z.string().optional().describe('Empty to reset.') },
  set_role: { user: z.string(), role: z.string(), add: z.boolean().describe('true=add, false=remove.') },
};

export const DISCORD_TOOL_NAMES = new Set(DISCORD_TOOLS.map((t) => t.name));

// Resolve a list of spoken names (each must be in voice) and apply a per-member
// async action. Returns { ok:[displayNames], problems:[strings] } for a summary.
async function applyToMembers(ctx, names, fn) {
  const ok = [], problems = [];
  for (const name of names) {
    const m = await resolveMember(ctx, name);
    if (!m) { problems.push(`couldn't find "${name}"`); continue; }
    if (!m.voice?.channelId) { problems.push(`${m.displayName} isn't in voice`); continue; }
    try { await fn(m); ok.push(m.displayName); }
    catch { problems.push(`couldn't for ${m.displayName} (my role isn't high enough)`); }
  }
  return { ok, problems };
}

// Names to act on: a list ("X and Y"), a single user, or [undefined] -> speaker.
const targetNames = (input) => (Array.isArray(input.users) && input.users.length) ? input.users : [input.user];

/**
 * @param {string} name
 * @param {object} input
 * @param {object} ctx { guild, voiceChannel, textChannel, member }
 */
export async function executeDiscordTool(name, input, ctx) {
  const me = ctx.guild.members.me;
  try {
    switch (name) {
      case 'list_voice_members': {
        // Prefer the speaker's CURRENT voice channel (the session's captured one
        // can be stale). Only count members whose live voice state still points at
        // this channel (drops ghosts who left), dedupe by id, and clean names.
        const vc = ctx.member?.voice?.channel || ctx.voiceChannel;
        if (!vc?.members) return "I can't tell who's in the voice channel right now.";
        const seen = new Set();
        const names = [];
        for (const m of vc.members.values()) {
          if (m.user?.bot) continue;
          if (m.voice?.channelId && m.voice.channelId !== vc.id) continue; // stale ghost
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          names.push(displayNameOf(m));
        }
        if (!names.length) return 'There is no one in the voice channel right now.';
        const count = names.length === 1 ? 'is 1 person' : `are ${names.length} people`;
        return `There ${count} in the voice channel: ${names.join(', ')}.`;
      }

      case 'list_voice_channels': {
        const chans = [...ctx.guild.channels.cache.values()]
          .filter((c) => c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice)
          .sort((a, b) => a.rawPosition - b.rawPosition)
          .map((c) => c.name);
        if (!chans.length) return 'There are no voice channels in this server.';
        const count = chans.length === 1 ? 'is 1 voice channel' : `are ${chans.length} voice channels`;
        return `There ${count}: ${chans.join(', ')}.`;
      }

      case 'mass_voice_action': {
        const action = norm(input.action);
        const PERM = { mute: 'MuteMembers', unmute: 'MuteMembers', deafen: 'DeafenMembers', undeafen: 'DeafenMembers', disconnect: 'MoveMembers', move: 'MoveMembers' };
        if (!PERM[action]) return `I can mute, unmute, deafen, undeafen, disconnect, or move everyone — not "${input.action}".`;
        if (!speakerCan(ctx, PermissionFlagsBits[PERM[action]])) return `You don't have permission to ${action} members.`;
        // "move" needs a destination channel resolved up front.
        let dest = null;
        if (action === 'move') {
          dest = resolveChannel(ctx.guild, input.channel, [ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
          if (!dest) return `I couldn't find a voice channel named "${input.channel}".`;
        }
        // Scope: 'channel' (default) acts on the speaker's current voice channel;
        // 'server' gathers everyone in ANY voice channel in the guild ("move
        // everyone in the server/discord to lounge", "round everyone up").
        const scope = norm(input.scope) === 'server' ? 'server' : 'channel';
        let pool;
        if (scope === 'server') {
          pool = [...ctx.guild.voiceStates.cache.values()]
            .filter((vs) => vs.channelId)
            .map((vs) => vs.member || ctx.guild.members.cache.get(vs.id))
            .filter(Boolean);
        } else {
          const vc = ctx.member?.voice?.channel || ctx.voiceChannel;
          if (!vc?.members) return "I can't tell who's in the voice channel right now.";
          pool = [...vc.members.values()].filter((m) => m.voice?.channelId === vc.id);
        }
        const targets = pool.filter((m) => !m.user?.bot && (action !== 'move' || m.voice?.channelId !== dest.id));
        if (!targets.length) {
          if (action === 'move') return scope === 'server' ? `Everyone in voice is already in ${dest.name}.` : `Everyone is already in ${dest.name}.`;
          return scope === 'server' ? 'There is no one in voice to act on.' : 'There is no one in the voice channel to act on.';
        }
        const reason = `mass ${action} by ${ctx.member.displayName} via voice`;
        let ok = 0, failed = 0;
        for (const m of targets) {
          try {
            if (action === 'mute') await m.voice.setMute(true, reason);
            else if (action === 'unmute') await m.voice.setMute(false, reason);
            else if (action === 'deafen') await m.voice.setDeaf(true, reason);
            else if (action === 'undeafen') await m.voice.setDeaf(false, reason);
            else if (action === 'disconnect') await m.voice.disconnect(reason);
            else if (action === 'move') await m.voice.setChannel(dest, reason);
            ok++;
          } catch { failed++; }
        }
        const verb = { mute: 'Muted', unmute: 'Unmuted', deafen: 'Deafened', undeafen: 'Undeafened', disconnect: 'Disconnected', move: 'Moved' }[action];
        let msg = action === 'move'
          ? `Moved ${ok} ${ok === 1 ? 'member' : 'members'} to ${dest.name}.`
          : `${verb} ${ok} ${ok === 1 ? 'member' : 'members'}.`;
        if (failed) msg += ` Couldn't ${action} ${failed} (my role isn't high enough for them).`;
        return msg;
      }

      case 'send_message': {
        const ch = resolveChannel(ctx.guild, input.channel, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
        if (!ch) return `I couldn't find a text channel named "${input.channel}".`;
        if (!ch.permissionsFor(ctx.member)?.has(PermissionFlagsBits.SendMessages)) return `You don't have permission to send messages in #${ch.name}.`;
        if (!ch.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) return `I don't have permission to send messages in #${ch.name}.`;
        const text = String(input.message ?? '').trim();
        if (!text) return 'There was no message to send.';
        await ch.send(text);
        return `Sent your message to #${ch.name}.`;
      }

      case 'disconnect_user': {
        if (!speakerCan(ctx, PermissionFlagsBits.MoveMembers)) return "You don't have permission to disconnect members.";
        const reason = `disconnected by ${ctx.member.displayName} via voice`;
        const { ok, problems } = await applyToMembers(ctx, targetNames(input), (m) => m.voice.disconnect(reason));
        let msg = ok.length ? `Disconnected ${ok.join(' and ')} from voice.` : "I didn't disconnect anyone.";
        if (problems.length) msg += ` ${problems.join('; ')}.`;
        return msg;
      }

      case 'move_user': {
        if (!speakerCan(ctx, PermissionFlagsBits.MoveMembers)) return "You don't have permission to move members.";
        const ch = resolveChannel(ctx.guild, input.channel, [ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
        if (!ch) return `I couldn't find a voice channel named "${input.channel}".`;
        // Accept a list ("move me and you") or a single user; default to the speaker.
        const wanted = (Array.isArray(input.users) && input.users.length) ? input.users : [input.user];
        const reason = `moved by ${ctx.member.displayName} via voice`;
        const moved = [], problems = [];
        for (const name of wanted) {
          const m = await resolveMember(ctx, name);
          if (!m) { problems.push(`couldn't find "${name}"`); continue; }
          if (!m.voice?.channelId) { problems.push(`${m.displayName} isn't in voice`); continue; }
          if (m.voice.channelId === ch.id) { moved.push(m.displayName); continue; } // already there
          try { await m.voice.setChannel(ch, reason); moved.push(m.displayName); }
          catch { problems.push(`couldn't move ${m.displayName} (my role isn't high enough)`); }
        }
        let msg = moved.length ? `Moved ${moved.join(' and ')} to ${ch.name}.` : "I didn't move anyone.";
        if (problems.length) msg += ` ${problems.join('; ')}.`;
        return msg;
      }

      case 'server_mute': {
        if (!speakerCan(ctx, PermissionFlagsBits.MuteMembers)) return "You don't have permission to mute members.";
        const reason = `by ${ctx.member.displayName} via voice`;
        const { ok, problems } = await applyToMembers(ctx, targetNames(input), (m) => m.voice.setMute(!!input.mute, reason));
        const verb = input.mute ? 'Muted' : 'Unmuted';
        let msg = ok.length ? `${verb} ${ok.join(' and ')}.` : `I didn't ${input.mute ? 'mute' : 'unmute'} anyone.`;
        if (problems.length) msg += ` ${problems.join('; ')}.`;
        return msg;
      }

      case 'server_deafen': {
        if (!speakerCan(ctx, PermissionFlagsBits.DeafenMembers)) return "You don't have permission to deafen members.";
        const reason = `by ${ctx.member.displayName} via voice`;
        const { ok, problems } = await applyToMembers(ctx, targetNames(input), (m) => m.voice.setDeaf(!!input.deaf, reason));
        const verb = input.deaf ? 'Deafened' : 'Undeafened';
        let msg = ok.length ? `${verb} ${ok.join(' and ')}.` : `I didn't ${input.deaf ? 'deafen' : 'undeafen'} anyone.`;
        if (problems.length) msg += ` ${problems.join('; ')}.`;
        return msg;
      }

      case 'kick_user': {
        if (!speakerCan(ctx, PermissionFlagsBits.KickMembers)) return "You don't have permission to kick members.";
        const m = await resolveMember(ctx, input.user);
        if (!m) return `I couldn't find a member named "${input.user}".`;
        if (!speakerOutranks(ctx, m)) return `You can't kick ${m.displayName} — they're not below you.`;
        if (!m.kickable) return `I can't kick ${m.displayName} (my role isn't high enough or I lack permission).`;
        await m.kick(input.reason || `by ${ctx.member.displayName} via voice`);
        return `Kicked ${m.displayName}.`;
      }

      case 'ban_user': {
        if (!speakerCan(ctx, PermissionFlagsBits.BanMembers)) return "You don't have permission to ban members.";
        const m = await resolveMember(ctx, input.user);
        if (!m) return `I couldn't find a member named "${input.user}".`;
        if (!speakerOutranks(ctx, m)) return `You can't ban ${m.displayName} — they're not below you.`;
        if (!m.bannable) return `I can't ban ${m.displayName} (my role isn't high enough or I lack permission).`;
        const hours = Math.min(168, Math.max(0, input.delete_message_hours | 0));
        await m.ban({ reason: input.reason || `by ${ctx.member.displayName} via voice`, deleteMessageSeconds: hours * 3600 });
        return `Banned ${m.displayName}.`;
      }

      case 'timeout_user': {
        if (!speakerCan(ctx, PermissionFlagsBits.ModerateMembers)) return "You don't have permission to time out members.";
        const m = await resolveMember(ctx, input.user);
        if (!m) return `I couldn't find a member named "${input.user}".`;
        if (!speakerOutranks(ctx, m)) return `You can't time out ${m.displayName} — they're not below you.`;
        if (!m.moderatable) return `I can't time out ${m.displayName} (my role isn't high enough or I lack permission).`;
        const mins = Math.min(40320, Math.max(0, input.minutes | 0));
        await m.timeout(mins ? mins * 60000 : null, input.reason || `by ${ctx.member.displayName} via voice`);
        return mins ? `Timed out ${m.displayName} for ${mins} minutes.` : `Cleared the timeout on ${m.displayName}.`;
      }

      case 'set_nickname': {
        const m = await resolveMember(ctx, input.user);
        if (!m) return `I couldn't find a member named "${input.user}".`;
        // Changing your OWN nickname needs only Change Nickname (which @everyone
        // usually has); changing someone else's needs Manage Nicknames.
        const isSelf = m.id === ctx.member.id;
        if (isSelf) {
          if (!speakerCan(ctx, PermissionFlagsBits.ChangeNickname) && !speakerCan(ctx, PermissionFlagsBits.ManageNicknames)) {
            return "You don't have permission to change your nickname.";
          }
        } else if (!speakerCan(ctx, PermissionFlagsBits.ManageNicknames)) {
          return "You don't have permission to change other members' nicknames.";
        }
        if (!m.manageable) return `I can't change ${m.displayName}'s nickname (my role isn't high enough).`;
        const nick = String(input.nickname ?? '').trim();
        await m.setNickname(nick || null, `by ${ctx.member.displayName} via voice`);
        return nick ? `Set ${m.user.username}'s nickname to ${nick}.` : `Reset ${m.user.username}'s nickname.`;
      }

      case 'set_role': {
        if (!speakerCan(ctx, PermissionFlagsBits.ManageRoles)) return "You don't have permission to manage roles.";
        const m = await resolveMember(ctx, input.user);
        if (!m) return `I couldn't find a member named "${input.user}".`;
        const role = resolveRole(ctx.guild, input.role);
        if (!role) return `I couldn't find a role named "${input.role}".`;
        if (me.roles.highest.comparePositionTo(role) <= 0) return `I can't manage the ${role.name} role (it's above my highest role).`;
        if (input.add) {
          await m.roles.add(role, `by ${ctx.member.displayName} via voice`);
          return `Gave ${m.displayName} the ${role.name} role.`;
        }
        await m.roles.remove(role, `by ${ctx.member.displayName} via voice`);
        return `Removed the ${role.name} role from ${m.displayName}.`;
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `That action failed: ${e.message}`;
  }
}
