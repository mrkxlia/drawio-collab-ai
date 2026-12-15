// AI chat with a scripted model (AI_PROVIDER=mock, server/ai/mock.mjs): the
// proposal is only a preview until the person who asked approves it, then it
// reaches everybody as one undoable edit; concurrent edits by other people
// win over the proposal's deletes and keep their style keys; everybody sees
// the shared chat and which shapes a proposal touches.
import { test, expect } from '@playwright/test';
import zlib from 'node:zlib';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { uniqueRoom, openUser, openUrl, closeAll, expectConverged, insertVertex, setLabel, getLabel,
  inGraph, cellCount } from './helpers.mjs';

const PORT = Number(process.env.TEST_PORT || 8090);
const BASE = `http://localhost:${PORT}`;
const LINK_BASE = `http://localhost:${PORT + 2}`;

async function script(request, name, turns, base = BASE) {
  const r = await request.post(`${base}/__test/ai-script?name=${name}`, { data: turns });
  expect(r.ok()).toBeTruthy();
}

async function ask(u, text) {
  if (await u.page.locator('#ai').isHidden()) await u.page.click('#aiBtn');
  await u.page.fill('#aiInput', text);
  await u.page.press('#aiInput', 'Control+Enter');
}

// the chat item of the latest run
const lastRun = u => u.page.locator('#aiLog li.ai-run').last();
const FIX = new URL('../fixtures/ai/', import.meta.url).pathname;
// a PNG of random pixels (large and hard to compress)
function noisePng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761 >>> 13) & 255;
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const crc = b => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}
const outlines = u => u.frame.evaluate(() => window.__collab.ai.outlines());
const styleOf = (u, id) => inGraph(u, (ui, graph, i) => graph.model.getStyle(graph.model.getCell(i)), id);

test('a proposal is a preview until approved, then everybody gets it as one undoable edit', async ({ browser, request }) => {
  await script(request, 'create3', [
    { text: 'EC2 と RDS のアイコンを探します。', tools: [{ name: 'search_shapes', input: { query: 'aws ec2' } }] },
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'add', id: 'n1', shape: 'aws4/ec2', x: 40, y: 40, label: 'web-01' },
      { op: 'add', id: 'n2', shape: 'aws4/rds', x: 260, y: 40, label: 'db' },
      { op: 'add', id: 'n3', type: 'edge', source: 'n1', target: 'n2', label: 'SQL',
        style: 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;' },
    ] } }] },
    { text: 'EC2 から RDS への構成を 3 つの図形で提案しました。' },
  ]);
  const room = uniqueRoom('ai-apply');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await B.page.click('#aiBtn');

  await ask(A, '[[mock:create3]] EC2 と RDS を描いて');
  await expect(lastRun(A).locator('.ai-actions button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  await expect(lastRun(A).locator('.ai-answer .text')).toContainText('3 つの図形で提案');
  await expect(lastRun(A).locator('.ai-status')).toContainText('追加 3');
  // tokens and the estimated cost, for the one who asked and for everybody
  // (3 model calls of the scripted model: 100 in / 20 out each, cache 90 written then read twice;
  // AI_PRICE=3,15,3.75,0.3 -> $0.0021915, AI_JPY_PER_USD=150)
  for (const u of [A, B]) {
    await expect(lastRun(u).locator('.ai-usage')).toHaveText('トークン 入力 300・出力 60・キャッシュ 270・約 $0.0022（約 1 円）');
    await expect(u.page.locator('#aiUsage')).toContainText('1 回・入力 570・出力 60・約 $0.0022');
  }
  // the preview is shown, nothing is in the diagram yet
  await expect(A.frame.locator('.collab-ai-preview')).toBeVisible();
  expect(await A.frame.evaluate(() => window.__collab.ui.editor.graph.model.getCell('x') === undefined)).toBe(true);
  // the preview can be maximized (and back); the drawing is fitted again
  const pv = A.frame.locator('.collab-ai-preview');
  const small = await pv.boundingBox();
  const shapeBox = () => A.frame.locator('.collab-ai-preview svg > g').first().boundingBox();
  const iconSmall = await shapeBox();
  await pv.locator('button.collab-ai-preview-size', { hasText: '最大化' }).click();
  await expect(pv).toHaveAttribute('data-big', '1');
  const big = await pv.boundingBox();
  expect(big.width).toBeGreaterThan(small.width + 100);
  expect(big.height).toBeGreaterThan(small.height + 50);
  expect((await shapeBox()).width).toBeGreaterThanOrEqual(iconSmall.width);
  // the wheel zooms in, a double click fits again
  await pv.hover({ position: { x: 200, y: 200 } });
  const fitted = (await shapeBox()).width;
  await A.page.mouse.wheel(0, -100);
  await expect.poll(async () => (await shapeBox()).width).toBeGreaterThan(fitted * 1.1);
  await pv.dblclick({ position: { x: 200, y: 200 } });
  await expect.poll(async () => Math.round((await shapeBox()).width)).toBe(Math.round(fitted));
  await pv.locator('button.collab-ai-preview-size', { hasText: '縮小' }).click();
  await expect(pv).toHaveAttribute('data-big', '0');
  expect((await pv.boundingBox()).width).toBeCloseTo(small.width, 0);
  expect(await cellCount(A)).toBe(0);
  expect(await cellCount(B)).toBe(0);
  // bob sees the request and that alice decides
  await expect(lastRun(B).locator('.ai-ask')).toContainText('EC2 と RDS を描いて');
  await expect(lastRun(B).locator('.ai-status')).toContainText('alice さんが確認中');
  await expect(lastRun(B).locator('.ai-actions button')).toHaveCount(0);

  // what the model got: the (empty) page, then the search result and the accepted edit
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.messages[0].content[0].text).toContain('<diagram page="Page-1" cells="0">');
  expect(JSON.stringify(last.messages[2].content)).toContain('aws4/ec2');
  expect(JSON.stringify(last.messages[4].content)).toContain('Accepted 3 operations');
  expect(last.tools).toEqual(['search_shapes', 'edit_cells']);

  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect.poll(() => cellCount(B)).toBe(3);
  await expectConverged([A, B]);
  await expect(A.frame.locator('.collab-ai-preview')).toHaveCount(0);
  const ids = await inGraph(B, (ui, graph) => Object.values(graph.model.cells)
    .filter(c => c.vertex || c.edge).filter(c => c.parent && c.parent.parent).map(c => c.id));
  const web = await inGraph(B, (ui, graph) => Object.values(graph.model.cells).find(c => c.value === 'web-01').id);
  expect(await styleOf(B, web)).toContain('resIcon=mxgraph.aws4.ec2');
  // everybody sees the new shapes outlined in green for a moment
  await expect.poll(async () => (await outlines(B)).map(o => o.color)).toEqual(ids.map(() => '#16a34a'));
  await expect(lastRun(B).locator('.ai-status')).toContainText('alice さんが適用しました（追加 3）');
  // and the result is kept as a version
  // (the history keeps letters, digits and spaces of labels)
  await expect.poll(async () => (await (await request.get(`${BASE}/api/rooms/${room}/history`)).json()).versions
    .some(v => v.label && v.label.startsWith('AI') && v.label.includes('EC2 と RDS を描いて'))).toBe(true);
  // one Ctrl+Z of alice takes it back for everybody
  await inGraph(A, ui => ui.actions.get('undo').funct());
  await expect.poll(() => cellCount(B)).toBe(0);
  await expectConverged([A, B]);
  expect(A.errors).toEqual([]);
  expect(B.errors).toEqual([]);
  await closeAll([A, B]);
});

