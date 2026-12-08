// OpenAI-compatible /chat/completions (Azure OpenAI v1, Ollama, vLLM,
// LiteLLM, ...), with plain fetch and server-sent events.
//
// The gateway speaks Claude's content blocks; this adapter converts:
//   text / tool_use (assistant)  <-> content / tool_calls
//   tool_result (user)           ->  role "tool" messages
//   thinking blocks              ->  dropped (not portable)
// Differences handled: tool call arguments arrive as string fragments
// (OpenAI) or as one object (some Ollama versions).

import { simplifyToolSchemas } from './tools.mjs';
import { callSignal } from './pricing.mjs';

function toOpenAiMessages(system, messages) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (m.role === 'assistant') {
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
      const calls = blocks.filter(b => b.type === 'tool_use').map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      const msg = { role: 'assistant', content: text || null };
      if (calls.length) msg.tool_calls = calls;
      out.push(msg);
    } else {
      // tool results first (they answer the previous assistant message)
      const toolImages = [];
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const parts = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : (b.content || []);
        const content = parts.filter(c => c.type === 'text').map(c => c.text).join('\n');
        const imgs = parts.filter(c => c.type === 'image' && c.source && c.source.type === 'base64');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id,
          content: (b.is_error ? 'ERROR: ' : '') + content + (imgs.length ? `\n(${imgs.length} image(s) in the next message)` : '') });
        for (const c of imgs) toolImages.push({ type: 'image_url', image_url: { url: `data:${c.source.media_type};base64,${c.source.data}` } });
      }
      // a tool message carries text only: the images of view_pages follow as a user message
      if (toolImages.length) out.push({ role: 'user', content: [{ type: 'text', text: 'The images returned by the tool calls above:' }, ...toolImages] });
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
      const images = blocks.filter(b => b.type === 'image' && b.source && b.source.type === 'base64');
      if (images.length) {
        // OpenAI-style parts, in the original order
        const parts = blocks.filter(b => b.type === 'text' || images.includes(b)).map(b => b.type === 'text'
          ? { type: 'text', text: b.text }
          : { type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
        out.push({ role: 'user', content: parts });
      } else if (text) out.push({ role: 'user', content: text });
    }
  }
  return out;
}

// Reads "data: ..." lines of a server-sent event stream.
export async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}

// error kinds for the client (no upstream text: it can contain anything)
export function classifyHttp(e) {
  if (e && e.name === 'TimeoutError') return { code: 'timeout', retryable: true };
  if (e && e.name === 'AbortError') return { code: 'aborted', retryable: false };
  const status = e && typeof e.status === 'number' ? e.status : null;
  if (status === 429) return { code: 'rate_limited', retryable: true };
  if (status === 401 || status === 403) return { code: 'auth', retryable: false };
  if (status && status < 500) return { code: 'bad_request', retryable: false };
  if (status) return { code: 'upstream', retryable: true };
  return { code: 'connection', retryable: true };
}

