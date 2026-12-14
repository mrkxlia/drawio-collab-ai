// Lines that do not cross shapes or run on top of each other (ADR 0023):
// the "線を整える" button for the drawn diagram, and the routing of the
// edges of an AI proposal. Checked on what draw.io really draws (the view).
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, inGraph } from './helpers.mjs';

const PORT = Number(process.env.TEST_PORT || 8090);
const BASE = `http://localhost:${PORT}`;

// What draw.io draws: every edge's path and every shape's box (with the label under icons),
// and the problems: an edge through a shape that is not one of its ends, two edges on the same line
function drawnProblems(u) {
  return inGraph(u, (ui, graph) => {
    const m = graph.model, view = graph.view;
    const R = window.CollabRoute;
    const boxes = [], edges = [];
    (function walk(c) {
      for (let i = 0; i < m.getChildCount(c); i++) {
        const ch = m.getChildAt(c, i);
        const st = view.getState(ch);
        if (st && m.isVertex(ch) && !(ch.style || '').includes('container=1') && !m.getChildCount(ch)) {
          let b = { id: ch.id, x: st.x, y: st.y, w: st.width, h: st.height };
          // the label under an icon
          if ((ch.style || '').includes('verticalLabelPosition=bottom') && st.text && st.text.boundingBox) {
            const t = st.text.boundingBox;
            const y1 = Math.max(b.y + b.h, t.y + t.height);
            b = { ...b, h: y1 - b.y };
          }
          boxes.push(b);
        }
        if (st && m.isEdge(ch) && st.absolutePoints) edges.push({ id: ch.id, s: ch.source && ch.source.id, t: ch.target && ch.target.id, p: st.absolutePoints.filter(Boolean).map(q => ({ x: q.x, y: q.y })) });
        walk(ch);
      }
    })(m.root);
    const out = [];
    for (const e of edges) {
      for (let i = 0; i + 1 < e.p.length; i++) {
        for (const b of boxes) {
          if (b.id === e.s || b.id === e.t) continue;
          if (R.segmentHitsBox(e.p[i], e.p[i + 1], { x: b.x + 1, y: b.y + 1, w: b.w - 2, h: b.h - 2 })) out.push(`${e.id} crosses ${b.id}`);
        }
      }
    }
    for (let a = 0; a < edges.length; a++) for (let b = a + 1; b < edges.length; b++) {
      const pa = edges[a].p, pb = edges[b].p;
      for (let i = 0; i + 1 < pa.length; i++) for (let j = 0; j + 1 < pb.length; j++) {
        if (R.segmentsOverlap(pa[i], pa[i + 1], pb[j], pb[j + 1], 3)) out.push(`${edges[a].id} along ${edges[b].id}`);
      }
    }
    return { problems: out, edges: edges.length };
  });
}

test('線を整える: lines go around shapes and apart, for everybody, undoable', async ({ browser }) => {
  const room = uniqueRoom('tidy');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  // a row of three shapes, edges straight across the middle one, and a fan-out
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent(), m = graph.model;
    const E = 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;';
    m.beginUpdate();
    try {
      const a = graph.insertVertex(p, 'ta', 'A', 40, 200, 100, 60);
      const b = graph.insertVertex(p, 'tb', 'B', 260, 200, 100, 60);
      const c = graph.insertVertex(p, 'tc', 'C', 480, 200, 100, 60);
      const d = graph.insertVertex(p, 'td', 'D', 480, 40, 100, 60);
      const e = graph.insertVertex(p, 'te', 'E', 480, 360, 100, 60);
      graph.insertEdge(p, 'e1', '', a, c, E);
      graph.insertEdge(p, 'e2', '', a, d, E);
      graph.insertEdge(p, 'e3', '', a, e, E);
      graph.insertEdge(p, 'e4', '', b, c, E);
    } finally { m.endUpdate(); }
  });
  const before = await drawnProblems(A);
  expect(before.problems.length).toBeGreaterThan(0); // e1 crosses B

  await A.page.click('#tidy');
  await expect(A.page.locator('#toasts')).toContainText('ページの線 4 本を引き直しました');
  const after = await drawnProblems(A);
  if (process.env.E2E_SHOTS) await A.page.screenshot({ path: process.env.E2E_SHOTS + '/tidy.png' });
  expect(after).toEqual({ problems: [], edges: 4 });
  // the same for everybody
  await expectConverged([A, B]);
  expect(await drawnProblems(B)).toEqual({ problems: [], edges: 4 });

  // one undo step back to the straight lines
  await inGraph(A, (ui) => ui.actions.get('undo').funct());
  expect(await inGraph(A, (ui, graph) => (graph.model.getCell('e1').geometry.points || []).length)).toBe(0);

  // only the selected edge
  await inGraph(A, (ui, graph) => graph.setSelectionCells([graph.model.getCell('e1')]));
  await A.page.click('#tidy');
  await expect(A.page.locator('#toasts')).toContainText('選択した線 1 本を引き直しました');
  expect(await inGraph(A, (ui, graph) => (graph.model.getCell('e1').geometry.points || []).length)).toBeGreaterThan(0);
  expect(await inGraph(A, (ui, graph) => (graph.model.getCell('e2').geometry.points || []).length)).toBe(0);
  expect(A.errors).toEqual([]);
  await closeAll([A, B]);
});