test('people editing while a proposal waits: their edits win over its deletes, style keys merge', async ({ browser, request }) => {
  const room = uniqueRoom('ai-concurrent');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const X = await insertVertex(A, 'X', 40, 40, 'rounded=1;whiteSpace=wrap;html=1;');
  const Y = await insertVertex(A, 'Y', 240, 40, 'rounded=1;whiteSpace=wrap;html=1;');
  const Z = await insertVertex(A, 'Z', 440, 40, 'rounded=1;whiteSpace=wrap;html=1;');
  await expectConverged([A, B]);
  await script(request, 'edit3', [
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'update', id: 'c1', label: 'X2', style_set: { fillColor: '#ff0000' } },
      { op: 'delete', id: 'c2' },
      { op: 'update', id: 'c3', label: 'Z2' },
      { op: 'add', id: 'n1', style: 'rounded=1;whiteSpace=wrap;html=1;', x: 40, y: 200, label: 'new' },
    ] } }] },
    { text: '変更を提案しました。' },
  ]);
  await ask(A, '[[mock:edit3]] 直して');
  await expect(lastRun(A).locator('button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  // bob sees what the proposal will change (orange) and delete (red)
  await expect.poll(async () => (await outlines(B)).map(o => o.id + ':' + o.color).sort())
    .toEqual([`${X}:#ea580c`, `${Y}:#dc2626`, `${Z}:#ea580c`].sort());
  // the context had the three shapes with short ids
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.messages[0].content[0].text).toMatch(/<v id="c1" label="X" style="rounded=1;whiteSpace=wrap;html=1;" x="40" y="40" w="120" h="60"\/>/);

  // meanwhile bob: another style key on X, edits Y (to be deleted), deletes Z (to be updated)
  await inGraph(B, (ui, graph, i) => graph.setCellStyles('strokeWidth', '5', [graph.model.getCell(i)]), X);
  await setLabel(B, Y, 'Y by bob');
  await inGraph(B, (ui, graph, i) => graph.removeCells([graph.model.getCell(i)]), Z);
  await expectConverged([A, B]);

  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect(lastRun(A).locator('.ai-status')).toContainText('同時に編集された 1 個は削除せずに残しました');
  await expect(lastRun(B).locator('.ai-status')).toContainText('1 個は他の人が先に削除していたため反映されませんでした');
  // X was changed by bob too (another style key)
  await expect(lastRun(B).locator('.ai-status')).toContainText('他の人も変更していた 1 個');
  await expectConverged([A, B]);
  expect(await getLabel(B, X)).toBe('X2');
  const sx = await styleOf(B, X);
  expect(sx).toContain('fillColor=#ff0000');
  expect(sx).toContain('strokeWidth=5');
  expect(await getLabel(B, Y)).toBe('Y by bob');
  expect(await inGraph(B, (ui, graph, i) => !!graph.model.getCell(i), Z)).toBe(false);
  expect(await inGraph(B, (ui, graph) => Object.values(graph.model.cells).some(c => c.value === 'new'))).toBe(true);
  await closeAll([A, B]);
});

