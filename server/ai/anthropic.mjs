// Claude through the Anthropic API (@anthropic-ai/sdk) or Amazon Bedrock
// (@anthropic-ai/bedrock-sdk, Mantle endpoint). Both take the same Messages
// API request; only the client and the model id differ.
//
// turn() runs one model turn with streaming and returns the complete
// assistant message (content blocks, stop reason, usage). Text deltas are
// passed to onText as they arrive.

export async function createClaudeProvider(env, { bedrock = false } = {}) {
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
    client = new Client({ awsRegion: region, maxRetries: 2 });
  } else {
    // ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile) from the environment
    client = new Anthropic({
      ...(env.AI_BASE_URL ? { baseURL: env.AI_BASE_URL } : {}),
      maxRetries: env.AI_MAX_RETRIES != null ? Number(env.AI_MAX_RETRIES) : 2,
      timeout: 10 * 60 * 1000,
    });
  }
  const model = env.AI_MODEL || (bedrock ? 'anthropic.claude-sonnet-5-5' : 'claude-sonnet-5-5');
  const effort = env.AI_EFFORT || 'medium';
  const maxTokens = Number(env.AI_MAX_TOKENS || 32000);
  // Server-side fallback when a safety classifier declines (Anthropic API only;
  // not available on Bedrock). "default" picks the fallback model by category.
  const fallbacks = !bedrock && env.AI_FALLBACKS !== '0';

  return {
    name: bedrock ? 'bedrock' : 'anthropic',
    model,
    accepts: { image: true, pdf: true },
    endpoint, // bedrock only: 'mantle' or 'invoke'
    async turn({ system, tools, messages, signal, onText }) {
      const params = {
        model,
        max_tokens: maxTokens,
        // the system prompt (and the tools before it) never change: cache them
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        // tool inputs stream as they are generated; they are checked after the
        // turn (tools.mjs), and a turn cut off by max_tokens runs no tool
        tools: tools.map(t => ({ ...t, eager_input_streaming: true })),
        // the first message (attached files, the diagram) is the same on every
        // step of the tool loop: cache it too
        messages: messages.map((m, i) => i !== 0 || !Array.isArray(m.content) || !m.content.length ? m : {
          ...m, content: m.content.map((b, j) => j === m.content.length - 1 ? { ...b, cache_control: { type: 'ephemeral' } } : b),
        }),
        thinking: { type: 'adaptive' },
        output_config: { effort },
      };
      const stream = fallbacks
        ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
        : client.messages.stream(params, { signal });
      stream.on('text', t => { try { onText && onText(t); } catch { /* ignore */ } });
      const msg = await stream.finalMessage();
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
      if (e instanceof Anthropic.APIConnectionError) return { code: 'connection', retryable: true };
      if (e instanceof Anthropic.APIError) {
        return typeof e.status === 'number' && e.status >= 500 ? { code: 'upstream', retryable: true } : { code: 'bad_request', retryable: false };
      }
      return { code: 'internal', retryable: false };
    },
  };
}
