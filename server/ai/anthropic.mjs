// Claude through the Anthropic API (@anthropic-ai/sdk), Amazon Bedrock
// (@anthropic-ai/bedrock-sdk) or Microsoft Foundry (@anthropic-ai/foundry-sdk).
// All take the same Messages API request; only the client and the model id
// differ. AI_BASE_URL also points the Anthropic client at a proxy that speaks
// the Messages API (for example LiteLLM's /v1/messages); AI_THINKING=off and
// AI_EAGER_TOOLS=0 leave out fields such a proxy may not accept.
//
// turn() runs one model turn with streaming and returns the complete
// assistant message (content blocks, stop reason, usage). Text deltas are
// passed to onText as they arrive.

export async function createClaudeProvider(env, { bedrock = false, foundry = false } = {}) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  let client, endpoint = null;
  if (bedrock) {
    let mod;
    try { mod = await import('@anthropic-ai/bedrock-sdk'); } catch {
      throw new Error('AI_PROVIDER=bedrock needs the optional package @anthropic-ai/bedrock-sdk (npm install @anthropic-ai/bedrock-sdk)');
    }
    const region = env.AI_AWS_REGION || env.AWS_REGION;
    if (!region) throw new Error('AI_PROVIDER=bedrock needs AWS_REGION (or AI_AWS_REGION)');
    // credentials: the AWS default chain (IAM role, profile, env).
    // Two endpoints: Mantle (the Messages API on Bedrock) and InvokeModel.
    // Inference-profile ids (jp./global./us. ... or an ARN) only work on
    // InvokeModel, and some accounts only have InvokeModel access.
    endpoint = env.AI_BEDROCK_ENDPOINT
      || (/^(global|us|us-gov|eu|apac|jp|au|ca)\.|^arn:/.test(env.AI_MODEL || '') ? 'invoke' : 'mantle');
    if (endpoint !== 'mantle' && endpoint !== 'invoke') throw new Error('AI_BEDROCK_ENDPOINT must be mantle or invoke');
    const Client = endpoint === 'invoke' ? mod.AnthropicBedrock : mod.AnthropicBedrockMantle;
    client = new Client({ awsRegion: region, maxRetries: 2, timeout: Number(env.AI_TIMEOUT_SEC || 600) * 1000 });
  } else if (foundry) {
    let mod;
    try { mod = await import('@anthropic-ai/foundry-sdk'); } catch {
      throw new Error('AI_PROVIDER=foundry needs the optional package @anthropic-ai/foundry-sdk (npm install @anthropic-ai/foundry-sdk)');
    }
    // the Foundry resource name (https://<resource>.services.ai.azure.com/anthropic/) or its base URL, and the key
    const resource = env.AI_FOUNDRY_RESOURCE;
    const baseURL = env.AI_BASE_URL;
    const apiKey = env.AI_API_KEY;
    if (!resource && !baseURL) throw new Error('AI_PROVIDER=foundry needs AI_FOUNDRY_RESOURCE (or AI_BASE_URL)');
    if (!apiKey) throw new Error('AI_PROVIDER=foundry needs AI_API_KEY (the Foundry key)');
    client = new mod.AnthropicFoundry({ apiKey, ...(baseURL ? { baseURL } : { resource }),
      maxRetries: env.AI_MAX_RETRIES != null ? Number(env.AI_MAX_RETRIES) : 2, timeout: Number(env.AI_TIMEOUT_SEC || 600) * 1000 });
  } else {
    // ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile) from the environment
    client = new Anthropic({
      ...(env.AI_BASE_URL ? { baseURL: env.AI_BASE_URL } : {}),
      maxRetries: env.AI_MAX_RETRIES != null ? Number(env.AI_MAX_RETRIES) : 2,
      timeout: Number(env.AI_TIMEOUT_SEC || 600) * 1000,
    });
  }
  const model = env.AI_MODEL || (bedrock ? 'anthropic.claude-sonnet-5-5' : 'claude-sonnet-5-5');
  const effort = env.AI_EFFORT || 'medium';
  const maxTokens = Number(env.AI_MAX_TOKENS || 32000);
  // Server-side fallback when a safety classifier declines (Anthropic API only;
  // not on Bedrock or Foundry; set AI_FALLBACKS=0 behind a proxy). "default" picks the fallback model by category.
  const fallbacks = !bedrock && !foundry && env.AI_FALLBACKS !== '0';
  const thinking = env.AI_THINKING !== 'off';
  const eager = env.AI_EAGER_TOOLS !== '0';

  return {
    name: bedrock ? 'bedrock' : foundry ? 'foundry' : 'anthropic',
    model,
    maxTokens,
    accepts: { image: true, pdf: true },
    endpoint, // bedrock only: 'mantle' or 'invoke'
    // the exact input tokens of a request (the Claude API and Foundry; Bedrock's
    // InvokeModel has no such operation, so it is left out there)
    ...(bedrock ? {} : { async countTokens({ system, tools, messages }) {
      const r = await client.messages.countTokens({ model, system, ...(tools.length ? { tools } : {}), messages });
      return typeof r.input_tokens === 'number' ? r.input_tokens : null;
    } }),
    async turn({ system, tools, messages, signal, onText }) {
      // A broken tool input (invalid JSON from the model) makes the SDK throw
      // while it streams with eager_input_streaming; that call is made once
      // more without it (then the API checks the JSON before sending it).
      try {
        return await this.turnOnce({ system, tools, messages, signal, onText }, eager);
      } catch (e) {
        if (!eager || !tools.length || e instanceof Anthropic.APIError || (signal && signal.aborted) || !/JSON/i.test(String(e && e.message))) throw e;
        return this.turnOnce({ system, tools, messages, signal, onText }, false);
      }
    },
    async turnOnce({ system, tools, messages, signal, onText }, eagerTools) {
      const params = {
        model,
        max_tokens: maxTokens,
        // the system prompt (and the tools before it) never change: cache them
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        // tool inputs stream as they are generated; they are checked after the
        // turn (tools.mjs), and a turn cut off by max_tokens runs no tool
        ...(tools.length ? { tools: eagerTools ? tools.map(t => ({ ...t, eager_input_streaming: true })) : tools } : {}),
        // cache breakpoints (4 at most): the system prompt, the first message
        // (attached files, the diagram), and the newest message, so that each
        // step of the tool loop reads the earlier steps (page images, tool
        // results) from the cache instead of paying for them again
        messages: messages.map((m, i) => (i !== 0 && i !== messages.length - 1) || !Array.isArray(m.content) || !m.content.length ? m : {
          ...m, content: m.content.map((b, j) => j === m.content.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b),
        }),
        ...(thinking ? { thinking: { type: 'adaptive' }, output_config: { effort } } : {}),
      };
      const stream = fallbacks
        ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
        : client.messages.stream(params, { signal });
      stream.on('text', t => { try { onText && onText(t); } catch { /* ignore */ } });
      let msg;
      try {
        msg = await stream.finalMessage();
      } catch (e) {
        // cut off (stop, timeout): the input it read is known from the start
        // of the stream, the output is not (counted later, see index.mjs)
        const p = stream.currentMessage && stream.currentMessage.usage;
        if (p && e && typeof e === 'object') {
          e.partialUsage = { input: p.input_tokens || 0, output: p.output_tokens || 0,
            cacheRead: p.cache_read_input_tokens || 0, cacheWrite: p.cache_creation_input_tokens || 0 };
        }
        throw e;
      }
      const u = msg.usage || {};
      return {
        // passed back unchanged on the next turn (thinking and fallback blocks included)
        content: msg.content,
        stop: msg.stop_reason,
        stopDetails: msg.stop_details || null,
        usage: { input: u.input_tokens || 0, output: u.output_tokens || 0,
          cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 },
      };
    },
    // error kinds for the client (no upstream text: it can contain anything).
    // The Bedrock client throws the same classes (it builds on this SDK).
    classify(e) {
      if (e instanceof Anthropic.APIUserAbortError || (e && e.name === 'AbortError')) return { code: 'aborted', retryable: false };
      if (e instanceof Anthropic.RateLimitError) return { code: 'rate_limited', retryable: true };
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return { code: 'auth', retryable: false };
      if (e instanceof Anthropic.APIConnectionTimeoutError) return { code: 'timeout', retryable: true };
      if (e instanceof Anthropic.APIConnectionError) return { code: 'connection', retryable: true };
      if (e instanceof Anthropic.APIError) {
        return typeof e.status === 'number' && e.status >= 500 ? { code: 'upstream', retryable: true } : { code: 'bad_request', retryable: false };
      }
      return { code: 'internal', retryable: false };
    },
  };
}