test('rejecting, or leaving the room, drops the proposal and its outlines', async ({ browser, request }) => {
  const room = uniqueRoom('ai-reject');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const X = await insertVertex(A, 'X', 40, 40);
  await expectConverged([A, B]);
  await script(request, 'rename', [
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'update', id: 'c1', label: 'renamed' }] } }] },
    { text: '名前を変えます。' },
  ]);
  await B.page.click('#aiBtn');
  await ask(A, '[[mock:rename]] 名前を変えて');
  await expect(lastRun(A).locator('button', { hasText: 'やめる' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await outlines(B)).length).toBe(1);
  await lastRun(A).locator('button', { hasText: 'やめる' }).click();
  await expect(lastRun(B).locator('.ai-status')).toContainText('alice さんが取りやめました');
  await expect.poll(async () => (await outlines(B)).length).toBe(0);
  await expect(A.frame.locator('.collab-ai-preview')).toHaveCount(0);
  expect(await getLabel(B, X)).toBe('X');

  // a proposal whose author leaves can no longer be applied
  await ask(A, '[[mock:rename]] もう一度');
  await expect(lastRun(A).locator('button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await outlines(B)).length).toBe(1);
  await A.context.close();
  await expect(lastRun(B).locator('.ai-status')).toContainText('退出したため');
  await expect.poll(async () => (await outlines(B)).length).toBe(0);
  expect(await getLabel(B, X)).toBe('X');
  await closeAll([B]);
});

test('unsafe tool calls are refused and corrected; labels are plain text', async ({ browser, request }) => {
  await script(request, 'unsafe', [
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'add', id: 'n1', style: 'shape=image;image=https://evil.example/x.svg;', x: 0, y: 0, label: 'x' },
      { op: 'add', id: 'n2', style: 'rounded=1;html=1;', x: 0, y: 100, label: '<img src=x onerror=alert(1)>' },
    ] } }] },
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'add', id: 'n1', style: 'rounded=1;whiteSpace=wrap;html=1;', x: 40, y: 40, w: 200, label: 'a < b & "c"\n2 行目' },
    ] } }] },
    { text: '安全な形で追加しました。' },
  ]);
  const room = uniqueRoom('ai-unsafe');
  const A = await openUser(browser, room, 'alice');
  const dialogs = [];
  A.page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await ask(A, '[[mock:unsafe]] 何か追加して');
  await expect(lastRun(A).locator('button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  const firstResult = last.messages[2].content[0];
  expect(firstResult.is_error).toBe(true);
  expect(firstResult.content).toContain('image');
  expect(firstResult.content).toContain('markup or script');
  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect.poll(() => cellCount(A)).toBe(1);
  const cell = await inGraph(A, (ui, graph) => {
    const c = Object.values(graph.model.cells).find(x => x.vertex && x.parent && x.parent.parent);
    return { value: c.value, text: graph.getLabel(c), html: graph.view.getState(c).text.node.innerHTML };
  });
  expect(cell.value).toBe('a &lt; b &amp; &quot;c&quot;<br>2 行目');
  expect(cell.html).not.toContain('<img');
  expect(dialogs).toEqual([]);
  expect(A.errors).toEqual([]);
  await closeAll([A]);
});

// REVIEW.md R17 (2026-12-14): deleting a container also deleted what others
// put into it while the proposal waited.
test('a proposal that deletes a container keeps it when others added to it meanwhile', async ({ browser, request }) => {
  const room = uniqueRoom('ai-container');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const ids = await inGraph(A, (ui, graph) => {
    const g = graph.insertVertex(graph.getDefaultParent(), null, 'group', 40, 40, 400, 240, 'container=1;rounded=1;');
    const k = graph.insertVertex(g, null, 'K', 20, 40, 80, 40);
    const s = graph.insertVertex(graph.getDefaultParent(), null, 'solo', 600, 40, 80, 40);
    return { g: g.id, k: k.id, s: s.id };
  });
  await expectConverged([A, B]);
  await script(request, 'delgroup', [
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'delete', id: 'c1' }, { op: 'delete', id: 'c3' }] } }] },
    { text: 'グループと solo を消します。' },
  ]);
  await ask(A, '[[mock:delgroup]] 消して');
  await expect(lastRun(A).locator('button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  // the ids in the context: c1 = the group, c3 = solo (c2 = K, inside)
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.messages[0].content[0].text).toMatch(/id="c1" label="group"/);
  expect(last.messages[0].content[0].text).toMatch(/id="c3" label="solo"/);
  // meanwhile bob puts a shape into the group
  const added = await inGraph(B, (ui, graph, g) => graph.insertVertex(graph.model.getCell(g), null, 'by bob', 200, 40, 80, 40).id, ids.g);
  await expectConverged([A, B]);
  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect(lastRun(B).locator('.ai-status')).toContainText('コンテナ 1 個は削除せずに残しました');
  await expectConverged([A, B]);
  const has = id => inGraph(B, (ui, graph, i) => !!graph.model.getCell(i), id);
  expect(await has(ids.g)).toBe(true);    // the group stays, with bob's shape in it
  expect(await has(added)).toBe(true);
  expect(await has(ids.k)).toBe(false);   // what the AI meant to delete with it is gone
  expect(await has(ids.s)).toBe(false);
  await closeAll([A, B]);
});

