// GPT models in Microsoft Foundry (Azure OpenAI) through the Responses API:
// POST <resource>/openai/v1/responses, with plain fetch and server-sent events.
// Newer GPT models take function tools only here, not in /chat/completions.
//
// Nothing is stored at the provider (store: false), so the model's own output
// items (with its encrypted reasoning) are sent back unchanged on the next
// turn. They travel in the assistant message as one { type: 'openai_items' }
// block next to the text / tool_use blocks the gateway reads.

import { callSignal } from './pricing.mjs';
import { sseData, classifyHttp } from './openai-compat.mjs';

const blocksOf = c => (typeof c === 'string' ? [{ type: 'text', text: c }] : c || []);
const isImage = b => b.type === 'image' && b.source && b.source.type === 'base64';
const part = b => (b.type === 'text' ? { type: 'input_text', text: b.text }
  : { type: 'input_image', detail: 'auto', image_url: `data:${b.source.media_type};base64,${b.source.data}` });

function toInput(messages) {
  const out = [];
  for (const m of messages) {
    const blocks = blocksOf(m.content);
    if (m.role === 'assistant') {
      const own = blocks.find(b => b.type === 'openai_items');
      if (own) { out.push(...own.items); continue; }
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
      if (text) out.push({ role: 'assistant', content: text });
      continue;
    }
    const after = []; // images of view_pages: Azure documents only text as a tool output
    for (const b of blocks.filter(x => x.type === 'tool_result')) {
      const parts = blocksOf(b.content);
      const images = parts.filter(isImage);
      out.push({ type: 'function_call_output', call_id: b.tool_use_id,
        output: (b.is_error ? 'ERROR: ' : '') + parts.filter(c => c.type === 'text').map(c => c.text).join('\n')
          + (images.length ? `\n(${images.length} image(s) in the next message)` : '') });
      after.push(...images);
    }
    if (after.length) after.unshift({ type: 'text', text: 'The images returned by the tool calls above:' });
    const content = [...after, ...blocks.filter(b => b.type === 'text' || isImage(b))].map(part);
    if (content.length) out.push({ role: 'user', content });
  }
  return out;
}

// an error reported inside the stream (HTTP 200), as the HTTP error it stands for
function streamError(err) {
  const kind = `${err?.type || ''} ${err?.code || ''}`;
  const status = /too_many_requests|rate_limit|no_capacity/.test(kind) ? 429 : /forbidden/.test(kind) ? 403
    : /user_error|invalid_|image_/.test(kind) ? 400 : 500;
  return Object.assign(new Error('upstream error in the stream'), { status });
}

export function createFoundryGptProvider(env, { fetchImpl = fetch } = {}) {
  const resource = env.AI_FOUNDRY_RESOURCE;
  if (!resource && !env.AI_BASE_URL) throw new Error('AI_PROVIDER=foundry-gpt needs AI_FOUNDRY_RESOURCE (or AI_BASE_URL)');
  if (!env.AI_BASE_URL && !/^[A-Za-z0-9-]+$/.test(resource)) throw new Error('AI_FOUNDRY_RESOURCE must be the resource name only (<name> in https://<name>.services.ai.azure.com)');
  const key = env.AI_API_KEY;
  if (!key) throw new Error('AI_PROVIDER=foundry-gpt needs AI_API_KEY (the Foundry key)');
  const model = env.AI_MODEL;
  if (!model) throw new Error('AI_PROVIDER=foundry-gpt needs AI_MODEL (the name of the deployment)');
  const url = (env.AI_BASE_URL || `https://${resource}.services.ai.azure.com/openai/v1`).replace(/\/+$/, '') + '/responses';
  const maxTokens = Number(env.AI_MAX_TOKENS || 32000); // reasoning counts as output
  let encrypted = true; // models without reasoning (gpt-4.1, ...) may refuse to include it

  return {
    name: 'foundry-gpt',
    model,
    maxTokens,
    accepts: { image: true, pdf: false }, // PDFs become page text and images here
    async turn({ system, tools, messages, signal, onText }) {
      const call = callSignal(signal, env);
      const send = () => fetchImpl(url, {
        method: 'POST', signal: call.signal, headers: { 'content-type': 'application/json', 'api-key': key },
        body: JSON.stringify({
          model, stream: true, store: false, max_output_tokens: maxTokens,
          instructions: system, input: toInput(messages),
          ...(encrypted ? { include: ['reasoning.encrypted_content'] } : {}),
          // only when set: the accepted values differ by model
          ...(env.AI_EFFORT ? { reasoning: { effort: env.AI_EFFORT } } : {}),
          // strict: false, or the API rewrites the schemas (every field required)
          ...(tools.length ? { tools: tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: false })) } : {}),
        }),
      });
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      try {
        let res = await send();
        let err = res.ok ? null : (await res.json().catch(() => null))?.error;
        if (res.status === 400 && encrypted && /encrypted/i.test(`${err?.message} ${err?.param}`) && !/invalid_encrypted/.test(err?.code)) {
          encrypted = false;
          res = await send();
          err = res.ok ? null : (await res.json().catch(() => null))?.error;
        }
        // the content filter of Azure stopped the request itself
        if (res.status === 400 && err?.code === 'content_filter') return { content: [], stop: 'refusal', stopDetails: null, usage };
        if (!res.ok) throw Object.assign(new Error('upstream status ' + res.status), { status: res.status });

        const items = [];
        let final = null;
        for await (const data of sseData(res.body)) {
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          if (ev.type === 'response.output_text.delta') {
            try { onText && onText(ev.delta); } catch { /* ignore */ }
          } else if (ev.type === 'response.output_item.done') items.push(ev.item);
          else if (ev.type === 'error') throw streamError(ev.error || { code: ev.code });
          else if (ev.type === 'response.failed') throw streamError(ev.response?.error);
          else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') { final = ev.response; break; }
        }
        if (!final) throw new Error('the stream ended before the response was complete');

        const u = final.usage || {};
        // input_tokens includes the cached ones; keep input = neither read from nor written to the cache
        usage.cacheRead = u.input_tokens_details?.cached_tokens || 0;
        usage.cacheWrite = u.input_tokens_details?.cache_write_tokens || 0;
        usage.input = Math.max(0, (u.input_tokens || 0) - usage.cacheRead - usage.cacheWrite);
        usage.output = u.output_tokens || 0;

        const content = [{ type: 'openai_items', items }];
        let refused = final.incomplete_details?.reason === 'content_filter';
        for (const it of items) {
          if (it.type === 'message') {
            const text = (it.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
            if (text) content.push({ type: 'text', text });
            if ((it.content || []).some(c => c.type === 'refusal')) refused = true;
          } else if (it.type === 'function_call') {
            let input;
            try { input = it.arguments ? JSON.parse(it.arguments) : {}; } catch { input = { __invalid_json: true }; }
            content.push({ type: 'tool_use', id: it.call_id, name: it.name, input });
          }
        }
        const stop = refused ? 'refusal' : final.incomplete_details ? 'max_tokens'
          : content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
        return { content, stop, stopDetails: null, usage };
      } catch (e) { throw call.timedOut(e); }
    },
    classify: classifyHttp,
  };
}
