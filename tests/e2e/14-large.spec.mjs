// Large diagrams: edits are sent and applied through the changed cells only
// (ADR 0025). These tests check that the quick way gives the same document as
// the complete one, and that what it cannot see is found when it gets quiet.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, inGraph, insertVertex, expectConverged, canonical } from './helpers.mjs';

const counters = u => u.frame.evaluate(() => {
  const a = window.__collab;
  return { direct: a.direct || 0, renders: a.renders || 0, missed: a.missed || 0, shadowErrors: a.shadowErrors || 0, resyncs: a.resyncs || 0 };
});

test("draw.io's diffPages with a list of changed cells", async ({ browser }) => {
  const A = await openUser(browser, uniqueRoom('lg-api'), 'alice');
  const r = await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent();
    const [a, b] = [0, 1].map(i => graph.insertVertex(p, 'c' + i, 'x', i * 200, 0, 80, 40));
    const before = ui.clonePages(ui.pages);
    const move = c => { const g = c.geometry.clone(); g.x += 10; graph.model.setGeometry(c, g); };
    move(a); move(b);
    const id = ui.currentPage.getId();
    const cells = d => Object.keys(((d.u || {})[id] || { cells: {} }).cells.u || {});
    return { all: cells(ui.diffPages(before, ui.pages)), one: cells(ui.diffPages(before, ui.pages, {}, { [id]: { c0: true } })),
      skipped: cells(ui.diffPages(before, ui.pages, { [id]: true }, {})) };
  });
  expect(r).toEqual({ all: ['c0', 'c1'], one: ['c0'], skipped: [] });
  await closeAll([A]);
});

test('remote edits on top of unconfirmed own edits: same result whatever the order', async ({ browser }) => {
  const room = uniqueRoom('lg-pending');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');
  const users = [A, B, C];
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent();
    const box = graph.insertVertex(p, 'box', 'box', 0, 300, 400, 200, 'container=1;');
    for (let i = 0; i < 6; i++) graph.insertVertex(i < 3 ? p : box, 's' + i, 's' + i, (i % 3) * 120, 20, 80, 40, 'fillColor=#ffffff;');
    graph.insertEdge(p, 'e1', '', graph.model.getCell('s0'), graph.model.getCell('s1'));
  });
  await expectConverged(users);
  // pairs of edits made at the same moment; both are sent before either arrives
  const edits = {
    label: (g, n) => g.model.setValue(g.model.getCell('s0'), 'L' + n),
    otherLabel: (g, n) => g.model.setValue(g.model.getCell('s1'), 'M' + n),
    fill: g => g.setCellStyles('fillColor', '#ff0000', [g.model.getCell('s2')]),
    stroke: g => g.setCellStyles('strokeColor', '#00ff00', [g.model.getCell('s2')]),
    insert: g => g.insertVertex(g.getDefaultParent(), null, 'new', 500, 0, 40, 40),
    order: g => g.orderCells(false, [g.model.getCell('s0')]),
    intoBox: g => g.model.add(g.model.getCell('box'), g.model.getCell('s1')),
    rewire: g => g.model.setTerminal(g.model.getCell('e1'), g.model.getCell('s2'), false),
    childLabel: (g, n) => g.model.setValue(g.model.getCell('s4'), 'C' + n),
    removeChild: g => g.removeCells([g.model.getCell('s5')].filter(Boolean)),
    removeBox: g => g.removeCells([g.model.getCell('box')].filter(Boolean)),
  };
  const pairs = [['label', 'otherLabel'], ['label', 'label'], ['fill', 'stroke'], ['insert', 'label'], ['insert', 'insert'], ['order', 'insert'],
    ['order', 'fill'], ['intoBox', 'otherLabel'], ['rewire', 'label'], ['removeChild', 'childLabel'], ['childLabel', 'removeBox']];
  const run = (u, name, n) => u.frame.evaluate(([src, k]) => {
    const g = window.__collab.ui.editor.graph;
    (0, eval)('(' + src + ')')(g, k);
    window.__collab.flush();
  }, [edits[name].toString(), n]);
  let n = 0;
  for (const [x, y] of pairs) {
    await Promise.all([run(A, x, ++n), run(B, y, ++n)]);
    await expectConverged(users);
  }
  await A.page.waitForTimeout(1500); // the check of the whole document
  await expectConverged(users);
  for (const u of users) {
    const c = await counters(u);
    expect(c).toMatchObject({ missed: 0, shadowErrors: 0, resyncs: 0 });
    expect(c.direct).toBeGreaterThan(0);
    expect(u.errors).toEqual([]);
  }
  await closeAll(users);
});