// REVIEW.md R20 (2026-12-14): when the report of an applied proposal did not
// reach the server, the others kept its outlines for good.
test('the decision on a proposal is sent again until it arrives; the others\' outlines end', async ({ browser, request }) => {
  const room = uniqueRoom('ai-report');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const X = await insertVertex(A, 'X', 40, 40);
  await expectConverged([A, B]);
  await script(request, 'upd1', [
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'update', id: 'c1', label: 'X2' }] } }] },
    { text: '変えます。' },
  ]);
  await ask(A, '[[mock:upd1]] 変えて');
  await expect(lastRun(A).locator('button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await outlines(B)).map(o => o.id)).toEqual([X]);
  // the first two reports are lost on the way
  let lost = 0;
  await A.page.route(/\/api\/rooms\/[^/]+\/ai\/[A-Za-z0-9_-]+\?/, route => {
    if (route.request().method() === 'POST' && lost < 2) { lost++; return route.abort(); }
    return route.continue();
  });
  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect(A.page.locator('#toasts .toast.warn')).toContainText('まだ知らせられていません');
  await expect(lastRun(B).locator('.ai-status')).toContainText('alice さんが適用しました', { timeout: 20_000 });
  expect(lost).toBe(2);
  // the change outlines (green) end after a while, the preview outline is gone at once
  expect((await outlines(B)).every(o => o.color === '#16a34a')).toBe(true);
  await expectConverged([A, B]);
  expect(await getLabel(B, X)).toBe('X2');
  await closeAll([A, B]);
});

test('one run per room, stop, viewers, other origins; the API key never reaches the browser', async ({ browser, request }) => {
  const SECRET = 'sk-ant-test-SECRET-never-sent';
  await script(request, 'slow', [{ text: 'ゆっくり考えます。', delay: 4000 }, { text: '終わり' }]);
  const room = uniqueRoom('ai-limits');
  // everything alice's browser receives (pages, scripts, API, SSE, WebSocket), from the start
  const seen = [];
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('response', async r => {
    try { if (/json|text|javascript|html|event-stream/.test(r.headers()['content-type'] || '')) seen.push(await r.text()); } catch { /* gone */ }
  });
  page.on('websocket', ws => ws.on('framereceived', f => seen.push(String(f.payload))));
  await page.goto(`/r/${room}?name=alice`);
  const frame = await (await page.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.state === 'online', null, { timeout: 60_000 });
  const A = { name: 'alice', context: ctx, page, frame, errors: [] };
  const V = await openUser(browser, room, 'viewer', { view: true });

  await ask(A, '[[mock:slow]] 考えて');
  await expect(lastRun(A).locator('.ai-answer .text')).toContainText('ゆっくり考えます', { timeout: 15_000 });
  // a second request in the same room waits for the first one
  const body = { prompt: 'x', context: { text: '', ids: {}, selection: [], pageName: 'p' } };
  const busy = await request.post(`${BASE}/api/rooms/${room}/ai?name=bob`, { data: body, headers: { Origin: BASE } });
  expect(busy.status()).toBe(409);
  expect((await busy.json()).by).toBe('alice');
  // stop
  await A.page.click('#aiStop');
  await expect(lastRun(A).locator('.ai-status')).toContainText('停止しました');
  // the stopped call is billed although its usage never arrived: it is shown and logged as an estimate (R15)
  await expect(lastRun(V).locator('.ai-usage')).toContainText('見積もり');
  await expect(lastRun(V).locator('.ai-usage')).toContainText('$');
  await expect.poll(async () => (await request.post(`${BASE}/api/rooms/${room}/ai?name=bob`,
    { data: { ...body, prompt: '[[mock:none]] ok' }, headers: { Origin: BASE } })).status()).toBe(200);

  // viewers read the chat but cannot ask
  await V.page.click('#aiBtn');
  await expect(V.page.locator('#aiForm')).toBeHidden();
  await expect(V.page.locator('#aiLog li').first()).toContainText('考えて');
  expect((await request.post(`${BASE}/api/rooms/${room}/ai?name=v&view=1`, { data: body, headers: { Origin: BASE } })).status()).toBe(403);
  // another site cannot make the browser ask (CSRF)
  expect((await request.post(`${BASE}/api/rooms/${room}/ai?name=x`, { data: body, headers: { Origin: 'http://evil.example' } })).status()).toBe(403);
  expect((await request.post(`${BASE}/api/rooms/${room}/ai?name=x`, { data: body })).status()).toBe(403);
  // bad requests
  expect((await request.post(`${BASE}/api/rooms/${room}/ai?name=x`, { data: { prompt: '' }, headers: { Origin: BASE } })).status()).toBe(400);
  // a report needs the run's token
  const runId = await lastRun(A).getAttribute('data-run');
  expect((await request.post(`${BASE}/api/rooms/${room}/ai/${runId}?name=x`, { data: { token: 'nope', action: 'applied' },
    headers: { Origin: BASE } })).status()).toBe(403);

  const cfg = await (await request.get(`${BASE}/api/config`)).json();
  expect(cfg.ai).toEqual({ enabled: true, provider: 'mock', model: 'mock', priced: true, jpyPerUsd: 150, confirmUsd: 0.3,
    promptMax: 4000, // AI_PROMPT_MAX_CHARS
    files: { max: 5, totalBytes: 20 * 1024 * 1024, imageBytes: 3.75 * 1024 * 1024, pdf: true, office: false, image: true },
    // the built-in preset requests (ADR 0024)
    presets: expect.any(Array) });
  expect(cfg.ai.presets.map(p => p.label)).toContain('配置を整える');
  for (const s of seen) expect(s).not.toContain(SECRET);
  expect(seen.length).toBeGreaterThan(5);
  await closeAll([A, V]);
});

