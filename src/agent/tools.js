// Tool surface exposed to the voice agent's Claude loop. Each tool maps to an
// existing bot action and is gated by the *speaking* member's per-command
// permission (the same checks the slash commands use), so voice can never do
// more than the speaker is already allowed to do. (Admin/permission management
// is intentionally NOT exposed by voice.)
//
// executeTool() returns a short string that is fed back to the model as the
// tool_result; the model turns it into the spoken reply.

import { canUse } from '../access.js';
import { normalizeNumber, isPrefixAllowed } from '../util/number.js';
import { listContacts, addContact, updateContact, deleteContact } from '../store/contacts.js';
import { lastDialedNumber, recentCalls } from '../store/calls.js';
import { getVoicePreset, setVoicePreset } from '../store/settings.js';
import { VOICE_PRESETS } from '../audio/voicefx.js';
import { DISCORD_TOOLS, DISCORD_TOOL_NAMES, executeDiscordTool } from './discordTools.js';

const VOICE_NAMES = Object.keys(VOICE_PRESETS); // none, man, woman, kid, robot, demon, ...

// Anthropic-style tool schemas (descriptions matter — the model routes on them).
const CALL_TOOLS = [
  {
    name: 'dial_number',
    description:
      'Place an outbound phone call to a specific phone number and bridge it into this voice channel. Use when the user says a number to call.',
    input_schema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'The phone number to dial, as spoken (e.g. "+1 310 555 1234").' },
        caller_id: { type: 'string', description: 'Optional caller ID to present, as a phone number. Omit to use the default.' },
      },
      required: ['number'],
    },
  },
  {
    name: 'call_contact',
    description:
      'Place an outbound call to a saved contact by name (e.g. "call Mom"). Use this instead of dial_number when the user refers to a saved name.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The contact name the user said.' },
        caller_id: { type: 'string', description: 'Optional caller ID to present. Omit to use the default.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'redial',
    description: 'Call the most recently dialed number again. Use for "redial", "call them back", "call the last number".',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'hang_up',
    description: 'End the call currently in progress in this server. Use for "hang up", "end the call".',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'send_dtmf',
    description:
      'Send touch-tone (DTMF) digits on the active call — e.g. to navigate a phone menu. Use for "press 1", "enter extension 4 2 0".',
    input_schema: {
      type: 'object',
      properties: { digits: { type: 'string', description: 'Digits/symbols to send: 0-9, * and # only.' } },
      required: ['digits'],
    },
  },
  {
    name: 'call_status',
    description: 'Report whether a call is active right now and, if so, the number and how long it has been connected.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'recent_calls',
    description: 'List the most recent calls in this server (number, when, duration). Use for "what did I call", "recent calls", "call history".',
    input_schema: {
      type: 'object',
      properties: { limit: { type: 'integer', description: 'How many recent calls to list (1-20, default 5).' } },
    },
  },
  {
    name: 'list_contacts',
    description: 'List the saved contacts (names only) for this server. Use when the user asks who they can call.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'add_contact',
    description: 'Save a new contact (a name and a phone number) so it can be called by name later.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The contact name.' },
        number: { type: 'string', description: 'The phone number, as spoken.' },
      },
      required: ['name', 'number'],
    },
  },
  {
    name: 'update_contact',
    description: "Change an existing contact's name and/or number. Match the contact by its current name.",
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The current name of the contact to change.' },
        new_name: { type: 'string', description: 'New name (optional).' },
        new_number: { type: 'string', description: 'New phone number (optional).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'delete_contact',
    description: 'Delete a saved contact by name. Use for "remove the contact", "delete Mom".',
    input_schema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The contact name to delete.' } },
      required: ['name'],
    },
  },
  {
    name: 'set_voice_changer',
    description:
      `Set the speaker's voice-changer effect for phone calls (their voice is altered to the far end). Valid presets: ${VOICE_NAMES.join(', ')}. Use "none" to turn it off.`,
    input_schema: {
      type: 'object',
      properties: { preset: { type: 'string', description: `One of: ${VOICE_NAMES.join(', ')}.`, enum: VOICE_NAMES } },
      required: ['preset'],
    },
  },
  {
    name: 'get_voice_changer',
    description: "Report the speaker's current voice-changer preset.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'leave_voice',
    description: 'Hang up any active call and leave the voice channel (ends this assistant session). Use for "leave", "disconnect the bot", "goodbye".',
    input_schema: { type: 'object', properties: {} },
  },
];

