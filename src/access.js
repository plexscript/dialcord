// Central access control: can this member use this command?
//
//   super-admin          -> everything (including /admin); can never be locked out
//   DB grant (user/role) -> that command  (managed via /admin; authoritative)
//
// The legacy ALLOWED_* env list is migrated into the DB once at startup (see
// index.js), so /admin fully owns permissions afterwards.

import 'dotenv/config';
import { hasGrant } from './store/permissions.js';

export const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID || '243941257292808202';

export function isSuperAdmin(userId) {
  return userId === SUPER_ADMIN_ID;
}

/**
 * @param {import('discord.js').GuildMember | null} member
 * @param {string} command  e.g. 'dial', 'admin'
 */
export function canUse(member, command) {
  if (!member) return false;
  if (isSuperAdmin(member.id)) return true;

  const guildId = member.guild?.id ?? member.guildId;
  if (!guildId) return false;
  const roleIds = member.roles?.cache ? [...member.roles.cache.keys()] : [];
  return hasGrant(guildId, command, member.id, roleIds);
}
