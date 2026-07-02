// Permission gating for sensitive commands (/dial, /dtmf, /hangup).
//
// A member is authorized if their user ID is in ALLOWED_USER_IDS, or they hold
// any role in ALLOWED_ROLE_IDS. Configure via .env. If BOTH lists are empty,
// nobody is authorized (fail closed) to avoid accidental open dialing / toll fraud.

import 'dotenv/config';

function parseIds(value) {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const allowedUserIds = parseIds(process.env.ALLOWED_USER_IDS);
export const allowedRoleIds = parseIds(process.env.ALLOWED_ROLE_IDS);

/**
 * @param {import('discord.js').GuildMember | null} member
 * @returns {boolean}
 */
export function isAuthorized(member) {
  if (!member) return false;
  if (allowedUserIds.includes(member.id)) return true;
  return member.roles?.cache?.some((role) => allowedRoleIds.includes(role.id)) ?? false;
}
