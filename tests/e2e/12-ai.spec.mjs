// AI chat with a scripted model (AI_PROVIDER=mock, server/ai/mock.mjs): the
// proposal is only a preview until the person who asked approves it, then it
// reaches everybody as one undoable edit; concurrent edits by other people
// win over the proposal's deletes and keep their style keys; everybody sees
// the shared chat and which shapes a proposal touches.
import { test, expect } from '@playwright/test';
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
  expect(cfg.ai).toEqual({ enabled: true, provider: 'mock', model: 'mock' });
  for (const s of seen) expect(s).not.toContain(SECRET);
  expect(seen.length).toBeGreaterThan(5);
  await closeAll([A, V]);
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