test('attached documents: Office files are read on the server, images are shrunk, bad files are refused', async ({ browser, request }) => {
  const turns = [
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'add', id: 'n1', shape: 'aws4/application_load_balancer', x: 40, y: 40, label: 'ALB' }] } }] },
    { text: 'スライドの構成を描きました。' },
  ];
  await script(request, 'doc', turns);
  await script(request, '_default', turns); // for the request without text
  const room = uniqueRoom('ai-files');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await B.page.click('#aiBtn');
  await A.page.click('#aiBtn');
  const chips = A.page.locator('#aiFiles li');

  // the file picker (several files), with a large photo that is shrunk before sending
  const file = (name, mimeType) => ({ name, mimeType, buffer: fs.readFileSync(FIX + name) });
  await A.page.setInputFiles('#aiFile', [file('arch.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    file('spec.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    { name: 'photo.png', mimeType: 'image/png', buffer: noisePng(3000, 1400) }]);
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(2)).toContainText('photo.jpg'); // re-encoded
  // a file can be taken off again
  await chips.nth(1).locator('button').click();
  await expect(chips).toHaveCount(2);
  // old Office formats and unknown files are refused in the browser
  await A.page.setInputFiles('#aiFile', [{ name: 'old.ppt', mimeType: 'application/vnd.ms-powerpoint', buffer: Buffer.from('x') },
    { name: 'tool.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') }]);
  await expect(A.page.locator('#toasts')).toContainText('古い形式');
  await expect(A.page.locator('#toasts')).toContainText('この形式の資料は読めません（tool.exe）');
  await expect(chips).toHaveCount(2);

  // sending without text uses a default request
  await A.page.fill('#aiInput', '');
  await A.page.click('#aiSend');
  await expect(lastRun(A).locator('.ai-actions button', { hasText: '適用する' })).toBeVisible({ timeout: 15_000 });
  await expect(lastRun(A).locator('.ai-ask .text')).toHaveText('添付した資料をもとに図を作って');
  await script(request, '_default', []);
  await expect(chips).toHaveCount(0); // sent files are cleared
  // everybody sees which files were attached (not their content)
  await expect(lastRun(B).locator('.ai-ask .ai-files li')).toHaveText(['📎 arch.pptx', '📎 photo.jpg']);

  // what the model got: the slide as text (positions, connectors), the picture
  // inside the pptx, the photo; then the diagram and the request
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  const first = last.messages[0].content;
  expect(first.map(b => b.type)).toEqual(['text', 'text', 'image', 'text', 'image', 'text']);
  expect(first[0].text).toMatch(/^<attachment index="1" name="arch.pptx" type="pptx" slide_px="960x540" slides="2">/);
  expect(first[0].text).toMatch(/\[shape id=\d+ rect x=440 y=150 w=120 h=60\] Web-1 \/ AZ-a/);
  expect(first[0].text).toMatch(/\[connector id=\d+ line [^\]]*from=\d+ to=\d+ arrow=end\]/);
  expect(first[1].text).toBe('<attachment_image of="1" part="ppt/media/image1.png"/>');
  expect(first[3].text).toBe('<attachment index="2" name="photo.jpg" type="image"></attachment>');
  expect(first[4].source.media_type).toBe('image/jpeg');
  expect(first[5].text).toContain('<diagram page=');
  expect(first[5].text).toMatch(/Request from alice:\n添付した資料をもとに図を作って\n\n\(Write your answer in the language of this request\.\)$/);

  // a file the server cannot open is reported with its name
  await A.page.setInputFiles('#aiFile', [{ name: 'broken.docx', mimeType: 'application/octet-stream',
    buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(100, 1)]) }]);
  await expect(chips).toHaveCount(1);
  await A.page.fill('#aiInput', '[[mock:doc]] 描いて');
  await A.page.click('#aiSend');
  await expect(A.page.locator('#toasts')).toContainText('資料を開けませんでした（壊れているか、パスワード付きの可能性があります）（broken.docx）');
  await expect(chips).toHaveCount(1); // kept, so it can be taken off
  // pasting an image into the request box attaches it
  await A.page.locator('#aiInput').focus();
  await A.page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 40; c.height = 30;
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    document.getElementById('aiInput').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toContainText('image.png');
  // a long pasted text (a summary copied from Copilot Notebooks) is attached as a .md file;
  // a short one is left to the browser, so it goes into the request box as usual
  const pasteText = text => A.page.evaluate(t => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    document.getElementById('aiInput').dispatchEvent(ev);
    return ev.defaultPrevented;
  }, text);
  expect(await pasteText('ALB の後ろに EC2 を 2 台')).toBe(false);
  await expect(chips).toHaveCount(2);
  expect(await pasteText('## 図の材料\n' + '- 利用者 → ALB → EC2（AZ-a・AZ-c）\n'.repeat(60))).toBe(true);
  await expect(chips).toHaveCount(3);
  await expect(chips.nth(2)).toContainText('貼り付けた文章.md');
  await expect(A.page.locator('#toasts')).toContainText('資料として添付しました');

  // the audit log has the files' names, kinds, sizes and hashes (not their content)
  const runId = await lastRun(B).getAttribute('data-run');
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // against the Docker image (E2E_EXTERNAL=1) the log is inside the container
  const audit = process.env.E2E_EXTERNAL === '1'
    ? execFileSync('docker', ['compose', '-f', 'docker-compose.test.yml', 'exec', '-T', 'open', 'cat', `/data/audit/ai-${day}.jsonl`], { encoding: 'utf8' })
    : fs.readFileSync(`test-data/audit/ai-${day}.jsonl`, 'utf8');
  const rec = audit.trim().split('\n').map(l => JSON.parse(l))
    .find(r => r.kind === 'run' && r.run === runId);
  expect(rec.attachments.map(a => [a.name, a.kind])).toEqual([['arch.pptx', 'pptx'], ['photo.jpg', 'image']]);
  expect(rec.attachments[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(rec)).not.toContain('Web-1');
  await closeAll([A, B]);
});

