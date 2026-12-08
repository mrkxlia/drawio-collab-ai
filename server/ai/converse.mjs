// Any model on Amazon Bedrock through the Converse API (Amazon Nova, OpenAI
// gpt-oss, Qwen, Mistral, DeepSeek, Kimi, Claude, ...): one request format
// and tool use for all of them. The messages stay in the internal format
// (Claude content blocks) and are converted here.
//
//   AI_PROVIDER=bedrock-converse AWS_REGION=ap-northeast-1 AI_MODEL=jp.amazon.nova-2-lite-v1:0
//
// Credentials: the AWS default chain (IAM role, profile, environment).
// Uses @aws-sdk/client-bedrock-runtime (installed with @anthropic-ai/bedrock-sdk).
import { callSignal } from './pricing.mjs';

const IMAGE_FORMATS = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };

// Bedrock allows letters, digits, spaces, hyphens, parentheses and brackets in
// document names (and no two spaces in a row)
const docName = (s, i) => (String(s || '').replace(/[^A-Za-z0-9 ()[\]-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)) || `document-${i + 1}`;

// internal messages -> Converse messages
export function toConverse(messages, { cache = false, toolStatus = false, toolImages = true } = {}) {
  let docs = 0;
  const out = messages.map((m, mi) => {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    const content = [];
    const looseImages = []; // page images for models that take no image in a tool result
    for (const b of blocks) {
      if (b.type === 'text') { if (b.text) content.push({ text: b.text }); }
      else if (b.type === 'image' && b.source && b.source.type === 'base64') {
        content.push({ image: { format: IMAGE_FORMATS[b.source.media_type] || 'png', source: { bytes: Buffer.from(b.source.data, 'base64') } } });
      } else if (b.type === 'document' && b.source && b.source.type === 'base64') {
        content.push({ document: { format: 'pdf', name: docName(b.title, docs++), source: { bytes: Buffer.from(b.source.data, 'base64') } } });
      } else if (b.type === 'tool_use') {
        content.push({ toolUse: { toolUseId: b.id, name: b.name, input: b.input ?? {} } });
      } else if (b.type === 'tool_result') {
        const parts = typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : (b.content || []);
        const text = parts.filter(c => c.type === 'text').map(c => c.text).join('\n');
        // page images of view_pages go into the tool result
        const images = parts.filter(c => c.type === 'image' && c.source && c.source.type === 'base64')
          .map(c => ({ image: { format: IMAGE_FORMATS[c.source.media_type] || 'png', source: { bytes: Buffer.from(c.source.data, 'base64') } } }));
        const r = { toolUseId: b.tool_use_id, content: [{ text: (b.is_error && !toolStatus ? 'ERROR: ' : '') + (text || '(empty)') +
          (images.length && !toolImages ? `\n(${images.length} image(s) after the tool results)` : '') }, ...(toolImages ? images : [])] };
        if (!toolImages) looseImages.push(...images);
        // "status" is only accepted by some models (Claude); others get the ERROR: prefix
        if (b.is_error && toolStatus) r.status = 'error';
        content.push({ toolResult: r });
      }
      // thinking / reasoning blocks are not sent back
    }
    // Claude and Nova take images inside a tool result; other models (Qwen, ...) refuse them there
    if (looseImages.length) content.push({ text: 'The images returned by the tool calls above:' }, ...looseImages);
    if (!content.length) content.push({ text: '(empty)' });
    // the first message (attachments, the diagram) and the newest one: each
    // step reads the earlier ones from the cache
    if ((mi === 0 || mi === messages.length - 1) && cache) content.push({ cachePoint: { type: 'default' } });
    return { role: m.role, content };
  });
  return out;
}

export async function createConverseProvider(env, { client: injected } = {}) {
  const model = env.AI_MODEL;
  if (!model) throw new Error('AI_PROVIDER=bedrock-converse needs AI_MODEL (a Bedrock model or inference profile id)');
  let client = injected, Command;
  if (!client) {
    let mod;
    try { mod = await import('@aws-sdk/client-bedrock-runtime'); } catch {
      throw new Error('AI_PROVIDER=bedrock-converse needs the package @aws-sdk/client-bedrock-runtime (npm install @anthropic-ai/bedrock-sdk installs it)');
    }
    const region = env.AI_AWS_REGION || env.AWS_REGION;
    if (!region) throw new Error('AI_PROVIDER=bedrock-converse needs AWS_REGION (or AI_AWS_REGION)');
    client = new mod.BedrockRuntimeClient({ region, maxAttempts: 3 });
    Command = mod.ConverseStreamCommand;
  }
  const maxTokens = Number(env.AI_MAX_TOKENS || 8192);
  const isClaude = /anthropic\./.test(model);
  // prompt caching: Claude and Amazon Nova accept cache points; others reject them
  const cache = env.AI_CACHE != null ? env.AI_CACHE === '1' : /anthropic\.|amazon\.nova/.test(model);

  return {
    name: 'bedrock-converse',
    model,
    maxTokens,
    accepts: { image: true, pdf: true },
    async turn({ system, tools, messages, signal, onText }) {
      const input = {
        modelId: model,
        system: [{ text: system }, ...(cache ? [{ cachePoint: { type: 'default' } }] : [])],
        messages: toConverse(messages, { cache, toolStatus: isClaude, toolImages: isClaude || /amazon\.nova/.test(model) }),
        inferenceConfig: { maxTokens },
        ...(tools.length ? { toolConfig: { tools: tools.map(t => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.input_schema } } })) } } : {}),
      };
      const call = callSignal(signal, env);
      try {
      const res = injected ? await client.send({ input }, { abortSignal: call.signal })
        : await client.send(new Command(input), { abortSignal: call.signal });
      const blocks = []; // by contentBlockIndex: { text } | { toolUse: { id, name, json } }
      let stop = null;
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for await (const ev of res.stream) {
        if (ev.contentBlockStart) {
          const tu = ev.contentBlockStart.start && ev.contentBlockStart.start.toolUse;
          if (tu) blocks[ev.contentBlockStart.contentBlockIndex] = { tool: { id: tu.toolUseId, name: tu.name, json: '' } };
        } else if (ev.contentBlockDelta) {
          const i = ev.contentBlockDelta.contentBlockIndex, d = ev.contentBlockDelta.delta || {};
          if (typeof d.text === 'string') {
            const b = blocks[i] || (blocks[i] = { text: '' });
            if (b.text != null) b.text += d.text;
            try { onText && onText(d.text); } catch { /* ignore */ }
          } else if (d.toolUse) {
            const b = blocks[i] || (blocks[i] = { tool: { id: null, name: '', json: '' } });
            if (b.tool) b.tool.json += d.toolUse.input || '';
          }
          // reasoningContent deltas are the model's thinking: not shown, not sent back
        } else if (ev.messageStop) {
          stop = ev.messageStop.stopReason;
        } else if (ev.metadata && ev.metadata.usage) {
          const u = ev.metadata.usage;
          usage.input = u.inputTokens || 0;
          usage.output = u.outputTokens || 0;
          usage.cacheRead = u.cacheReadInputTokens || 0;
          usage.cacheWrite = u.cacheWriteInputTokens || 0;
        } else {
          // an error inside the stream (throttling, model error, ...)
          const k = Object.keys(ev).find(n => /Exception$/.test(n));
          if (k) throw Object.assign(new Error(ev[k].message || k), { name: k.charAt(0).toUpperCase() + k.slice(1) });
        }
      }
      const content = [];
      blocks.filter(Boolean).forEach((b, i) => {
        if (b.text) content.push({ type: 'text', text: b.text });
        else if (b.tool) {
          let input;
          try { input = b.tool.json ? JSON.parse(b.tool.json) : {}; } catch { input = { __invalid_json: true }; }
          content.push({ type: 'tool_use', id: b.tool.id || `tooluse_${Date.now().toString(36)}_${i}`, name: b.tool.name, input });
        }
      });
      const s = stop === 'tool_use' || content.some(b => b.type === 'tool_use') ? 'tool_use'
        : stop === 'max_tokens' ? 'max_tokens'
        : stop === 'content_filtered' || stop === 'guardrail_intervened' ? 'refusal' : 'end_turn';
      return { content, stop: s, stopDetails: stop && s === 'refusal' ? { type: stop } : null, usage };
      } catch (e) { throw call.timedOut(e); }
    },
    classify(e) {
      const n = (e && e.name) || '';
      if (n === 'TimeoutError') return { code: 'timeout', retryable: true };
      if (n === 'AbortError') return { code: 'aborted', retryable: false };
      if (/Throttling|TooManyRequests|ServiceQuota/.test(n)) return { code: 'rate_limited', retryable: true };
      if (/AccessDenied|UnrecognizedClient|ExpiredToken|InvalidSignature|CredentialsProvider/.test(n)) return { code: 'auth', retryable: false };
      if (/Validation|ResourceNotFound|ModelNotReady/.test(n)) {
        // e.g. a model that reads no images or documents
        if (/image|document|media|modalit/i.test(e.message || '')) return { code: 'unsupported_input', retryable: false };
        return { code: 'bad_request', retryable: false };
      }
      if (/ServiceUnavailable|InternalServer|ModelError|ModelTimeout|ModelStreamError/.test(n)) return { code: 'upstream', retryable: true };
      if (/ECONN|ENOTFOUND|ETIMEDOUT|socket|network/i.test((e && (e.code || e.message)) || '')) return { code: 'connection', retryable: true };
      return { code: 'internal', retryable: false };
    },
  };
}