// Presets (AI_PROVIDER): the same adapter with the service's address and quirks
//   gpt:    OpenAI's API (https://api.openai.com/v1), max_completion_tokens
//   gemini: Google's OpenAI-compatible endpoint for Gemini, simpler tool schemas
export const PRESETS = {
  gpt: { AI_BASE_URL: 'https://api.openai.com/v1', AI_MAX_TOKENS_PARAM: 'max_completion_tokens' },
  gemini: { AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai', AI_TOOL_SCHEMA: 'simple' },
};

export function createOpenAiProvider(env, { fetchImpl = fetch, preset = null } = {}) {
  if (preset) env = { ...PRESETS[preset], ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== '')) };
  const base = (env.AI_BASE_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('AI_PROVIDER=openai needs AI_BASE_URL (e.g. http://localhost:11434/v1 for Ollama)');
  const model = env.AI_MODEL;
  if (!model) throw new Error(`AI_PROVIDER=${preset || 'openai'} needs AI_MODEL` + (preset === 'gemini' ? ' (a Gemini model id)' : preset === 'gpt' ? ' (an OpenAI model id)' : ''));
  // AI_TOOL_SCHEMA=simple: tool definitions without free-form maps (Gemini)
  const simpleSchemas = env.AI_TOOL_SCHEMA === 'simple';
  const key = env.AI_API_KEY || '';
  // Azure OpenAI accepts "api-key: <key>"; everything else "Authorization: Bearer <key>"
  const keyHeader = (env.AI_API_KEY_HEADER || 'authorization').toLowerCase();
  const maxTokens = Number(env.AI_MAX_TOKENS || 16000);
  // newer OpenAI models (and Azure OpenAI for them) take max_completion_tokens instead of max_tokens
  const maxTokensParam = env.AI_MAX_TOKENS_PARAM || 'max_tokens';
  if (!/^(max_tokens|max_completion_tokens)$/.test(maxTokensParam)) throw new Error('AI_MAX_TOKENS_PARAM must be max_tokens or max_completion_tokens');
  // classic Azure OpenAI URLs (/openai/deployments/<name>) need ?api-version=
  const url = base + '/chat/completions' + (env.AI_API_VERSION ? '?api-version=' + encodeURIComponent(env.AI_API_VERSION) : '');
  // more headers for a proxy (LiteLLM tags, a gateway's own key): AI_EXTRA_HEADERS='{"x-litellm-tags":"drawio"}'
  let extraHeaders = {};
  if (env.AI_EXTRA_HEADERS) {
    try { extraHeaders = JSON.parse(env.AI_EXTRA_HEADERS); } catch { throw new Error('AI_EXTRA_HEADERS must be a JSON object'); }
    if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders) ||
        Object.values(extraHeaders).some(v => typeof v !== 'string')) throw new Error('AI_EXTRA_HEADERS must be a JSON object of strings');
  }
  // some servers reject stream_options (then usage is not reported)
  const streamUsage = env.AI_STREAM_USAGE !== '0';

  return {
    name: preset || 'openai',
    // images as data URLs (the model must support vision); no PDF input
    maxTokens,
    accepts: { image: true, pdf: false },
    model,
    async turn({ system, tools, messages, signal, onText }) {
      const headers = { ...extraHeaders, 'content-type': 'application/json' };
      if (key) headers[keyHeader] = keyHeader === 'authorization' ? 'Bearer ' + key : key;
      const call = callSignal(signal, env);
      try {
      const res = await fetchImpl(url, {
        method: 'POST', headers, signal: call.signal,
        body: JSON.stringify({
          model, stream: true, ...(streamUsage ? { stream_options: { include_usage: true } } : {}), [maxTokensParam]: maxTokens,
          messages: toOpenAiMessages(system, messages),
          ...(tools.length ? {
            tools: (simpleSchemas ? simplifyToolSchemas(tools) : tools)
              .map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
            tool_choice: 'auto',
          } : {}),
        }),
      });
      if (!res.ok) {
        const e = new Error('upstream status ' + res.status);
        e.status = res.status;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw e;
      }
      let text = '';
      const calls = []; // by index: { id, name, args (string or object) }
      let finish = null;
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') break;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.usage) {
          // prompt_tokens includes the cached ones; keep input = not cached (as the Claude API reports it)
          const cached = chunk.usage.prompt_tokens_details?.cached_tokens || 0;
          usage.input = Math.max(0, (chunk.usage.prompt_tokens || 0) - cached);
          usage.output = chunk.usage.completion_tokens || 0;
          usage.cacheRead = cached;
        }
        const choice = chunk.choices && chunk.choices[0];
        if (!choice) continue;
        const d = choice.delta || choice.message || {};
        if (typeof d.content === 'string' && d.content) {
          text += d.content;
          try { onText && onText(d.content); } catch { /* ignore */ }
        }
        for (const tc of d.tool_calls || []) {
          const idx = Number.isInteger(tc.index) ? tc.index : calls.length;
          const c = calls[idx] || (calls[idx] = { id: null, name: '', args: '' });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.name += tc.function.name;
          const a = tc.function?.arguments;
          if (a && typeof a === 'object') c.args = a;
          else if (typeof a === 'string') c.args = (typeof c.args === 'string' ? c.args : '') + a;
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
      const content = [];
      if (text) content.push({ type: 'text', text });
      calls.filter(Boolean).forEach((c, i) => {
        let input;
        if (typeof c.args === 'object') input = c.args;
        else {
          try { input = c.args ? JSON.parse(c.args) : {}; } catch { input = { __invalid_json: true }; }
        }
        content.push({ type: 'tool_use', id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, input });
      });
      const stop = finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal'
        : content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      return { content, stop, stopDetails: null, usage };
      } catch (e) { throw call.timedOut(e); }
    },
    classify: classifyHttp,
  };
}

export const _test = { toOpenAiMessages };
