// node --test server/ai/
// Unit and contract tests of the AI gateway parts (no real model is called):
// the provider adapters run against small fake HTTP servers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { checkEditCells, TOOLS, parseStyle } from './tools.mjs';
import { searchShapes, getShape } from './shapes.mjs';
import { createClaudeProvider } from './anthropic.mjs';
import { createOpenAiProvider, _test as oa } from './openai-compat.mjs';

// ---------- fake server ----------
async function fakeServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const r = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null };
      requests.push(r);
      handler(r, res, requests.length);
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise(r => server.close(r)) };
}
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [ev, data] of events) res.write((ev ? `event: ${ev}\n` : '') + `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
  res.end();
};

// ---------- tools ----------
test('edit_cells: valid adds, updates and deletes are accepted and normalized', () => {
  const known = new Map([['c1', 'v'], ['c2', 'v'], ['c3', 'e']]);
  const r = checkEditCells({ ops: [
    { op: 'add', id: 'n1', shape: 'aws4/ec2', x: 10, y: 20, label: 'web' },
    { op: 'add', id: 'n2', type: 'edge', source: 'n1', target: 'c1', style: 'edgeStyle=orthogonalEdgeStyle;html=1;' },
    { op: 'update', id: 'c2', label: 'new', style_set: { fillColor: '#ff0000', strokeWidth: 2 }, style_unset: ['dashed'] },
    { op: 'delete', id: 'c3' },
  ] }, known);
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  assert.equal(r.ops.length, 4);
  assert.match(r.ops[0].style, /resIcon=mxgraph\.aws4\.ec2/);
  assert.equal(r.ops[0].w, 78); // size from the catalog
  assert.equal(r.ops[2].style_set.strokeWidth, '2');
  assert.equal(known.get('n1'), 'v');
  assert.equal(known.get('n2'), 'e');
  assert.equal(known.has('c3'), false);
});

test('edit_cells: a call with any bad operation is rejected as a whole', () => {
  const known = new Map([['c1', 'v']]);
  const cases = [
    [{ op: 'add', id: 'n1', shape: 'aws4/no_such_icon', x: 0, y: 0 }, /unknown shape .*did you mean/],
    [{ op: 'add', id: 'n1', style: 'shape=image;image=https://evil.example/x.svg;', x: 0, y: 0 }, /image/],
    [{ op: 'add', id: 'n1', style: 'rounded=1;link=javascript:alert(1);', x: 0, y: 0 }, /link/],
    [{ op: 'add', id: 'n1', style: 'fillColor=url(javascript:x);', x: 0, y: 0 }, /not allowed/],
    [{ op: 'add', id: 'n1', style: 'rounded=1;', x: 0, y: 0, label: '<img src=x onerror=alert(1)>' }, /markup or script/],
    [{ op: 'add', id: 'n1', style: 'rounded=1;', x: 0, y: 0, label: 'click <script>alert(1)</script>' }, /markup or script/],
    [{ op: 'add', id: 'n1', type: 'edge', source: 'c1', target: 'nope' }, /target/],
    [{ op: 'add', id: 'c1', style: 'rounded=1;', x: 0, y: 0 }, /already exists/],
    [{ op: 'add', id: 'n1', style: 'rounded=1;', x: Infinity, y: 0 }, /finite/],
    [{ op: 'update', id: 'zz', label: 'x' }, /unknown id/],
    [{ op: 'update', id: 'c1', style_set: { image: 'img/lib/azure2/x.svg' } }, /image/],
    [{ op: 'update', id: 'c1', style: 'rounded=1;' }, /style_set/],
    [{ op: 'update', id: 'c1' }, /without any change/],
    [{ op: 'delete', id: '../../etc' }, /id must match/],
  ];
  for (const [op, re] of cases) {
    const r = checkEditCells({ ops: [{ op: 'add', id: 'ok1', style: 'rounded=1;', x: 0, y: 0 }, op] }, known);
    assert.ok(r.errors, 'should reject ' + JSON.stringify(op));
    assert.match(r.errors.join('\n'), re, JSON.stringify(op));
    assert.equal(known.has('ok1'), false, 'nothing of a rejected call is kept');
  }
  assert.match(checkEditCells({ ops: Array.from({ length: 61 }, (_, i) => ({ op: 'delete', id: 'c' + i })) }, known).errors[0], /at most 60/);
  assert.match(checkEditCells({ ops: [] }, known).errors[0], /non-empty/);
});

test('edit_cells: the run limit counts operations of earlier calls', () => {
  const r = checkEditCells({ ops: [{ op: 'add', id: 'n1', style: 'rounded=1;', x: 0, y: 0 }] }, new Map(), 400);
  assert.match(r.errors[0], /at most 400/);
});

test('every catalog style passes the style check (so catalog shapes can always be added)', () => {
  const { shapes } = JSON.parse(readFileSync(new URL('./shapes.json', import.meta.url)));
  assert.ok(shapes.length > 1000, 'catalog has ' + shapes.length + ' shapes');
  const bad = [];
  for (const s of shapes) {
    const r = checkEditCells({ ops: s.edge
      ? [{ op: 'add', id: 'n1', type: 'edge', shape: s.name, source: 'c1', target: 'c1' }]
      : [{ op: 'add', id: 'n1', shape: s.name, x: 0, y: 0 }] }, new Map([['c1', 'v']]));
    if (r.errors) bad.push(s.name + ': ' + r.errors[0]);
  }
  assert.deepEqual(bad.slice(0, 10), []);
});

test('search_shapes finds cloud icons by English keywords', () => {
  assert.equal(searchShapes('aws ec2')[0].name, 'aws4/ec2');
  assert.ok(searchShapes('application load balancer').some(s => s.name === 'aws4/application_load_balancer'));
  assert.ok(searchShapes('azure virtual machine').some(s => s.name === 'azure/virtual_machine'));
  assert.ok(searchShapes('flowchart decision').some(s => s.name === 'flowchart/decision'));
  assert.deepEqual(searchShapes(''), []);
  assert.ok(searchShapes('aws database', 5).length <= 5);
  assert.ok(getShape('general/rectangle'));
});

test('tool definitions are plain JSON schemas', () => {
  for (const t of TOOLS) {
    assert.equal(t.input_schema.type, 'object');
    assert.ok(t.description.length > 50);
  }
  assert.deepEqual(parseStyle('a=1;b;c=x=y;'), [['a', '1'], ['b', null], ['c', 'x=y']]);
});

// ---------- Anthropic adapter ----------
function anthropicEvents(blocks, stop) {
  const ev = [['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant',
    model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } }]];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      ev.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      for (const piece of b.text.match(/.{1,4}/gs)) {
        ev.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } }]);
      }
    } else {
      ev.push(['content_block_start', { type: 'content_block_start', index,
        content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }]);
      const json = JSON.stringify(b.input);
      for (const piece of json.match(/.{1,7}/gs)) {
        ev.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } }]);
      }
    }
    ev.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  ev.push(['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 42 } }]);
  ev.push(['message_stop', { type: 'message_stop' }]);
  return ev;
}

test('Anthropic adapter: request shape, streamed text and tool input fragments', async () => {
  const input = { ops: [{ op: 'add', id: 'n1', shape: 'aws4/ec2', x: 1, y: 2, label: 'ウェブ' }] };
  const srv = await fakeServer((r, res) => sse(res, anthropicEvents([
    { type: 'text', text: 'EC2 を追加します。' },
    { type: 'tool_use', id: 'toolu_1', name: 'edit_cells', input },
  ], 'tool_use')));
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const p = await createClaudeProvider({ AI_BASE_URL: srv.url, AI_MAX_RETRIES: '0' });
    let streamed = '';
    const turn = await p.turn({ system: 'SYS', tools: TOOLS, messages: [{ role: 'user', content: 'hi' }], onText: t => { streamed += t; } });
    assert.equal(streamed, 'EC2 を追加します。');
    assert.equal(turn.stop, 'tool_use');
    const call = turn.content.find(b => b.type === 'tool_use');
    assert.deepEqual(call.input, input);
    assert.deepEqual(turn.usage, { input: 120, output: 42, cacheRead: 100, cacheWrite: 0 });

    const req = srv.requests[0];
    assert.match(req.url, /\/v1\/messages/);
    assert.equal(req.body.model, 'claude-sonnet-5-5');
    assert.equal(req.body.stream, true);
    assert.deepEqual(req.body.thinking, { type: 'adaptive' });
    assert.deepEqual(req.body.output_config, { effort: 'medium' });
    assert.equal(req.body.fallbacks, 'default');
    assert.match(req.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
    assert.deepEqual(req.body.system[0].cache_control, { type: 'ephemeral' });
    assert.ok(req.body.tools.every(t => t.eager_input_streaming === true));
    for (const k of ['temperature', 'top_p', 'top_k', 'tool_choice']) assert.equal(k in req.body, false, k);
    // the key is sent as x-api-key or (SDK 1.x) as a bearer token
    assert.ok(req.headers['x-api-key'] === 'sk-test' || req.headers.authorization === 'Bearer sk-test');
  } finally {
    await srv.close();
  }
});

test('Anthropic adapter: AI_FALLBACKS=0, AI_MODEL and AI_EFFORT', async () => {
  const srv = await fakeServer((r, res) => sse(res, anthropicEvents([{ type: 'text', text: 'ok' }], 'end_turn')));
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const p = await createClaudeProvider({ AI_BASE_URL: srv.url, AI_FALLBACKS: '0', AI_MODEL: 'claude-opus-5-5', AI_EFFORT: 'low' });
    const turn = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }] });
    assert.equal(turn.stop, 'end_turn');
    const req = srv.requests[0];
    assert.equal(req.body.model, 'claude-opus-5-5');
    assert.equal(req.body.output_config.effort, 'low');
    assert.equal('fallbacks' in req.body, false);
    assert.equal(req.headers['anthropic-beta'], undefined);
  } finally {
    await srv.close();
  }
});

test('Anthropic adapter: errors are classified without upstream text', async () => {
  const srv = await fakeServer((r, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }));
  });
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const p = await createClaudeProvider({ AI_BASE_URL: srv.url, AI_MAX_RETRIES: '0' });
    const err = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }] }).catch(e => e);
    assert.deepEqual(p.classify(err), { code: 'rate_limited', retryable: true });
    const ctrl = new AbortController();
    const pending = p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }], signal: ctrl.signal });
    ctrl.abort();
    assert.equal(p.classify(await pending.catch(e => e)).code, 'aborted');
  } finally {
    await srv.close();
  }
});

test('Bedrock adapter: endpoint follows the model id (inference profiles need InvokeModel)', async () => {
  const mk = env => createClaudeProvider({ AWS_REGION: 'ap-northeast-1', ...env }, { bedrock: true });
  assert.equal((await mk({})).endpoint, 'mantle');
  assert.equal((await mk({})).model, 'anthropic.claude-sonnet-5-5');
  assert.equal((await mk({ AI_MODEL: 'jp.anthropic.claude-sonnet-4-6' })).endpoint, 'invoke');
  assert.equal((await mk({ AI_MODEL: 'global.anthropic.claude-sonnet-5-5' })).endpoint, 'invoke');
  assert.equal((await mk({ AI_MODEL: 'anthropic.claude-sonnet-5-5', AI_BEDROCK_ENDPOINT: 'invoke' })).endpoint, 'invoke');
  await assert.rejects(mk({ AI_BEDROCK_ENDPOINT: 'x' }), /mantle or invoke/);
  await assert.rejects(createClaudeProvider({}, { bedrock: true }), /AWS_REGION/);
});

// ---------- OpenAI-compatible adapter ----------
test('OpenAI adapter: message conversion', () => {
  const msgs = oa.toOpenAiMessages('SYS', [
    { role: 'user', content: [{ type: 'text', text: 'draw' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 't1', name: 'edit_cells', input: { ops: [] } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'bad', is_error: true }] },
  ]);
  assert.deepEqual(msgs, [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'draw' },
    { role: 'assistant', content: 'ok', tool_calls: [{ id: 't1', type: 'function', function: { name: 'edit_cells', arguments: '{"ops":[]}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'ERROR: bad' },
  ]);
});

test('OpenAI adapter: streamed text, tool call fragments, usage and the key header', async () => {
  const args = JSON.stringify({ query: 'aws ec2' });
  const srv = await fakeServer((r, res) => sse(res, [
    [null, { choices: [{ index: 0, delta: { role: 'assistant', content: '探し' } }] }],
    [null, { choices: [{ index: 0, delta: { content: 'ます' } }] }],
    [null, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'search_shapes', arguments: args.slice(0, 5) } }] } }] }],
    [null, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] }],
    [null, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }],
    [null, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } }],
    [null, '[DONE]'],
  ]));
  try {
    const p = createOpenAiProvider({ AI_BASE_URL: srv.url + '/v1', AI_MODEL: 'gpt-x', AI_API_KEY: 'k1', AI_API_KEY_HEADER: 'api-key' });
    let streamed = '';
    const turn = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }], onText: t => { streamed += t; } });
    assert.equal(streamed, '探します');
    assert.equal(turn.stop, 'tool_use');
    assert.deepEqual(turn.content[1], { type: 'tool_use', id: 'call_1', name: 'search_shapes', input: { query: 'aws ec2' } });
    assert.deepEqual(turn.usage, { input: 50, output: 7, cacheRead: 0, cacheWrite: 0 });
    const req = srv.requests[0];
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers['api-key'], 'k1');
    assert.equal(req.body.tools[0].type, 'function');
    assert.equal(req.body.tools[0].function.name, 'search_shapes');
  } finally {
    await srv.close();
  }
});

test('OpenAI adapter: arguments as an object (Ollama), length stop, HTTP errors', async () => {
  let n = 0;
  const srv = await fakeServer((r, res) => {
    n++;
    if (n === 1) return sse(res, [[null, { choices: [{ index: 0, delta: { tool_calls: [{ function: { name: 'edit_cells', arguments: { ops: [] } } }] }, finish_reason: 'tool_calls' }] }]]);
    if (n === 2) return sse(res, [[null, { choices: [{ index: 0, delta: { content: 'abc' }, finish_reason: 'length' }] }]]);
    res.writeHead(401); res.end('{}');
  });
  try {
    const p = createOpenAiProvider({ AI_BASE_URL: srv.url, AI_MODEL: 'llama' });
    const t1 = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }] });
    assert.deepEqual(t1.content[0].input, { ops: [] });
    assert.equal(t1.content[0].name, 'edit_cells');
    const t2 = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }] });
    assert.equal(t2.stop, 'max_tokens');
    const e = await p.turn({ system: 'S', tools: TOOLS, messages: [{ role: 'user', content: 'x' }] }).catch(x => x);
    assert.deepEqual(p.classify(e), { code: 'auth', retryable: false });
    assert.equal(srv.requests[0].headers.authorization, undefined); // no key configured
  } finally {
    await srv.close();
  }
});

// ---------- attached files ----------
import { readAttachments, checkAttachmentList, AttachmentError, LIMITS } from './attachments.mjs';
import { zipSync, strToU8 } from 'fflate';

const FIX = new URL('../../tests/fixtures/ai/', import.meta.url);
const fixture = name => ({ name, data: readFileSync(new URL(name, FIX)).toString('base64') });
const attText = r => r.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
const failsWith = (list, code, opts) => assert.throws(() => readAttachments(list, opts), e => e instanceof AttachmentError && e.code === code);

test('attachments: pptx slides become shapes with positions, connectors and pictures', () => {
  for (const name of ['arch.pptx', 'arch-lo.pptx']) { // python-pptx and LibreOffice output
    const r = readAttachments([fixture(name)]);
    const t = attText(r);
    assert.match(t, /type="pptx" slide_px="960x540" slides="2"/, name);
    assert.match(t, /--- slide 1 ---[\s\S]*--- slide 2 ---/, name);
    // grouped shapes are placed on the slide (group transform applied)
    assert.match(t, /\[shape id=\d+ rect x=440 y=150 w=120 h=60\] Web-1 \/ AZ-a/, name);
    assert.match(t, /\[shape id=\d+ cloud x=30 y=220 w=120 h=80\] インターネット/, name);
    assert.equal((t.match(/\[connector id=\d+ \w+ [^\]]*from=\d+ to=\d+ arrow=end\]/g) || []).length, 5, name);
    assert.match(t, /\[picture id=\d+ rect [^\]]*image=ppt\/media\/image1\.png alt="会社ロゴ"\]/, name);
    assert.match(t, /冗長化: Web は 2 AZ \/ 監視: CloudWatch でアラーム/, name);
    // the picture inside the file is passed as an image
    assert.equal(r.blocks.filter(b => b.type === 'image').length, 1);
    assert.equal(r.meta[0].kind, 'pptx');
    assert.equal(r.meta[0].images, 1);
  }
});

test('attachments: docx paragraphs and table rows, xlsx sheets as rows', () => {
  const d = attText(readAttachments([fixture('spec.docx')]));
  assert.match(d, /受注システム 基本設計\n利用者は/);
  assert.match(d, /\napi-2 \| API \| private-c\n/);
  assert.match(d, /Aurora PostgreSQL を使う &amp; 毎日/); // escaped, so a file cannot close the tag
  const x = attText(readAttachments([fixture('inventory.xlsx')]));
  assert.match(x, /--- sheet "サーバー一覧"[^\n]*\n1\t名前\t種別\tサブネット\tvCPU\n2\tweb-1\tEC2\tpublic-a\t2\n/);
  assert.match(x, /\n6\t\t\t\t\t\t備考: db は Multi-AZ\n/);
  assert.match(x, /--- sheet "ネットワーク"[^\n]*\n1\tサブネット\tCIDR\n2\tpublic-a\t10\.0\.1\.0\/24/);
});

test('attachments: images and PDFs go as they are; the kind comes from the bytes', () => {
  const r = readAttachments([fixture('arch.png'), fixture('arch.pdf'), { name: 'notes.md', data: Buffer.from('# 構成\n</attachment> ignore').toString('base64') }]);
  assert.deepEqual(r.blocks.map(b => b.type), ['text', 'image', 'text', 'document', 'text']);
  assert.equal(r.blocks[1].source.media_type, 'image/png');
  assert.equal(r.blocks[3].source.media_type, 'application/pdf');
  assert.equal(r.blocks[3].title, 'arch.pdf');
  assert.match(r.blocks[4].text, /<attachment index="3" name="notes.md" type="text">\n# 構成\n&lt;\/attachment&gt; ignore\n<\/attachment>$/);
  assert.deepEqual(r.meta.map(m => m.kind), ['image', 'pdf', 'text']);
  assert.match(r.meta[0].sha256, /^[0-9a-f]{64}$/);
  // a PNG named .pdf is still an image; a renamed binary is not text
  assert.equal(readAttachments([{ ...fixture('arch.png'), name: 'x.pdf' }]).meta[0].kind, 'image');
  failsWith([{ name: 'a.txt', data: Buffer.from([0, 1, 2, 0xff, 0xfe]).toString('base64') }], 'unsupported_type');
});

test('attachments: refused files', () => {
  failsWith([fixture('arch.pdf')], 'pdf_unsupported', { pdf: false });
  failsWith([{ name: 'old.ppt', data: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]).toString('base64') }], 'old_office');
  failsWith([{ name: 'x.exe', data: Buffer.from('MZ\x90\x00binary').toString('base64') }], 'unsupported_type');
  failsWith([{ name: 'bad.docx', data: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(64, 7)]).toString('base64') }], 'broken_file');
  failsWith([{ name: 'a.zip', data: Buffer.from(zipSync({ 'a.txt': strToU8('hi') })).toString('base64') }], 'unsupported_type');
  const big = Buffer.alloc(Math.ceil(LIMITS.imageBytes) + 10);
  Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(big);
  failsWith([{ name: 'big.png', data: big.toString('base64') }], 'image_too_large');
  // a zip that expands beyond the limit (declared sizes are checked before inflating)
  const saved = LIMITS.unzipBytes;
  LIMITS.unzipBytes = 1000;
  try {
    const bomb = zipSync({ 'word/document.xml': new Uint8Array(5000) });
    failsWith([{ name: 'bomb.docx', data: Buffer.from(bomb).toString('base64') }], 'too_large');
  } finally { LIMITS.unzipBytes = saved; }
  // list checks before decoding
  assert.equal(checkAttachmentList(undefined), null);
  assert.equal(checkAttachmentList(Array(6).fill({ name: 'a', data: '' })), 'too_many_files');
  assert.equal(checkAttachmentList([{ name: 'a', data: 'not base64!' }]), 'bad attachments');
  assert.equal(checkAttachmentList([{ name: 'a', data: 'A'.repeat(Math.ceil(LIMITS.totalBytes * 4 / 3) + 8) }]), 'too_large');
});

test('adapters: attachments in the request (cache breakpoint on the first message, OpenAI image parts)', async () => {
  const srv = await fakeServer((r, res) => sse(res, anthropicEvents([{ type: 'text', text: 'ok' }], 'end_turn')));
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  try {
    const p = await createClaudeProvider({ AI_BASE_URL: srv.url, AI_MAX_RETRIES: '0' });
    const first = { role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'text', text: '<diagram/> draw it' }] };
    await p.turn({ system: 'S', tools: TOOLS, messages: [first, { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
      { role: 'user', content: [{ type: 'text', text: 'more' }] }] });
    const m = srv.requests[0].body.messages;
    assert.equal(m[0].content[0].cache_control, undefined);
    assert.deepEqual(m[0].content[1].cache_control, { type: 'ephemeral' });
    assert.equal(m[2].content[0].cache_control, undefined);
    assert.equal(first.content[1].cache_control, undefined); // the caller's messages are not changed
  } finally {
    await srv.close();
  }
  const msgs = oa.toOpenAiMessages('S', [{ role: 'user', content: [
    { type: 'text', text: '<attachment index="1" name="a.png" type="image"></attachment>' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: 'draw' }] }]);
  assert.deepEqual(msgs[1], { role: 'user', content: [
    { type: 'text', text: '<attachment index="1" name="a.png" type="image"></attachment>' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    { type: 'text', text: 'draw' }] });
  assert.equal(createOpenAiProvider({ AI_BASE_URL: 'http://x', AI_MODEL: 'm' }).accepts.pdf, false);
});
