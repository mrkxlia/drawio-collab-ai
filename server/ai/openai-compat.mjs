// OpenAI-compatible /chat/completions (Azure OpenAI v1, Ollama, vLLM,
// LiteLLM, ...), with plain fetch and server-sent events.
//
// The gateway speaks Claude's content blocks; this adapter converts:
//   text / tool_use (assistant)  <-> content / tool_calls
//   tool_result (user)           ->  role "tool" messages
//   thinking blocks              ->  dropped (not portable)
// Differences handled: tool call arguments arrive as string fragments
// (OpenAI) or as one object (some Ollama versions).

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
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const content = typeof b.content === 'string' ? b.content
          : (b.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: (b.is_error ? 'ERROR: ' : '') + content });
      }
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
async function* sseData(body) {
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

export function createOpenAiProvider(env, { fetchImpl = fetch } = {}) {
  const base = (env.AI_BASE_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('AI_PROVIDER=openai needs AI_BASE_URL (e.g. http://localhost:11434/v1 for Ollama)');
  const model = env.AI_MODEL;
  if (!model) throw new Error('AI_PROVIDER=openai needs AI_MODEL');
  const key = env.AI_API_KEY || '';
  // Azure OpenAI accepts "api-key: <key>"; everything else "Authorization: Bearer <key>"
  const keyHeader = (env.AI_API_KEY_HEADER || 'authorization').toLowerCase();
  const maxTokens = Number(env.AI_MAX_TOKENS || 16000);

  return {
    name: 'openai',
    // images as data URLs (the model must support vision); no PDF input
    accepts: { image: true, pdf: false },
    model,
    async turn({ system, tools, messages, signal, onText }) {
      const headers = { 'content-type': 'application/json' };
      if (key) headers[keyHeader] = keyHeader === 'authorization' ? 'Bearer ' + key : key;
      const res = await fetchImpl(base + '/chat/completions', {
        method: 'POST', headers, signal,
        body: JSON.stringify({
          model, stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens,
          messages: toOpenAiMessages(system, messages),
          tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })),
          tool_choice: 'auto',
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
          usage.input = chunk.usage.prompt_tokens || 0;
          usage.output = chunk.usage.completion_tokens || 0;
          usage.cacheRead = chunk.usage.prompt_tokens_details?.cached_tokens || 0;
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
    },
    classify(e) {
      if (e && e.name === 'AbortError') return { code: 'aborted', retryable: false };
      const status = e && typeof e.status === 'number' ? e.status : null;
      if (status === 429) return { code: 'rate_limited', retryable: true };
      if (status === 401 || status === 403) return { code: 'auth', retryable: false };
      if (status && status < 500) return { code: 'bad_request', retryable: false };
      if (status) return { code: 'upstream', retryable: true };
      return { code: 'connection', retryable: true };
    },
  };
}

export const _test = { toOpenAiMessages };