test('a large attachment: the cost is estimated and asked before sending; the status shows the elapsed time', async ({ browser, request }) => {
  await script(request, '_default', [{ text: '読みました。', delay: 2500 }]);
  const room = uniqueRoom('ai-estimate');
  const A = await openUser(browser, room, 'alice');
  await A.page.click('#aiBtn');
  // looks like a 60-page PDF: as it is about 111k tokens; reading it once and on six round trips is more than $0.3
  const pdf = Buffer.from('%PDF-1.4\n' + '1 0 obj << /Type /Page >> endobj\n'.repeat(60));
  await A.page.setInputFiles('#aiFile', [{ name: 'big.pdf', mimeType: 'application/pdf', buffer: pdf }]);
  await expect(A.page.locator('#aiFiles li')).toHaveCount(1);
  // read "with images": the PDF goes as it is (the default reading sends only its text, which is cheap)
  await A.page.selectOption('#aiReading', 'images');
  let asked = null;
  A.page.once('dialog', d => { asked = d.message(); d.dismiss(); });
  await A.page.click('#aiSend');
  await expect.poll(() => asked).toMatch(/入力が 約 11\d\.\dk トークン[\s\S]*料金の目安は \$0\.\d+（約 \d+ 円） 〜 \$\d\.\d+（約 \d+ 円）/);
  // cancelled: nothing was sent, the file stays
  await expect(A.page.locator('#aiLog li.ai-run')).toHaveCount(0);
  await expect(A.page.locator('#aiFiles li')).toHaveCount(1);
  // the estimate on its own
  const est = await (await request.post(`${BASE}/api/rooms/${room}/ai/estimate?name=x`, { headers: { Origin: BASE },
    data: { prompt: 'x', reading: 'images', context: { text: '', ids: {}, selection: [], pageName: 'p' }, attachments: [{ name: 'big.pdf', data: pdf.toString('base64') }] } })).json();
  expect(est).toMatchObject({ exact: false, confirmUsd: 0.3 });
  expect(est.tokens).toBeGreaterThan(110_000);
  expect(est.usd.low).toBeLessThan(est.usd.high);
  // accepted: sent, and the status counts the seconds while it waits
  A.page.once('dialog', d => d.accept());
  await A.page.click('#aiSend');
  await expect(lastRun(A).locator('.ai-status')).toContainText(/秒）/);
  await expect(lastRun(A).locator('.ai-answer .text')).toHaveText('読みました。', { timeout: 15_000 });
  await expect(lastRun(A).locator('.ai-status')).not.toContainText('秒）');
  // a small attachment is sent without asking
  await A.page.setInputFiles('#aiFile', [{ name: 'arch.png', mimeType: 'image/png', buffer: fs.readFileSync(FIX + 'arch.png') }]);
  A.page.once('dialog', d => { throw new Error('asked for a small file: ' + d.message()); });
  await A.page.click('#aiSend');
  await expect(A.page.locator('#aiLog li.ai-run')).toHaveCount(2);
  await script(request, '_default', []);
  await closeAll([A]);
});

test('PDFs: page text by default, page images when the model asks (view_pages), the PDF as it is when "images" is chosen', async ({ browser, request }) => {
  await script(request, 'pdfpages', [
    { tools: [{ name: 'view_pages', input: { attachment: 1, pages: [1] } }] },
    { text: '1 ページ目の図を見ました。', delay: 3000 }, // the status shows the pages meanwhile
  ]);
  const room = uniqueRoom('ai-pdf');
  const A = await openUser(browser, room, 'alice');
  await A.page.click('#aiBtn');
  await expect(A.page.locator('#aiReadingRow')).toBeHidden();
  const pdf = { name: 'arch.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(FIX + 'arch.pdf') };
  await A.page.setInputFiles('#aiFile', [pdf]);
  await expect(A.page.locator('#aiReadingRow')).toBeVisible();
  await A.page.fill('#aiInput', '[[mock:pdfpages]] 描いて');
  await A.page.click('#aiSend');
  await expect(lastRun(A).locator('.ai-status')).toContainText('資料のページを画像で見ています（p.1）');
  await expect(lastRun(A).locator('.ai-answer .text')).toHaveText('1 ページ目の図を見ました。', { timeout: 15_000 });
  let last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  const first = last.messages[0].content;
  expect(first.map(b => b.type)).toEqual(['text', 'text', 'text']);
  expect(first[1].text).toMatch(/^<attachment_pages of="1" name="arch.pdf" pages="2" reading="text">/);
  expect(last.tools).toEqual(['search_shapes', 'edit_cells', 'view_pages']);
  const toolResult = last.messages[2].content[0];
  expect(toolResult.type).toBe('tool_result');
  expect(toolResult.content.map(b => b.type)).toEqual(['text', 'text', 'image']);

  // "images": this model reads PDFs as they are (like Claude): the PDF goes as it is
  // (another room: the recent chat of this one names the first script)
  await script(request, 'pdfnative', [{ text: 'PDF をそのまま読みました。' }]);
  const B = await openUser(browser, uniqueRoom('ai-pdf2'), 'bob');
  await B.page.click('#aiBtn');
  await B.page.setInputFiles('#aiFile', [pdf]);
  await B.page.selectOption('#aiReading', 'images');
  await B.page.fill('#aiInput', '[[mock:pdfnative]] 描いて');
  await B.page.click('#aiSend');
  await expect(lastRun(B).locator('.ai-answer .text')).toHaveText('PDF をそのまま読みました。', { timeout: 15_000 });
  last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.messages[0].content.map(b => b.type)).toEqual(['text', 'document', 'text']);
  expect(last.tools).toEqual(['search_shapes', 'edit_cells']);
  await closeAll([A, B]);
});