// REVIEW.md R19 (2026-12-14): a turned shape is avoided as it is drawn, and
// a line to a shape turned by 90 degrees ends square on the side it was routed to.
test('線を整える: turned shapes are avoided as drawn; lines end square on turned shapes', async ({ browser }) => {
  const A = await openUser(browser, uniqueRoom('tidy-rot'), 'alice');
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent(), m = graph.model;
    const E = 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;';
    m.beginUpdate();
    try {
      const a = graph.insertVertex(p, 'ra', 'A', 40, 200, 100, 60);
      const b = graph.insertVertex(p, 'rb', 'B', 520, 200, 100, 60);
      // a flat bar below the line, turned upright: it stands across the line
      graph.insertVertex(p, 'bar', '', 180, 380, 300, 20, 'rotation=90;fillColor=#999999;');
      // a target turned by 90 degrees
      const t = graph.insertVertex(p, 'rt', 'T', 520, 420, 120, 40, 'rotation=90;');
      graph.insertEdge(p, 'r1', '', a, b, E);
      graph.insertEdge(p, 'r2', '', a, t, E);
    } finally { m.endUpdate(); }
  });
  await A.page.click('#tidy');
  await expect(A.page.locator('#toasts')).toContainText('ページの線 2 本を引き直しました');
  const r = await inGraph(A, (ui, graph) => {
    const view = graph.view, R = window.CollabRoute;
    const drawn = id => { const c = graph.model.getCell(id), st = view.getState(c);
      return R.rotatedBox({ x: st.x, y: st.y, w: st.width, h: st.height }, Number(graph.getCellStyle(c).rotation) || 0); };
    const path = id => view.getState(graph.model.getCell(id)).absolutePoints.filter(Boolean).map(q => ({ x: q.x, y: q.y }));
    const bar = drawn('bar'), t = drawn('rt'), p1 = path('r1'), p2 = path('r2');
    const crosses = p1.some((q, i) => i + 1 < p1.length && R.segmentHitsBox(q, p1[i + 1], { x: bar.x + 1, y: bar.y + 1, w: bar.w - 2, h: bar.h - 2 }));
    const end = p2[p2.length - 1], prev = p2[p2.length - 2];
    const onSide = Math.abs(end.x - t.x) < 2 || Math.abs(end.x - t.x - t.w) < 2 || Math.abs(end.y - t.y) < 2 || Math.abs(end.y - t.y - t.h) < 2;
    const square = Math.abs(end.x - prev.x) < 1 || Math.abs(end.y - prev.y) < 1;
    return { crosses, onSide, square, style: graph.model.getCell('r2').style };
  });
  expect(r.crosses).toBe(false);
  expect(r.onSide).toBe(true);
  expect(r.square).toBe(true);
  expect(A.errors).toEqual([]);
  await closeAll([A]);
});

