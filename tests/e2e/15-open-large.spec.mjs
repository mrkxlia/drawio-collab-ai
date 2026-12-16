// Opening a large page: usable before everything is drawn (ADR 0026,
// public/collab-lazy.js). The result must be what draw.io itself would draw.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, inGraph, insertVertex, expectConverged, testHook } from './helpers.mjs';

// containers with children, edges with labels, icons with labels below, rotated and html shapes
async function fill(u, boxes) {
  await inGraph(u, (ui, graph, n) => {
    const root = graph.getDefaultParent();
    graph.model.beginUpdate();
    try {
      let last = null;
      for (let b = 0; b < n; b++) {
        const x = (b % 10) * 420, y = Math.floor(b / 10) * 320;
        const box = graph.insertVertex(root, 'b' + b, 'Box ' + b, x, y, 380, 280, 'swimlane;html=1;');
        const c = [0, 1, 2, 3].map(i => graph.insertVertex(box, `b${b}c${i}`, i === 1 ? '<b>html</b> ' + i : 'n' + i, 20 + (i % 2) * 180, 50 + (i >> 1) * 110, 60, 60,
          ['shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.ec2;verticalLabelPosition=bottom;verticalAlign=top;fillColor=#ED7100;html=1;', 'rounded=1;html=1;', 'ellipse;rotation=30;', 'shape=cylinder3;html=1;'][i]));
        graph.insertEdge(box, `b${b}e0`, 'edge label', c[0], c[1], 'edgeStyle=orthogonalEdgeStyle;html=1;');
        graph.insertEdge(box, `b${b}e1`, '', c[2], c[3]);
        if (last) graph.insertEdge(root, `l${b}`, 'next', last, box, 'dashed=1;html=1;');
        last = box;
      }
    } finally { graph.model.endUpdate(); }
  }, boxes);
}
const waiting = u => u.frame.evaluate(() => window.__collab.lazy.waiting);
const allDrawn = u => expect.poll(() => waiting(u), { timeout: 30_000 }).toBe(0);

// The drawing as text: every node in order, without generated ids.
const drawing = (u, redraw) => inGraph(u, (ui, graph, again) => {
  graph.clearSelection();
  if (again) graph.refresh(); // draw.io draws everything anew
  const b = graph.view.getGraphBounds();
  const svg = graph.view.getDrawPane().innerHTML.replace(/(id="|url\(#|url\(&quot;#|href="#)[^")&]*/g, '$1')
    // folding icons made while the room was loading have no hand cursor (with or without collab-lazy)
    .replace(/cursor: pointer; /g, '');
  return { nodes: svg.split(/(?=<g)/), bounds: [b.x, b.y, b.width, b.height].map(Math.round) };
}, !!redraw);

async function sameAsDrawio(u) {
  const mine = await drawing(u), full = await drawing(u, true);
  expect(mine.nodes.length).toBe(full.nodes.length);
  for (let i = 0; i < full.nodes.length; i++) expect(mine.nodes[i], 'node ' + i).toBe(full.nodes[i]);
  expect(mine.bounds).toEqual(full.bounds);
}

test('a large page can be used before it is drawn, and ends up as draw.io draws it', async ({ browser, request }) => {
  const room = uniqueRoom('open');
  const A = await openUser(browser, room, 'alice');
  await fill(A, 150); // about 1,200 cells
  await expectConverged([A]);

  const B = await openUser(browser, room, 'bob');
  const info = await B.frame.evaluate(() => ({ deferred: window.__collab.lazy.deferred, peers: window.__collab.peers.length }));
  expect(info.deferred).toBeGreaterThan(1000);
  expect(info.peers).toBe(2); // the early connection is the only one
  await allDrawn(B);
  await sameAsDrawio(B);
  await expectConverged([A, B]);

  // edits while the rest is being drawn: own, remote, deletion of undrawn shapes
  // drawing in steps is held back for carol: how much is left when she starts
  // editing must not depend on how fast the machine is
  const C = await openUser(browser, room, 'carol', { init: () => { window.__collabLazyHold = true; } });
  const early = await C.frame.evaluate(() => {
    const g = window.__collab.ui.editor.graph, left = window.__collab.lazy.waiting;
    g.model.setValue(g.model.getCell('b149'), 'renamed early');
    g.moveCells([g.model.getCell('b148c0')], 7, 7);
    g.removeCells([g.model.getCell('b147')]);
    g.insertVertex(g.getDefaultParent(), 'new1', 'new', 10, 10, 60, 30);
    return left;
  });
  expect(early).toBeGreaterThan(0);
  await inGraph(A, (ui, g) => { g.model.setValue(g.model.getCell('b146'), 'from alice'); g.removeCells([g.model.getCell('b145')]); });
  await expect.poll(() => inGraph(C, (ui, g) => g.model.getCell('b146').value)).toBe('from alice');
  expect(await waiting(C)).toBeGreaterThan(0); // alice's edit came while the rest was undrawn
  await C.frame.evaluate(() => { window.__collabLazyHold = false; });
  await allDrawn(C);
  await expectConverged([A, B, C]);
  await sameAsDrawio(C);
  expect(await inGraph(C, (ui, g) => [g.model.getCell('b149').value, g.model.getCell('b147') == null, g.model.getCell('b146').value]))
    .toEqual(['renamed early', true, 'from alice']);
  // undo works on what was not drawn yet when it changed
  await inGraph(C, ui => { for (let i = 0; i < 4; i++) ui.editor.undoManager.undo(); });
  await expectConverged([A, B, C]);
  await sameAsDrawio(C);
  expect((await testHook(request, `/__test/state?room=${room}`)).mismatches).toBe(0);
  for (const u of [A, B, C]) expect(u.errors).toEqual([]);
  await closeAll([A, B, C]);
});

test('exporting at once contains every shape; changing pages; zooming and scrolling meanwhile', async ({ browser }) => {
  const room = uniqueRoom('open2');
  const A = await openUser(browser, room, 'alice');
  await fill(A, 150);
  await inGraph(A, ui => { ui.insertPage(); });
  await insertVertex(A, 'small page', 50, 50);
  await expectConverged([A]);

  const B = await openUser(browser, room, 'bob', { view: true });
  const svg = await inGraph(B, (ui, g) => {
    const s = g.getSvg();
    return { left: window.__collab.lazy.waiting, icons: (s.outerHTML.match(/edge label/g) || []).length };
  });
  expect(svg.left).toBe(0);
  expect(svg.icons).toBeGreaterThanOrEqual(150);

  // page 2 and back, twice, without waiting; then zooming and scrolling while the
  // rest is drawn. Counted in the same call: a fast machine draws the rest before
  // the next call from the test arrives.
  const left = await inGraph(A, (ui, g) => {
    for (const i of [0, 1, 0]) ui.selectPage(ui.pages[i]);
    const n = window.__collab.lazy.waiting;
    g.zoomTo(1); g.container.scrollLeft += 500;
    return n;
  });
  expect(left).toBeGreaterThan(0);
  await allDrawn(A);
  await sameAsDrawio(A);
  await inGraph(A, ui => ui.selectPage(ui.pages[1]));
  expect(await waiting(A)).toBe(0); // small pages are drawn at once
  expect(await inGraph(A, (ui, g) => g.container.textContent.includes('small page'))).toBe(true);
  for (const u of [A, B]) expect(u.errors).toEqual([]);
  await closeAll([A, B]);
});