test('facilitation: the AI plans the agenda, the room follows it step by step, decisions and action items, wrap-up', async ({ browser, request }) => {
  const frame = { op: 'add', id: 'f1', label: 'ステップ 1：課題を出す', x: 40, y: 80, w: 480, h: 260,
    style: 'rounded=1;whiteSpace=wrap;html=1;fillColor=none;dashed=1;verticalAlign=top;align=left;container=1;' };
  await script(request, 'facil', [
    { tools: [
      { name: 'update_session', input: { agenda: [{ title: '課題を出す', method: '付箋' }, { title: '対策を考える' }, { title: '決める' }], current: 0, digest: 'Web は 1 AZ。' } },
      { name: 'edit_cells', input: { ops: [frame] } }] },
    { text: 'ようこそ。まず、今の構成の課題を付箋に書いてください。' },
  ]);
  const room = uniqueRoom('ai-facil');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await B.page.click('#aiBtn');
  await A.page.click('#aiBtn');
  await expect(A.page.locator('#aiSession')).toBeHidden();
  await A.page.locator('#aiFacilitate summary').click();
  await A.page.fill('#aiGoal', '[[mock:facil]] 可用性を上げる案を決める');
  await A.page.click('#aiGoalStart');
  // everybody sees the session and its agenda; the first step is in progress
  for (const u of [A, B]) {
    await expect(u.page.locator('#aiSession')).toBeVisible({ timeout: 15_000 });
    await expect(u.page.locator('#aiSessionGoal')).toContainText('可用性を上げる案を決める');
    await expect(u.page.locator('#aiAgenda li')).toHaveCount(3);
    await expect(u.page.locator('#aiAgenda li[data-status="active"]')).toContainText('課題を出す（付箋）');
  }
  await expect(lastRun(A).locator('.ai-answer .text')).toHaveText('ようこそ。まず、今の構成の課題を付箋に書いてください。');
  // the board change is a proposal as always
  await lastRun(A).locator('button', { hasText: '適用する' }).click();
  await expect.poll(() => cellCount(B)).toBe(1);
  let last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.system).toContain('# Facilitation mode');
  expect(last.tools).toContain('update_session');
  // REVIEW.md (minor, 2026-12-14): starting another session while one is in
  // progress (somebody else started it a moment before) is refused, not replaced
  const fbody = { prompt: 'x', context: { text: '', ids: {}, selection: [], pageName: 'p' }, facilitate: { goal: '別の目的' } };
  const again = await request.post(`${BASE}/api/rooms/${room}/ai?name=carol`, { data: fbody, headers: { Origin: BASE } });
  expect(again.status()).toBe(409);
  expect((await again.json()).error).toBe('session_open');
  await expect(A.page.locator('#aiSessionGoal')).toContainText('可用性を上げる案を決める');

  // bob moves it on (anybody in the room can): the session goes with every request
  await script(request, 'facil', [
    { tools: [{ name: 'update_session', input: { done: [0], current: 1, decisions_add: ['Web を 2 AZ にする'] } }] },
    { text: '課題がそろいました。次は対策です。' },
  ]);
  await B.page.locator('#aiSession button', { hasText: '次へ進める' }).click();
  await expect(A.page.locator('#aiAgenda li[data-status="active"]')).toContainText('対策を考える', { timeout: 15_000 });
  await expect(A.page.locator('#aiAgenda li[data-status="done"]')).toContainText('課題を出す');
  await expect(A.page.locator('#aiOutcome')).toContainText('Web を 2 AZ にする');
  last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.messages[0].content.at(-1).text).toMatch(/^<session goal="\[\[mock:facil\]\] 可用性を上げる案を決める">\n0\. \[active\] 課題を出す[\s\S]*<digest>\nWeb は 1 AZ。/);

  // wrap up
  await script(request, 'facil', [
    { tools: [{ name: 'update_session', input: { finished: true, summary: '2 AZ 化を決めた。', actions_add: [{ text: '費用の見積もり', owner: 'bob', due: '12/20' }] } }] },
    { text: 'まとめました。お疲れさまでした。' },
  ]);
  await A.page.locator('#aiSession button', { hasText: 'まとめて終える' }).click();
  for (const u of [A, B]) {
    await expect(u.page.locator('#aiSessionState')).toHaveText('進行は終わりました', { timeout: 15_000 });
    await expect(u.page.locator('#aiOutcome')).toContainText('費用の見積もり（bob、12/20）');
    await expect(u.page.locator('#aiSession .ai-session-actions')).toBeHidden();
    await expect(u.page.locator('#aiFacilitate')).toBeVisible(); // a new session can start
  }
  // someone who comes later sees the session too
  const C = await openUser(browser, room, 'carol');
  await C.page.click('#aiBtn');
  await expect(C.page.locator('#aiOutcome')).toContainText('2 AZ 化を決めた。');
  // after the end, requests are normal again
  expect((await request.post(`${BASE}/api/rooms/${room}/ai/session?name=x`, { data: { action: 'end' }, headers: { Origin: BASE } })).status()).toBe(404);
  await closeAll([A, B, C]);
});