test('AI proposal: its edges are routed around the icons and apart', async ({ browser, request }) => {
  // icons in a row with the edge from the first to the last across the middle one, and a fan-out
  const E = 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;';
  const r = await request.post(`${BASE}/__test/ai-script?name=route1`, { data: [
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'add', id: 'n1', shape: 'aws4/application_load_balancer', x: 40, y: 160, label: 'ALB' },
      { op: 'add', id: 'n2', shape: 'aws4/ec2', x: 240, y: 160, label: 'web-01' },
      { op: 'add', id: 'n3', shape: 'aws4/rds', x: 440, y: 160, label: 'db' },
      { op: 'add', id: 'n4', shape: 'aws4/ec2', x: 240, y: 20, label: 'web-02' },
      { op: 'add', id: 'n5', shape: 'aws4/ec2', x: 240, y: 300, label: 'web-03' },
      { op: 'add', id: 'e1', type: 'edge', source: 'n1', target: 'n3', style: E },
      { op: 'add', id: 'e2', type: 'edge', source: 'n1', target: 'n2', style: E },
      { op: 'add', id: 'e3', type: 'edge', source: 'n1', target: 'n4', style: E },
      { op: 'add', id: 'e4', type: 'edge', source: 'n1', target: 'n5', style: E },
      { op: 'add', id: 'e5', type: 'edge', source: 'n4', target: 'n3', style: E },
      { op: 'add', id: 'e6', type: 'edge', source: 'n5', target: 'n3', style: E },
    ] } }] },
    { text: '構成を提案しました。' },
  ] });
  expect(r.ok()).toBeTruthy();
  const room = uniqueRoom('ai-route');
  const A = await openUser(browser, room, 'alice');
  await A.page.click('#aiBtn');
  await A.page.fill('#aiInput', '[[mock:route1]] 構成図を描いて');
  await A.page.press('#aiInput', 'Control+Enter');
  const run = A.page.locator('#aiLog li.ai-run').last();
  await run.locator('.ai-actions button', { hasText: '適用する' }).click({ timeout: 20_000 });
  await expect(run.locator('.ai-status')).toContainText('適用しました');
  const res = await drawnProblems(A);
  expect(res).toEqual({ problems: [], edges: 6 });
  // the edge from the first icon to the last goes around the middle one (waypoints set)
  expect(await inGraph(A, (ui, graph) => {
    const e = graph.model.getChildren(graph.getDefaultParent()).find(c => c.edge && c.source && c.target &&
      graph.convertValueToString(c.source) === 'ALB' && graph.convertValueToString(c.target) === 'db');
    return (e.geometry.points || []).length;
  })).toBeGreaterThan(0);
  if (process.env.E2E_SHOTS) await A.page.screenshot({ path: process.env.E2E_SHOTS + '/ai-route.png' });
  expect(A.errors).toEqual([]);
  await closeAll([A]);
});

// REVIEW.md (minor, 2026-12-14): on the whole page straight lines stay
// straight (they may be so on purpose); chosen ones become orthogonal.
test('線を整える: straight lines stay straight on the whole page, a chosen one is routed', async ({ browser }) => {
  const A = await openUser(browser, uniqueRoom('tidy-straight'), 'alice');
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent(), m = graph.model;
    m.beginUpdate();
    try {
      const a = graph.insertVertex(p, 'sa', 'A', 40, 200, 100, 60);
      const b = graph.insertVertex(p, 'sb', 'B', 520, 200, 100, 60);
      graph.insertVertex(p, 'sx', 'X', 280, 200, 100, 60);
      graph.insertEdge(p, 'straight', '', a, b, 'endArrow=block;html=1;');
      graph.insertEdge(p, 'ortho', '', a, b, 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;');
    } finally { m.endUpdate(); }
  });
  await A.page.click('#tidy');
  await expect(A.page.locator('#toasts')).toContainText('直線も直角に引き直すには');
  const styleOf = id => inGraph(A, (ui, graph, id) => graph.model.getCell(id).style, id);
  expect(await styleOf('straight')).toBe('endArrow=block;html=1;');
  await inGraph(A, (ui, graph) => graph.setSelectionCells([graph.model.getCell('straight')]));
  await A.page.click('#tidy');
  await expect(A.page.locator('#toasts')).toContainText('選択した線 1 本を引き直しました');
  expect(await styleOf('straight')).toContain('edgeStyle=orthogonalEdgeStyle');
  expect(A.errors).toEqual([]);
  await closeAll([A]);
});

