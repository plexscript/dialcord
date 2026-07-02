// Local LLM backend for the voice agent — a manual tool-use loop against a local
// Ollama server (Qwen3). This is the low-latency alternative to the Claude Agent
// SDK path: no per-turn subprocess spawn and no round-trip to Anthropic, so first
// token is bounded by local GPU inference only (~0.2–0.5s warm). It reuses the
// exact same tool schemas + executeTool() as the Claude path, so tools and
// permissions behave identically.
//
// We talk to Ollama's NATIVE /api/chat, not the OpenAI-compatible /v1 endpoint:
// the /v1 endpoint ignores `think:false`, so Qwen3 keeps generating hidden
// reasoning before the first visible token (measured: 100+ wasted tokens, multi-
// second TTFT). Native /api/chat honors `think:false` and replies in ~0.3s.
//
// runLocalTurn() streams the spoken reply (text deltas -> onDelta) while handling
// any tool calls in a loop, and returns { text, history } so the caller keeps
// multi-turn memory across utterances (the analog of the SDK's `resume`).

import { TOOLS, executeTool } from './tools.js';

// Anthropic-style TOOLS -> function tools (Ollama accepts the OpenAI tool shape:
// same names, descriptions and JSON schemas, only the wrapper differs).
const FN_TOOLS = TOOLS.map((t) => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.input_schema },
}));

// Ollama's base may be configured as the OpenAI-compatible "…/v1" URL; the native
// chat API lives at "<root>/api/chat". Strip a trailing /v1 to find the root.
function ollamaChatUrl(baseUrl) {
  const root = String(baseUrl || 'http://127.0.0.1:11434')
    .replace(/\/v1\/?$/, '')
    .replace(/\/+$/, '');
  return `${root}/api/chat`;
}

// Safety net: even with think:false, strip any stray <think>…</think> the model
// emits into visible content (stateful across streamed chunks, holds a short tail).
function makeThinkStripper(onText) {
  let buf = '';
  let inThink = false;
  const TAIL = 8; // > length of '</think>'
  return {
    push(delta) {
      buf += delta;
      let out = '';
      for (;;) {
        if (inThink) {
          const close = buf.search(/<\/think>/i);
          if (close === -1) { buf = buf.length > TAIL ? buf.slice(-TAIL) : buf; break; }
          buf = buf.slice(close).replace(/^<\/think>/i, '');
          inThink = false;
          continue;
        }
        const lt = buf.indexOf('<');
        if (lt === -1) { out += buf; buf = ''; break; }
        out += buf.slice(0, lt);
        buf = buf.slice(lt);
        const open = buf.match(/^<\s*think\s*>/i);
        if (open) { inThink = true; buf = buf.slice(open[0].length); continue; }
        if (buf.length < TAIL && /^<\s*t?h?i?n?k?$/i.test(buf)) break; // wait for more
        out += buf[0];
        buf = buf.slice(1);
      }
      if (out) onText(out);
    },
    flush() { inThink = false; buf = ''; },
  };
}

// Stream one /api/chat call (NDJSON: one JSON object per line). Forwards visible
// text via onText and accumulates any tool calls. In the native API a tool call's
// `arguments` is already a parsed object. Returns { content, toolCalls }.
async function streamChat({ url, model, messages, signal, onText }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model,
      messages,
      tools: FN_TOOLS,
      stream: true,
      think: false, // disable Qwen3 reasoning — the whole point of going local
      keep_alive: '30m', // keep the model resident so the first utterance after a
                         // lull doesn't pay a cold GPU load
      options: { temperature: 0.3 },
    }),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new Error(`Ollama HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  const stripper = makeThinkStripper((t) => onText(t));
  const toolCalls = [];
  let content = '';
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let json;
      try { json = JSON.parse(line); } catch { continue; }
      const m = json.message;
      if (m?.content) { content += m.content; stripper.push(m.content); }
      if (Array.isArray(m?.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc.function || {};
          toolCalls.push({ name: fn.name, args: fn.arguments ?? {} });
        }
      }
      if (json.error) throw new Error(`Ollama: ${json.error}`);
    }
  }
  stripper.flush();
  return { content, toolCalls };
}

/**
 * Run one agent turn against the local Ollama LLM, streaming the reply.
 * @param {object} o
 * @param {string} o.baseUrl  configured LLM base (…/v1 or bare root)
 * @param {string} o.model
 * @param {string} o.system   system prompt
 * @param {Array}  [o.history] prior messages (no system) for multi-turn memory
 * @param {string} o.command  the user's spoken command
 * @param {object} o.ctx      tool execution context (member/guild/etc.)
 * @param {AbortSignal} [o.signal]
 * @param {(text:string)=>void} o.onDelta   visible reply text (think-stripped)
 * @param {number} [o.maxTurns]
 * @param {object} [o.log]
 * @returns {Promise<{ text: string, history: Array }>}
 */
export async function runLocalTurn({
  baseUrl, model, system, history = [], command, ctx, signal, onDelta, maxTurns = 6, log,
}) {
  const url = ollamaChatUrl(baseUrl);
  const convo = [...history, { role: 'user', content: command }];

  let finalText = '';
  for (let turn = 0; turn < maxTurns; turn++) {
    if (signal?.aborted) break;
    const messages = [{ role: 'system', content: system }, ...convo];
    const { content, toolCalls } = await streamChat({
      url, model, messages, signal,
      onText: (t) => onDelta?.(t),
    });

    if (toolCalls.length) {
      // Record the assistant's tool-call turn (native API keeps arguments as an
      // object), execute each tool, append its result, and loop so the model can
      // speak a confirmation.
      convo.push({
        role: 'assistant',
        content: content || '',
        tool_calls: toolCalls.map((tc) => ({ function: { name: tc.name, arguments: tc.args || {} } })),
      });
      for (const tc of toolCalls) {
        let result;
        try {
          result = await executeTool(tc.name, tc.args || {}, ctx);
        } catch (e) {
          result = `That action failed: ${e.message}`;
        }
        log?.info?.({ tool: tc.name, result: String(result ?? '').slice(0, 160) }, 'local: tool executed');
        convo.push({ role: 'tool', tool_name: tc.name, content: String(result ?? '') });
      }
      continue; // next turn: model turns the tool result into speech
    }

    finalText = content;
    convo.push({ role: 'assistant', content: content || '' });
    break;
  }

  // Cap retained history so context stays small across utterances. Kept short so
  // a poisoned/cautious stretch (e.g. after refused requests) ages out after a few
  // clean turns rather than lingering, while still covering immediate follow-ups.
  const trimmed = convo.slice(-10);
  const cleanText = finalText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return { text: cleanText, history: trimmed };
}