test('link mode: view links read the chat but cannot ask, edit links can', async ({ browser, request }) => {
  await script(request, 'hello', [{ text: 'こんにちは。' }], LINK_BASE);
  const created = await (await request.post(`${LINK_BASE}/api/rooms`, { headers: { Origin: LINK_BASE } })).json();
  const { room, links } = created;
  const E = await openUrl(browser, LINK_BASE + links.edit, 'editor');
  await ask(E, '[[mock:hello]] やあ');
  await expect(lastRun(E).locator('.ai-answer .text')).toContainText('こんにちは。', { timeout: 15_000 });
  const viewKey = new URL(LINK_BASE + links.view).searchParams.get('k');
  const editKey = new URL(LINK_BASE + links.edit).searchParams.get('k');
  const body = { prompt: 'x', context: { text: '', ids: {}, selection: [], pageName: 'p' } };
  expect((await request.post(`${LINK_BASE}/api/rooms/${room}/ai?k=${viewKey}`, { data: body, headers: { Origin: LINK_BASE } })).status()).toBe(403);
  expect((await request.post(`${LINK_BASE}/api/rooms/${room}/ai`, { data: body, headers: { Origin: LINK_BASE } })).status()).toBe(403);
  expect((await request.get(`${LINK_BASE}/api/rooms/${room}/ai/chat`)).status()).toBe(403);
  const chat = await (await request.get(`${LINK_BASE}/api/rooms/${room}/ai/chat?k=${viewKey}`)).json();
  expect(chat.entries.map(e => e.ev)).toEqual(['start', 'answer']);
  // the edit key of another room does not work
  const other = await (await request.post(`${LINK_BASE}/api/rooms`, { headers: { Origin: LINK_BASE } })).json();
  expect((await request.post(`${LINK_BASE}/api/rooms/${other.room}/ai?k=${editKey}`, { data: body, headers: { Origin: LINK_BASE } })).status()).toBe(403);
  const V = await openUrl(browser, LINK_BASE + links.view, 'viewer');
  await V.page.click('#aiBtn');
  await expect(V.page.locator('#aiForm')).toBeHidden();
  await expect(V.page.locator('#aiLog li')).toContainText('こんにちは。');
  await closeAll([E, V]);
});

test('daily limit: refused before the model is called, the request stays, it works again afterwards', async ({ browser, request }) => {
  const room = uniqueRoom('ai-limit');
  const A = await openUser(browser, room, 'alice');
  await script(request, 'lim', [{ text: '上限のテストの答え' }]);
  const before = await (await request.get(`${BASE}/__test/ai-limits`)).json();
  expect([before.all, before.user]).toEqual([10, 3]); // the defaults
  try {
    await request.post(`${BASE}/__test/ai-limits?user=0.000001`);
    await request.post(`${BASE}/__test/ai-limits?all=0`);
    await ask(A, '[[mock:lim]] 一回目');   // reaches the limit (if nothing was spent yet)
    await A.page.waitForTimeout(1000);
    const runs = await A.page.locator('#aiLog li.ai-run').count();
    await A.page.locator('#aiInput').fill('[[mock:lim]] 二回目');
    await A.page.locator('#aiSend').click();
    await expect(A.page.getByText('AI の今日の利用上限（1 人ぶん）に達しました').last()).toBeVisible();
    await expect(A.page.locator('#aiInput')).toHaveValue('[[mock:lim]] 二回目');
    expect(await A.page.locator('#aiLog li.ai-run').count()).toBe(runs);
    // another name is the same person; a forged X-Forwarded-For does not help
    const body = { prompt: 'x', context: { text: '', ids: {}, pageName: 'P' } };
    const r = await request.post(`${BASE}/api/rooms/other-${room}/ai?name=mallory`, { data: body, headers: { Origin: BASE, 'X-Forwarded-For': '9.9.9.9' } });
    expect(r.status()).toBe(429);
    expect((await r.json()).resetAt).toBeGreaterThan(Date.now());
  } finally {
    await request.post(`${BASE}/__test/ai-limits?all=${before.all}&user=${before.user}`);
  }
  await A.page.locator('#aiSend').click();
  await expect(lastRun(A).locator('.ai-answer .text')).toContainText('上限のテストの答え');
  expect((await (await request.get(`${BASE}/__test/ai-limits`)).json()).held).toBeLessThan(1e-6);
  await closeAll([A]);
});
