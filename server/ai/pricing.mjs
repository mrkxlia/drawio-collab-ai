// What a run cost: tokens times the model's list price (USD per million
// tokens). An estimate: discounts, batch, regional surcharges and tiered
// prices are not counted. AI_PRICE overrides the table (and gives a price to
// models the table does not know):
//   AI_PRICE=input,output[,cacheWrite[,cacheRead]]   e.g. AI_PRICE=3,15,3.75,0.3
// Usage is { input, output, cacheRead, cacheWrite } with input = tokens read
// that were neither read from nor written to the cache.

// [match on the model id, [input, output, cache write (5 min), cache read]]
// Claude prices: Anthropic's list prices (cache write = 1.25 x input).
const TABLE = [
  [/claude-fable-5-2/, [8, 40, 10, 0.2]],
  [/claude-fable-5-1|claude-mythos-5-1/, [10, 50, 12.5, 0.25]],
  [/claude-fable-5|claude-mythos-5/, [10, 50, 12.5, 1]],
  [/claude-opus-5-5/, [4, 20, 5, 0.2]],
  [/claude-opus-5|claude-opus-4-[5-8]/, [5, 25, 6.25, 0.5]],
  [/claude-sonnet-5-5/, [2, 10, 2.5, 0.1]],
  [/claude-sonnet-5/, [2, 10, 2.5, 0.2]],
  [/claude-sonnet-4/, [3, 15, 3.75, 0.3]],
  [/claude-haiku-5-5/, [0.1, 0.5, 0.125, 0.01]], // prompts up to 100K tokens
  [/claude-haiku-4-5/, [1, 5, 1.25, 0.1]],
];

function parseEnvPrice(s) {
  if (!s) return null;
  const n = String(s).split(',').map(x => Number(x.trim()));
  if (n.length < 2 || n.some(x => !Number.isFinite(x) || x < 0)) throw new Error('AI_PRICE must be input,output[,cacheWrite[,cacheRead]] in USD per million tokens');
  return [n[0], n[1], n[2] ?? n[0] * 1.25, n[3] ?? n[0] * 0.1];
}

// -> { price: [in, out, cw, cr] | null, source: 'env' | 'table' | null }
export function priceFor(model, env = {}) {
  const p = parseEnvPrice(env.AI_PRICE);
  if (p) return { price: p, source: 'env' };
  // "jp.anthropic.claude-sonnet-4-6", "anthropic.claude-sonnet-5-5", "claude-sonnet-5-5-20261001", ...
  const id = String(model || '').toLowerCase();
  for (const [re, price] of TABLE) if (re.test(id)) return { price, source: 'table' };
  return { price: null, source: null };
}

export function costOf(usage, price) {
  if (!price || !usage) return null;
  const [i, o, cw, cr] = price;
  const usd = ((usage.input || 0) * i + (usage.output || 0) * o + (usage.cacheWrite || 0) * cw + (usage.cacheRead || 0) * cr) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

// One model call may take at most AI_TIMEOUT_SEC (default 600): a model that
// hangs would otherwise keep the room's AI busy until someone presses stop.
export function callSignal(signal, env) {
  const timer = AbortSignal.timeout(Number(env.AI_TIMEOUT_SEC || 600) * 1000);
  return { signal: signal ? AbortSignal.any([signal, timer]) : timer,
    timedOut: e => (timer.aborted && !(signal && signal.aborted) ? Object.assign(new Error('the model did not answer in time'), { name: 'TimeoutError', cause: e }) : e) };
}
