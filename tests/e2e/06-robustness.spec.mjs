// Gaps found by comparing with CryptPad's Diagram app: edit lock while loading,
// read-only viewers, typing while others edit, divergence detection, big diagrams.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, insertVertex, setLabel, getLabel,
  getGeometry, inGraph, cellCount, testHook } from './helpers.mjs';

test('editing is locked until the room state has arrived', async ({ browser, request }) => {
  const room = uniqueRoom('lock');
  const A = await openUser(browser, room, 'alice');
  await insertVertex(A, 'existing', 40, 40);
  await expectConverged([A]);

  // refuse connections for 12 s, then open a second user
  await testHook(request, `/__test/drop?room=${room}&ms=12000`);
  const B = await openUser(browser, room, 'bob', { waitOnline: false });
  expect(await B.frame.evaluate(() => window.__collab.state)).not.toBe('online');
  expect(await inGraph(B, (ui, graph) => graph.isEnabled())).toBe(false);
  // a click on the sidebar does nothing while locked
  await B.frame.locator('.geSidebarContainer a.geItem').first().click();
  expect(await cellCount(B)).toBe(0);

  await B.frame.waitForFunction(() => window.__collab.state === 'online', null, { timeout: 30_000 });
  await A.frame.waitForFunction(() => window.__collab.state === 'online', null, { timeout: 30_000 });
  expect(await inGraph(B, (ui, graph) => graph.isEnabled())).toBe(true);
  expect(await cellCount(B)).toBe(1);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('view-only users see changes but cannot edit', async ({ browser, request }) => {
  const room = uniqueRoom('view');
  const A = await openUser(browser, room, 'alice');
  const V = await openUser(browser, room, 'viewer', { view: true });
  await expect(A.page.locator('#peers .peer')).toHaveText(['alice', 'viewer（閲覧）']);
  expect(await inGraph(V, (ui, graph) => graph.isEnabled())).toBe(false);

  await insertVertex(A, 'from-alice', 40, 40);
  await expect.poll(() => cellCount(V)).toBe(1);

  // even if the viewer forces an edit in its browser, the server ignores it
  await inGraph(V, (ui, graph) => {
    graph.setEnabled(true);
    graph.insertVertex(graph.getDefaultParent(), null, 'hacked', 200, 40, 80, 40);
  });
  await V.page.waitForTimeout(1500);
  expect(await cellCount(A)).toBe(1);
  const st = await testHook(request, `/__test/state?room=${room}`);
  expect(st.seq).toBe(1);
  await closeAll([A, V]);
});

test('a user keeps typing a label while others edit the same and other shapes', async ({ browser }) => {
  const room = uniqueRoom('typing');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const x = await insertVertex(A, 'X', 40, 40);
  const y = await insertVertex(A, 'Y', 300, 40);
  await expectConverged([A, B]);

  // B opens the in-place editor on X and starts typing
  await inGraph(B, (ui, graph, id) => graph.startEditingAtCell(graph.model.getCell(id)), x);
  await B.page.keyboard.press('Control+A');
  await B.page.keyboard.type('Load ');

  // meanwhile A moves X, renames Y and adds Z
  await inGraph(A, (ui, graph, id) => graph.moveCells([graph.model.getCell(id)], 0, 150), x);
  await setLabel(A, y, 'Y2');
  const z = await insertVertex(A, 'Z', 40, 400);
  await expect.poll(() => getLabel(B, y)).toBe('Y2');

  // B's editor is still open and keeps the typed text
  expect(await inGraph(B, (ui, graph) => graph.isEditing())).toBe(true);
  await B.page.keyboard.type('Balancer');
  await inGraph(B, (ui, graph) => graph.stopEditing(false));

  const doc = await expectConverged([A, B]);
  for (const u of [A, B]) {
    expect(await getLabel(u, x)).toBe('Load Balancer');
    expect((await getGeometry(u, x)).y).toBeGreaterThan(150);
    expect(await getLabel(u, z)).toBe('Z');
  }
  expect(doc).toContain('Y2');
  await closeAll([A, B]);
});

test('a client whose state silently diverged is detected and resynced', async ({ browser, request }) => {
  const room = uniqueRoom('diverge');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const id = await insertVertex(A, 'truth', 40, 40);
  await insertVertex(A, 'other', 300, 40);
  await expectConverged([A, B]);
  // let both report their state hash for the current seq
  await A.page.waitForTimeout(2000);

  expect(await B.frame.evaluate(() => window.__collab.debugCorrupt())).toBe(true);
  expect(await getLabel(B, id)).toBe('CORRUPT');

  await expect.poll(() => getLabel(B, id), { timeout: 15_000 }).toBe('truth');
  expect(await B.frame.evaluate(() => window.__collab.resyncs)).toBeGreaterThan(0);
  expect((await testHook(request, `/__test/state?room=${room}`)).mismatches).toBeGreaterThan(0);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('large diagram (1,500 shapes): join time and edit latency', async ({ browser }) => {
  const room = uniqueRoom('large');
  const A = await openUser(browser, room, 'alice');
  await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent();
    graph.model.beginUpdate();
    try {
      let prev = null;
      for (let i = 0; i < 1500; i++) {
        const v = graph.insertVertex(p, null, 'node ' + i, (i % 50) * 100, Math.floor(i / 50) * 80, 80, 40,
          'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.ec2;');
        if (prev && i % 3 === 0) graph.insertEdge(p, null, '', prev, v);
        prev = v;
      }
    } finally {
      graph.model.endUpdate();
    }
  });
  await expectConverged([A], 60_000);
  await A.page.waitForTimeout(2500); // snapshot upload

  const t0 = Date.now();
  const B = await openUser(browser, room, 'bob');
  const joinMs = Date.now() - t0;
  await expectConverged([A, B], 60_000);

  const samples = [];
  for (let i = 0; i < 10; i++) {
    const label = 'big-' + i;
    await B.frame.evaluate(l => {
      window.__seen = new Promise(resolve => {
        const graph = window.__collab.ui.editor.graph;
        const check = () => {
          if (Object.values(graph.model.cells).some(c => c.value === l)) {
            graph.model.removeListener(check);
            resolve(performance.timeOrigin + performance.now());
          }
        };
        graph.model.addListener('change', check);
      });
    }, label);
    const t1 = await A.frame.evaluate(l => {
      const g = window.__collab.ui.editor.graph;
      g.model.setValue(Object.values(g.model.cells).find(c => c.vertex), l);
      return performance.timeOrigin + performance.now();
    }, label);
    samples.push(await B.frame.evaluate(() => window.__seen) - t1);
  }
  samples.sort((a, b) => a - b);
  console.log(`large: cells=${await cellCount(B)} join=${joinMs} ms, edit latency median ${samples[5].toFixed(0)} ms, max ${samples[9].toFixed(0)} ms`);
  expect(samples[5]).toBeLessThan(2000);
  await closeAll([A, B]);
});

// REVIEW.md (minor, 2026-12-14): an op that never arrived (a gap in the
// sequence numbers) makes the client reload at once, not only at the next
// hash check.
test('a missing op (gap in the sequence numbers) is noticed at once and the state reloaded', async ({ browser }) => {
  const room = uniqueRoom('seq-gap');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await insertVertex(B, 'first', 40, 40);
  await expectConverged([A, B]);
  // alice's browser loses the next op from the server
  await A.frame.evaluate(() => {
    const get = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get;
    window.__dropOp = true;
    Object.defineProperty(MessageEvent.prototype, 'data', { configurable: true, get() {
      const d = get.call(this);
      if (window.__dropOp && typeof d === 'string' && d.startsWith('{"t":"op"')) { window.__dropOp = false; return '{"t":"dropped"}'; }
      return d;
    } });
  });
  await insertVertex(B, 'lost on the way', 200, 40);
  await expect.poll(() => A.frame.evaluate(() => window.__dropOp)).toBe(false);
  await insertVertex(B, 'next', 360, 40);
  await expect.poll(() => A.frame.evaluate(() => window.__collab.gaps || 0), { timeout: 5_000 }).toBe(1);
  await expectConverged([A, B]);
  expect(await cellCount(A)).toBe(3);
  await closeAll([A, B]);
});