// REVIEW.md R21 (2026-12-14): a shape moved into the way while the proposal
// waited: the proposal's lines are routed again when it is applied.
test('AI proposal: lines are routed again on approval when shapes moved meanwhile; one undo', async ({ browser, request }) => {
  const E = 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;';
  const room = uniqueRoom('ai-reroute');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent();
    graph.insertVertex(p, 'ma', 'A', 40, 200, 100, 60);
    graph.insertVertex(p, 'mb', 'B', 560, 200, 100, 60);
    graph.insertVertex(p, 'mx', 'X', 300, 420, 100, 60); // out of the way for now
  });
  await expectConverged([A, B]);
  const r = await request.post(`${BASE}/__test/ai-script?name=reroute1`, { data: [
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'add', id: 'e1', type: 'edge', source: 'c1', target: 'c2', style: E }] } }] },
    { text: '線を足します。' },
  ] });
  expect(r.ok()).toBeTruthy();
  await A.page.click('#aiBtn');
  await A.page.fill('#aiInput', '[[mock:reroute1]] A と B をつないで');
  await A.page.press('#aiInput', 'Control+Enter');
  const run = A.page.locator('#aiLog li.ai-run').last();
  await expect(run.locator('.ai-actions button', { hasText: '適用する' })).toBeVisible({ timeout: 20_000 });
  // meanwhile bob moves X into the straight way from A to B
  await inGraph(B, (ui, graph) => graph.moveCells([graph.model.getCell('mx')], 0, -220));
  await expectConverged([A, B]);
  await run.locator('.ai-actions button', { hasText: '適用する' }).click();
  await expect(run.locator('.ai-status')).toContainText('線 1 本を今の図に合わせて引き直しました');
  expect(await drawnProblems(A)).toEqual({ problems: [], edges: 1 });
  await expectConverged([A, B]);
  expect(await drawnProblems(B)).toEqual({ problems: [], edges: 1 });
  // the proposal and its new route are one undo step
  await inGraph(A, (ui) => ui.actions.get('undo').funct());
  expect(await inGraph(A, (ui, graph) => graph.model.getChildren(graph.getDefaultParent()).filter(c => c.edge).length)).toBe(0);
  expect(A.errors).toEqual([]);
  await closeAll([A, B]);
});

test('layout check: overlapping shapes go back to the model once, the fixed proposal comes out', async ({ browser, request }) => {
  const r = await request.post(`${BASE}/__test/ai-script?name=overlap1`, { data: [
    { tools: [{ name: 'edit_cells', input: { ops: [
      { op: 'add', id: 'n1', shape: 'general/rectangle', x: 40, y: 40, w: 120, h: 60, label: 'web' },
      { op: 'add', id: 'n2', shape: 'general/rectangle', x: 100, y: 60, w: 120, h: 60, label: 'db' },
    ] } }] },
    { text: 'できました。' },
    // after the layout check
    { tools: [{ name: 'edit_cells', input: { ops: [{ op: 'update', id: 'n2', x: 260, y: 40 }] } }] },
    { text: '重なりを直しました。' },
  ] });
  expect(r.ok()).toBeTruthy();
  const room = uniqueRoom('ai-check');
  const A = await openUser(browser, room, 'alice');
  await A.page.click('#aiBtn');
  await A.page.fill('#aiInput', '[[mock:overlap1]] 2 つ描いて');
  await A.page.press('#aiInput', 'Control+Enter');
  const run = A.page.locator('#aiLog li.ai-run').last();
  await expect(run.locator('.ai-actions button', { hasText: '適用する' })).toBeVisible({ timeout: 20_000 });
  await expect(run.locator('.ai-answer .text')).toHaveText('重なりを直しました。');
  // what the model got after its first answer
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  const check = last.messages.map(m => (Array.isArray(m.content) ? m.content : []).filter(b => b.type === 'text').map(b => b.text).join('')).find(t => t.startsWith('<layout_check>'));
  expect(check).toContain('"web" (n1) and "db" (n2) overlap');
  // the proposal has both operations: two shapes, db moved away
  await run.locator('.ai-actions button', { hasText: '適用する' }).click();
  await expect(run.locator('.ai-status')).toContainText('適用しました');
  const xs = await inGraph(A, (ui, graph) => graph.model.getChildren(graph.getDefaultParent()).filter(c => c.vertex)
    .map(c => [graph.convertValueToString(c), c.geometry.x]).sort());
  expect(xs).toEqual([['db', 260], ['web', 40]]);
  expect(A.errors).toEqual([]);
  await closeAll([A]);
});