// Full tool surface = phone/bot tools + Discord server-management tools.
export const TOOLS = [...CALL_TOOLS, ...DISCORD_TOOLS];

// Which per-command permission each tool requires (undefined = no permission needed).
const TOOL_PERMISSION = {
  dial_number: 'dial',
  call_contact: 'dial',
  redial: 'dial',
  recent_calls: 'dial',
  hang_up: 'hangup',
  send_dtmf: 'dtmf',
  list_contacts: 'contacts',
  add_contact: 'contacts',
  update_contact: 'contacts',
  delete_contact: 'contacts',
  set_voice_changer: 'settings',
  get_voice_changer: 'settings',
  leave_voice: 'leave',
  // call_status: read-only, no permission required
};

const norm = (s) => String(s ?? '').toLowerCase().trim();

function matchContact(contacts, name) {
  const q = norm(name);
  return (
    contacts.find((c) => norm(c.name) === q) ||
    contacts.find((c) => norm(c.name).startsWith(q)) ||
    contacts.find((c) => norm(c.name).includes(q) || q.includes(norm(c.name))) ||
    null
  );
}

// Parse a spoken caller ID to trunk digits (no leading +), or null/throw.
function parseCallerId(raw) {
  if (!raw) return undefined;
  return normalizeNumber(raw).replace(/^\+/, '');
}

function callNotify(ctx) {
  return (msg) => ctx.textChannel?.send(msg).catch(() => {});
}
function callCanSpeak(ctx) {
  return (userId) => {
    const m = ctx.guild?.members?.cache?.get(userId);
    return m ? canUse(m, 'speak') : false;
  };
}

async function placeCall(ctx, number, callerId) {
  if (!isPrefixAllowed(number, ctx.config.allowedDialPrefixes)) {
    return `The destination ${number} is not allowed by this server's dialing policy.`;
  }
  await ctx.callManager.dial({
    voiceChannel: ctx.voiceChannel,
    number,
    requestedBy: ctx.member.id,
    callerId,
    notify: callNotify(ctx),
    canSpeak: callCanSpeak(ctx),
    onStatus: () => {},
  });
  return `Calling ${number} now. It is ringing in the voice channel.`;
}

function fmtAgo(iso) {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  return hrs < 24 ? `${hrs}h ago` : `${Math.round(hrs / 24)}d ago`;
}

/**
 * Execute one tool call.
 * @param {string} name
 * @param {object} input
 * @param {object} ctx { callManager, agentManager, config, guild, voiceChannel, textChannel, member }
 */