test('a change that bypasses the model is found and sent when it gets quiet', async ({ browser }) => {
  const room = uniqueRoom('lg-bypass');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const a = await insertVertex(A, 'a', 0, 0);
  const b = await insertVertex(A, 'b', 200, 0);
  await expectConverged([A, B]);
  await A.page.waitForTimeout(1500);
  // the geometry of "a" is changed in place; only the label of "b" goes through the model
  await inGraph(A, (ui, graph, ids) => {
    graph.model.getCell(ids[0]).geometry.x = 777;
    graph.model.setValue(graph.model.getCell(ids[1]), 'b2');
  }, [a, b]);
  await expect.poll(() => inGraph(B, (ui, graph, id) => graph.model.getCell(id).geometry.x, a)).toBe(777);
  expect((await counters(A)).missed).toBe(1);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('a viewer\'s own changes do not survive; pages that are not shown stay in sync', async ({ browser }) => {
  const room = uniqueRoom('lg-view');
  const A = await openUser(browser, room, 'alice');
  const V = await openUser(browser, room, 'eve', { view: true });
  const id = await insertVertex(A, 'a', 0, 0);
  await expectConverged([A, V]);
  await inGraph(V, (ui, graph, i) => graph.model.setValue(graph.model.getCell(i), 'forced'), id);
  await insertVertex(A, 'b', 200, 0);
  await expectConverged([A, V]);
  expect(await canonical(V)).not.toContain('forced');
  // alice works on a second page while eve stays on the first
  await inGraph(A, ui => { ui.insertPage(); });
  await insertVertex(A, 'on page 2', 50, 50);
  await expectConverged([A, V]);
  const before = (await counters(V)).direct;
  await insertVertex(A, 'on page 2 again', 250, 50);
  await expectConverged([A, V]);
  expect((await counters(V)).direct).toBeGreaterThan(before);
  expect(await canonical(V)).toContain('on page 2 again');
  await A.page.waitForTimeout(1500);
  for (const u of [A, V]) expect(await counters(u)).toMatchObject({ missed: 0, shadowErrors: 0, resyncs: 0 });
  await closeAll([A, V]);
});

test("other people's moving cursors do not delay edits", async ({ browser }) => {
  const room = uniqueRoom('lg-cursor');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await expectConverged([A, B]);
  const box = await B.page.locator('iframe#editor').boundingBox();
  let moving = true;
  const mover = (async () => {
    for (let i = 0; moving; i++) { await B.page.mouse.move(box.x + 400 + (i % 40) * 5, box.y + 300 + (i % 7) * 5); await B.page.waitForTimeout(15); }
  })();
  await expect.poll(() => A.frame.evaluate(() => Object.keys(window.__collab.cursors).length)).toBe(1);
  // the edit must leave with the normal flush, not with the check 1 s later
  const waits = [];
  for (let i = 0; i < 15; i++) {
    waits.push(await A.frame.evaluate(async n => {
      const g = window.__collab.ui.editor.graph, seq = window.__collab.seq, t = performance.now();
      g.insertVertex(g.getDefaultParent(), null, 'c' + n, 20 * n, 20 * n, 60, 30);
      while (window.__collab.seq === seq) await new Promise(r => setTimeout(r, 5));
      return performance.now() - t;
    }, i));
  }
  moving = false;
  await mover;
  console.log('edit to confirmation with a moving cursor: max ' + Math.max(...waits).toFixed(0) + ' ms');
  expect((await counters(A)).missed).toBe(0);
  expect(Math.max(...waits)).toBeLessThan(800);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

// REVIEW.md R18: a change larger than one message (opening a very large
// diagram, a huge image) used to make the server close the connection, and the
// browser sent it again on every reconnect.
test('a change too large to send is undone with a notice; the connection stays', async ({ browser }) => {
  const room = uniqueRoom('lg-toolarge');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const sid = await A.frame.evaluate(() => window.__collab.sid);
  await inGraph(A, (ui, graph) => graph.insertVertex(graph.getDefaultParent(), 'huge', 'x'.repeat(9 * 1024 * 1024), 0, 0, 80, 40));
  await expect(A.page.locator('#toasts .toast.warn')).toContainText('大きすぎて共有できない', { timeout: 15_000 });
  await expect.poll(() => inGraph(A, (ui, graph) => graph.model.getCell('huge') == null)).toBe(true);
  await new Promise(r => setTimeout(r, 2000)); // a closed connection would show by now
  const after = await A.frame.evaluate(() => ({ sid: window.__collab.sid, state: window.__collab.state, pending: window.__collab.pending, tooLarge: window.__collab.tooLarge }));
  expect(after).toEqual({ sid, state: 'online', pending: 0, tooLarge: 1 });
  // later edits are shared as before
  await insertVertex(A, 'small', 10, 10);
  await expectConverged([A, B]);
  expect(await inGraph(B, (ui, graph) => graph.model.getCell('huge') == null)).toBe(true);
  await closeAll([A, B]);
});