test('instructions of the room and preset requests', async ({ browser, request }) => {
  const room = uniqueRoom('ai-instr');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await A.page.click('#aiBtn');
  await B.page.click('#aiBtn');
  // alice writes the room's instructions; bob sees them and a note
  await A.page.click('#aiInstr summary');
  await A.page.fill('#aiInstrText', 'ラベルは日本語で短く。本番系は赤');
  await A.page.click('#aiInstrSave');
  await expect(A.page.locator('#aiInstrState')).toHaveText('（設定あり）');
  await expect(B.page.locator('#toasts')).toContainText('alice さんが、この部屋の AI への指示を変更しました');
  await expect(B.page.locator('#aiInstrText')).toHaveValue('ラベルは日本語で短く。本番系は赤');
  await expect(B.page.locator('#aiInstrMeta')).toContainText('alice さんが');
  // bob's request carries them after the system prompt
  const r = await request.post(`${BASE}/__test/ai-script?name=hello1`, { data: [{ text: 'はい。' }] });
  expect(r.ok()).toBeTruthy();
  await B.page.fill('#aiInput', '[[mock:hello1]] こんにちは');
  await B.page.press('#aiInput', 'Control+Enter');
  await expect(B.page.locator('#aiLog li.ai-run').last().locator('.ai-answer .text')).toHaveText('はい。');
  const last = await (await request.get(`${BASE}/__test/ai-last`)).json();
  expect(last.system).toContain('<room_instructions>');
  expect(last.system).toContain('ラベルは日本語で短く。本番系は赤');
  // a newcomer sees them
  const C = await openUser(browser, room, 'carol');
  await C.page.click('#aiBtn');
  await expect(C.page.locator('#aiInstrState')).toHaveText('（設定あり）');
  // removing them
  await A.page.fill('#aiInstrText', '');
  await A.page.click('#aiInstrSave');
  await expect(B.page.locator('#aiInstrState')).toHaveText('');

  // presets: a built-in one fills the input; a personal one is kept in this browser only
  await A.page.selectOption('#aiPreset', { label: '配置を整える' });
  await expect(A.page.locator('#aiInput')).toHaveValue(/図形が重ならないように/);
  await A.page.fill('#aiInput', 'サブネットごとに枠で囲んで');
  A.page.once('dialog', d => d.accept('枠で囲む'));
  await A.page.click('#aiPresetSave');
  await expect(A.page.locator('#aiPreset optgroup[label="自分用"] option')).toHaveText(['枠で囲む']);
  await A.page.fill('#aiInput', '');
  await A.page.selectOption('#aiPreset', { label: '枠で囲む' });
  await expect(A.page.locator('#aiInput')).toHaveValue('サブネットごとに枠で囲んで');
  await expect(B.page.locator('#aiPreset optgroup[label="自分用"]')).toHaveCount(0);
  A.page.once('dialog', d => d.accept());
  await A.page.click('#aiPresetDelete');
  await expect(A.page.locator('#aiPreset optgroup[label="自分用"]')).toHaveCount(0);
  // broken personal presets (another version, an extension) are skipped, the page keeps working
  await A.page.evaluate(() => localStorage.setItem('collab-ai-presets', JSON.stringify([null, 1, { label: 'ok', prompt: 'p' }, { label: 2 }])));
  await A.page.reload();
  await A.page.click('#aiBtn');
  await expect(A.page.locator('#aiPreset optgroup[label="自分用"] option')).toHaveText(['ok']);
  await expect(A.page.locator('#tidy')).toBeVisible();
  expect([...A.errors, ...B.errors, ...C.errors]).toEqual([]);
  await closeAll([A, B, C]);
});