export async function executeTool(name, input, ctx) {
  // Discord server-management tools gate on the speaker's real Discord perms.
  if (DISCORD_TOOL_NAMES.has(name)) return executeDiscordTool(name, input, ctx);

  const perm = TOOL_PERMISSION[name];
  if (perm && !canUse(ctx.member, perm)) {
    return `Permission denied: ${ctx.member?.displayName || 'that user'} is not allowed to use \`${perm}\`. Tell them so.`;
  }

  try {
    switch (name) {
      case 'dial_number': {
        let number, callerId;
        try { number = normalizeNumber(input.number); } catch (e) { return `That number didn't parse: ${e.message}`; }
        try { callerId = parseCallerId(input.caller_id); } catch { return `That caller ID is not a valid number.`; }
        return await placeCall(ctx, number, callerId);
      }

      case 'call_contact': {
        const contacts = listContacts(ctx.guild.id);
        if (!contacts.length) return 'There are no saved contacts in this server.';
        const hit = matchContact(contacts, input.name);
        if (!hit) return `No contact matches "${input.name}". Saved contacts: ${contacts.map((c) => c.name).join(', ')}.`;
        let number, callerId;
        try { number = normalizeNumber(hit.number); } catch { return `The saved number for ${hit.name} ("${hit.number}") is invalid.`; }
        try { callerId = parseCallerId(input.caller_id); } catch { return `That caller ID is not a valid number.`; }
        const result = await placeCall(ctx, number, callerId);
        return result.startsWith('Calling') ? `Calling ${hit.name} now. It is ringing in the voice channel.` : result;
      }

      case 'redial': {
        const number = lastDialedNumber(ctx.guild.id);
        if (!number) return 'There is no previous call to redial.';
        let callerId;
        try { callerId = parseCallerId(input.caller_id); } catch { return `That caller ID is not a valid number.`; }
        return await placeCall(ctx, number, callerId);
      }

      case 'hang_up': {
        const ok = await ctx.callManager.hangup(ctx.guild.id);
        return ok ? 'The call has been hung up.' : 'There is no active call to hang up.';
      }

      case 'send_dtmf': {
        const digits = String(input.digits ?? '').replace(/[^0-9*#]/g, '');
        if (!digits) return 'No valid digits to send (only 0-9, * and # are allowed).';
        const session = ctx.callManager.getSession(ctx.guild.id);
        if (!session) return 'There is no active call to send digits on.';
        await session.sendDtmf(digits);
        return `Sent ${digits.split('').join(' ')}.`;
      }

      case 'call_status': {
        const session = ctx.callManager.getSession(ctx.guild.id);
        if (!session) return 'No call is active right now.';
        const secs = session.startedAt
          ? Math.max(0, Math.round((Date.now() - new Date(session.startedAt).getTime()) / 1000))
          : 0;
        const mmss = `${Math.floor(secs / 60)} minutes ${secs % 60} seconds`;
        return `A call to ${session.number} is active, connected for about ${mmss}.`;
      }

      case 'recent_calls': {
        const rows = recentCalls(ctx.guild.id, input.limit || 5);
        if (!rows.length) return 'There are no calls in the history yet.';
        const lines = rows.map((r) => {
          const dur = r.duration_s != null ? `${r.duration_s}s` : r.status;
          return `${r.dialed_number} (${fmtAgo(r.started_at)}, ${dur})`;
        });
        return `Recent calls: ${lines.join('; ')}.`;
      }

      case 'list_contacts': {
        const contacts = listContacts(ctx.guild.id);
        return contacts.length ? `Saved contacts: ${contacts.map((c) => c.name).join(', ')}.` : 'There are no saved contacts.';
      }

      case 'add_contact': {
        const name = String(input.name ?? '').trim();
        if (!name) return 'I need a name for the contact.';
        let number;
        try { number = normalizeNumber(input.number); } catch (e) { return `That number didn't parse: ${e.message}`; }
        if (matchContact(listContacts(ctx.guild.id), name)) return `A contact named "${name}" already exists. Update it instead if you want to change it.`;
        addContact({ guildId: ctx.guild.id, name, number, createdBy: ctx.member.id });
        return `Saved ${name} with the number ${number}.`;
      }

      case 'update_contact': {
        const hit = matchContact(listContacts(ctx.guild.id), input.name);
        if (!hit) return `No contact matches "${input.name}".`;
        let number = hit.number;
        if (input.new_number) {
          try { number = normalizeNumber(input.new_number); } catch (e) { return `That new number didn't parse: ${e.message}`; }
        }
        const newName = String(input.new_name ?? '').trim() || hit.name;
        updateContact({ id: hit.id, guildId: ctx.guild.id, name: newName, number });
        return `Updated ${hit.name}${newName !== hit.name ? ` (now ${newName})` : ''}.`;
      }

      case 'delete_contact': {
        const hit = matchContact(listContacts(ctx.guild.id), input.name);
        if (!hit) return `No contact matches "${input.name}".`;
        deleteContact(hit.id, ctx.guild.id);
        return `Deleted the contact ${hit.name}.`;
      }

      case 'set_voice_changer': {
        const preset = norm(input.preset);
        if (!VOICE_NAMES.includes(preset)) return `That's not a valid voice. Choose from: ${VOICE_NAMES.join(', ')}.`;
        setVoicePreset(ctx.member.id, preset);
        return preset === 'none' ? 'Voice changer turned off.' : `Voice changer set to ${preset}.`;
      }

      case 'get_voice_changer': {
        const preset = getVoicePreset(ctx.member.id) || 'none';
        return preset === 'none' ? 'Your voice changer is off.' : `Your voice changer is set to ${preset}.`;
      }

      case 'leave_voice': {
        await ctx.callManager.leave(ctx.guild.id);
        ctx.agentManager?.stop(ctx.guild.id);
        return 'Leaving the voice channel. Goodbye!';
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e) {
    return `That action failed: ${e.message}`;
  }
}
