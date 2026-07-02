// Wraps the bot's tool actions (src/agent/tools.js) as in-process MCP tools for
// the Claude Agent SDK. The SDK runs the agent loop and calls these handlers; we
// just delegate to executeTool, which keeps all the per-speaker permission and
// action logic in one place.
//
// getCtx() supplies the *current turn's* context (which member is speaking, the
// guild/channel). The VoiceAgentSession sets it before each query, and only one
// turn runs at a time, so a single live accessor is safe.

import { tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { TOOLS, executeTool } from './tools.js';
import { DISCORD_SHAPES } from './discordTools.js';

export const MCP_SERVER_NAME = 'dialcord';
export const ALLOWED_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

// zod input shapes per tool (mirrors the JSON schemas in tools.js TOOLS).
const SHAPES = {
  dial_number: {
    number: z.string().describe('The phone number to dial, as spoken.'),
    caller_id: z.string().optional().describe('Optional caller ID to present.'),
  },
  call_contact: {
    name: z.string().describe('The contact name the user said.'),
    caller_id: z.string().optional().describe('Optional caller ID to present.'),
  },
  redial: {},
  hang_up: {},
  send_dtmf: { digits: z.string().describe('Digits/symbols to send: 0-9, * and # only.') },
  call_status: {},
  recent_calls: { limit: z.number().int().optional().describe('How many recent calls (1-20, default 5).') },
  list_contacts: {},
  add_contact: {
    name: z.string().describe('The contact name.'),
    number: z.string().describe('The phone number, as spoken.'),
  },
  update_contact: {
    name: z.string().describe('Current name of the contact to change.'),
    new_name: z.string().optional().describe('New name.'),
    new_number: z.string().optional().describe('New phone number.'),
  },
  delete_contact: { name: z.string().describe('The contact name to delete.') },
  set_voice_changer: { preset: z.string().describe('Voice preset name, or "none" to turn off.') },
  get_voice_changer: {},
  leave_voice: {},
  ...DISCORD_SHAPES,
};

const description = Object.fromEntries(TOOLS.map((t) => [t.name, t.description]));

/**
 * Build the Dialcord MCP server. Handlers delegate to executeTool with the
 * live turn context from getCtx().
 * @param {() => object} getCtx
 */
export function createToolServer(getCtx) {
  const tools = Object.entries(SHAPES).map(([name, shape]) =>
    tool(name, description[name] || name, shape, async (args) => {
      const text = await executeTool(name, args ?? {}, getCtx());
      return { content: [{ type: 'text', text }] };
    }),
  );
  return createSdkMcpServer({ name: MCP_SERVER_NAME, version: '1.0.0', tools });
}
