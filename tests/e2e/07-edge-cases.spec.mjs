// Edge cases taken from draw.io's own realtime code (DrawioFileSync /
// DrawioFile.patch comments): page moves, removed containers and terminals,
// layout reactions, metadata values, file-level attributes.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, insertVertex, inGraph, cellCount } from './helpers.mjs';

test('concurrent page moves, renames and deletes converge', async ({ browser }) => {
  const room = uniqueRoom('pagemoves');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await inGraph(A, ui => { for (let i = 0; i < 4; i++) ui.insertPage(); });
  await expectConverged([A, B]);

  await Promise.all([
    inGraph(A, ui => { ui.movePage(0, 3); ui.movePage(1, 4); }),
    inGraph(B, ui => { ui.movePage(4, 0); ui.editor.graph.model.execute(new RenamePage(ui, ui.pages[2], 'renamed-by-bob')); }),
  ]);
  await expectConverged([A, B]);
  await Promise.all([
    inGraph(A, ui => ui.removePage(ui.pages[1])),
    inGraph(B, ui => ui.movePage(1, 3)),
  ]);
  const doc = await expectConverged([A, B]);
  expect(JSON.parse(doc).pages.length).toBe(4);
  await closeAll([A, B]);
});

test('child added to a container that another user deletes at the same time', async ({ browser }) => {
  const room = uniqueRoom('container');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const vpc = await inGraph(A, (ui, graph) => graph.insertVertex(graph.getDefaultParent(), null, 'VPC', 20, 20, 400, 300,
    'container=1;collapsible=0;fillColor=none;').id);
  await expectConverged([A, B]);

  await Promise.all([
    inGraph(A, (ui, graph, id) => graph.removeCells([graph.model.getCell(id)]), vpc),
    inGraph(B, (ui, graph, id) => graph.insertVertex(graph.model.getCell(id), null, 'EC2 in VPC', 40, 40, 80, 40), vpc),
  ]);
  const doc = await expectConverged([A, B]);
  for (const u of [A, B]) expect(u.errors).toEqual([]);
  console.log('container case cells:', JSON.parse(doc).pages[0].cells.length - 2);
  await closeAll([A, B]);
});

test('edge connected to a shape that another user deletes stays visible', async ({ browser }) => {
  const room = uniqueRoom('edges');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const x = await insertVertex(A, 'X', 20, 20);
  const y = await insertVertex(A, 'Y', 300, 20);
  await expectConverged([A, B]);

  const [, edgeId] = await Promise.all([
    inGraph(A, (ui, graph, id) => graph.removeCells([graph.model.getCell(id)], false), x),
    inGraph(B, (ui, graph, a) => graph.insertEdge(graph.getDefaultParent(), null, 'link',
      graph.model.getCell(a.x), graph.model.getCell(a.y)).id, { x, y }),
  ]);
  await expectConverged([A, B]);
  // an edge that still exists must have a terminal or a terminal point at both ends
  for (const u of [A, B]) {
    const r = await inGraph(u, (ui, graph, id) => {
      const e = graph.model.getCell(id);
      if (!e) return 'removed';
      const g = e.geometry;
      const ok = [true, false].every(s => e.getTerminal(s) != null || (g && g.getTerminalPoint(s) != null));
      const st = graph.view.getState(e);
      return ok && st && st.shape ? 'drawable' : 'invisible';
    }, edgeId);
    console.log(u.name, 'edge:', r);
    expect(r).not.toBe('invisible');
  }
  await closeAll([A, B]);
});

test('layout containers (stack layout) stay identical after remote inserts', async ({ browser }) => {
  const room = uniqueRoom('layout');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const list = await inGraph(A, (ui, graph) => graph.insertVertex(graph.getDefaultParent(), null, 'Services', 20, 20, 160, 30,
    'swimlane;childLayout=stackLayout;horizontal=1;startSize=30;horizontalStack=0;resizeParent=1;resizeParentMax=0;resizeLast=0;collapsible=1;').id);
  await expectConverged([A, B]);

  await Promise.all([
    inGraph(A, (ui, graph, id) => { for (let i = 0; i < 3; i++) graph.insertVertex(graph.model.getCell(id), null, 'a' + i, 0, 30, 160, 26, 'text;'); }, list),
    inGraph(B, (ui, graph, id) => { for (let i = 0; i < 3; i++) graph.insertVertex(graph.model.getCell(id), null, 'b' + i, 0, 30, 160, 26, 'text;'); }, list),
  ]);
  const doc = await expectConverged([A, B]);
  // stack layout: no two children overlap, parent grew to fit 6 rows
  const geo = await inGraph(A, (ui, graph, id) => {
    const p = graph.model.getCell(id);
    return { h: p.geometry.height, ys: p.children.map(c => c.geometry.y) };
  }, list);
  console.log('stack layout:', JSON.stringify(geo));
  expect(new Set(geo.ys).size).toBe(6);
  expect(geo.h).toBeGreaterThanOrEqual(30 + 6 * 26);
  await closeAll([A, B]);
});

test('metadata values (tooltip, custom properties, placeholders) sync', async ({ browser }) => {
  const room = uniqueRoom('metadata');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const id = await insertVertex(A, 'web01', 20, 20);
  await expectConverged([A, B]);
  await inGraph(A, (ui, graph, cid) => {
    const cell = graph.model.getCell(cid);
    const obj = mxUtils.createXmlDocument().createElement('object');
    obj.setAttribute('label', '%name% (%ip%)');
    obj.setAttribute('placeholders', '1');
    obj.setAttribute('name', 'web01');
    obj.setAttribute('ip', '10.0.1.15');
    obj.setAttribute('tooltip', 'Web server');
    graph.model.setValue(cell, obj);
  }, id);
  await expectConverged([A, B]);
  expect(await inGraph(B, (ui, graph, cid) => graph.getLabel(graph.model.getCell(cid)), id)).toBe('web01 (10.0.1.15)');
  expect(await inGraph(B, (ui, graph, cid) => graph.model.getCell(cid).getAttribute('tooltip'), id)).toBe('Web server');
  await closeAll([A, B]);
});
