// GPT in Microsoft Foundry (Responses API) against a scripted fetch: what is
// sent, how the stream is read, and what goes back on the next turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFoundryGptProvider } from './responses.mjs';
import { createAi } from './index.mjs';
import { TOOLS } from './tools.mjs';

const ENV = { AI_FOUNDRY_RESOURCE: 'my-res', AI_API_KEY: 'fk', AI_MODEL: 'my-gpt' };
const ask = [{ role: 'user', content: 'x' }];
const stream = events => new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200 });
const fail = (status, error) => new Response(JSON.stringify({ error }), { status });
const done = (response = {}) => ({ type: 'response.completed', response: { status: 'completed', output: [], ...response } });
const item = it => ({ type: 'response.output_item.done', item: it });
const message = (...content) => item({ type: 'message', id: 'msg_1', role: 'assistant', content });
function scripted(env, ...answers) {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return answers.shift(); };
  return { p: createFoundryGptProvider({ ...ENV, ...env }, { fetchImpl }), seen };
}

test('Foundry GPT: request, streamed text, tool calls, usage; the next turn sends the items back unchanged', async () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' };
  const fc = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'view_pages', arguments: '{"attachment":1,"pages":[2]}', status: 'completed' };
  const { p, seen } = scripted({},
    stream([{ type: 'response.created', response: {} }, item(reasoning),
      { type: 'response.output_text.delta', delta: '見' }, { type: 'response.output_text.delta', delta: 'ます' },
      message({ type: 'output_text', text: '見ます', annotations: [] }), item(fc),
      done({ usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 700, cache_write_tokens: 100 }, output_tokens: 50 } })]),
    stream([message({ type: 'output_text', text: 'ok' }), done()]));
  let streamed = '';
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const messages = [{ role: 'user', content: [{ type: 'text', text: '図' }, img] }];
  const t = await p.turn({ system: 'S', tools: TOOLS, messages, onText: x => { streamed += x; } });
  assert.equal(streamed, '見ます');
  assert.equal(t.stop, 'tool_use');
  assert.deepEqual(t.content.slice(1), [{ type: 'text', text: '見ます' },
    { type: 'tool_use', id: 'call_1', name: 'view_pages', input: { attachment: 1, pages: [2] } }]);
  assert.deepEqual(t.usage, { input: 200, output: 50, cacheRead: 700, cacheWrite: 100 });

  const { url, headers, body } = seen[0];
  assert.equal(url, 'https://my-res.services.ai.azure.com/openai/v1/responses');
  assert.equal(headers['api-key'], 'fk');
  assert.deepEqual([body.model, body.store, body.stream, body.instructions, body.max_output_tokens], ['my-gpt', false, true, 'S', 32000]);
  assert.deepEqual(body.input, [{ role: 'user', content: [{ type: 'input_text', text: '図' },
    { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AAAA' }] }]);
  assert.deepEqual(body.tools[0], { type: 'function', name: TOOLS[0].name, description: TOOLS[0].description, parameters: TOOLS[0].input_schema, strict: false });
  assert.equal('reasoning' in body, false);

  messages.push({ role: 'assistant', content: t.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'Page 2' }, img] }] });
  assert.equal((await p.turn({ system: 'S', tools: TOOLS, messages })).stop, 'end_turn');
  const input = seen[1].body.input;
  assert.deepEqual([input[1], input[2].type, input[3]], [reasoning, 'message', fc]);
  assert.deepEqual(input[4], { type: 'function_call_output', call_id: 'call_1', output: 'Page 2\n(1 image(s) in the next message)' });
  assert.equal(input[5].content[1].type, 'input_image');
});

test('Foundry GPT: AI_EFFORT, AI_BASE_URL, and a model that takes no encrypted reasoning', async () => {
  const { p, seen } = scripted({ AI_EFFORT: 'low', AI_BASE_URL: 'https://r.openai.azure.com/openai/v1/' },
    fail(400, { message: 'Encrypted content is not supported with this model.', param: 'include' }), stream([done()]), stream([done()]));
  await p.turn({ system: 'S', tools: [], messages: ask });
  await p.turn({ system: 'S', tools: [], messages: ask });
  assert.equal(seen[0].url, 'https://r.openai.azure.com/openai/v1/responses');
  assert.deepEqual(seen[0].body.reasoning, { effort: 'low' });
  assert.equal('tools' in seen[0].body, false);
  assert.deepEqual(seen.map(s => 'include' in s.body), [true, false, false]); // asked once, then remembered
});

test('Foundry GPT: cut off, filtered, refused, failed', async () => {
  const turn = (...a) => { const { p } = scripted({}, ...a); return p.turn({ system: 'S', tools: TOOLS, messages: ask }).catch(e => p.classify(e).code); };
  const incomplete = reason => stream([{ type: 'response.incomplete', response: { incomplete_details: { reason } } }]);
  assert.equal((await turn(incomplete('max_output_tokens'))).stop, 'max_tokens');
  assert.equal((await turn(incomplete('content_filter'))).stop, 'refusal');
  assert.equal((await turn(stream([message({ type: 'refusal', refusal: 'no' }), done()]))).stop, 'refusal');
  assert.equal((await turn(fail(400, { code: 'content_filter' }))).stop, 'refusal');
  assert.equal(await turn(fail(400, { code: 'other' })), 'bad_request');
  assert.equal(await turn(fail(401, {})), 'auth');
  assert.equal(await turn(new Response('busy', { status: 503 })), 'upstream');
  assert.equal(await turn(stream([{ type: 'error', error: { type: 'too_many_requests', code: 'no_capacity' } }])), 'rate_limited');
  assert.equal(await turn(stream([{ type: 'response.failed', response: { error: { code: 'server_error' } } }])), 'upstream');
  assert.equal(await turn(stream([{ type: 'response.output_text.delta', delta: 'a' }])), 'connection'); // the stream broke off
  const bad = await turn(stream([item({ type: 'function_call', call_id: 'c', name: 'edit_cells', arguments: '{"ops":[' }), done()]));
  assert.deepEqual(bad.content[1].input, { __invalid_json: true });
});

test('Foundry: both providers start from the same few settings; missing ones turn the AI off', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ai-test-'));
  const start = async env => { const logs = []; const ai = await createAi(env, { dataDir, log: (...a) => logs.push(a.join(' ')) }); return { c: ai.config(), logs: logs.join('\n') }; };
  const gpt = await start({ ...ENV, AI_PROVIDER: 'foundry-gpt' });
  assert.deepEqual([gpt.c.provider, gpt.c.model], ['foundry-gpt', 'my-gpt']);
  const claude = await start({ ...ENV, AI_PROVIDER: 'foundry', AI_MODEL: '' });
  assert.deepEqual([claude.c.provider, claude.c.model], ['foundry', 'claude-sonnet-5-5']);
  for (const k of Object.keys(ENV)) {
    const r = await start({ ...ENV, [k]: '', AI_PROVIDER: 'foundry-gpt' });
    assert.equal(r.c.enabled, false);
    assert.match(r.logs, new RegExp(k));
  }
  assert.match((await start({ ...ENV, AI_PROVIDER: 'foundry-gpt', AI_FOUNDRY_RESOURCE: 'https://x.azure.com' })).logs, /resource name only/);
});
