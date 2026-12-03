// Several people editing at the same moment must end up with the same diagram.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, insertVertex, setLabel, getLabel,
  inGraph, cellCount } from './helpers.mjs';

test('three users insert shapes at the same time: nothing is lost', async ({ browser }) => {
  const room = uniqueRoom('conc-insert');
  const users = await Promise.all(['alice', 'bob', 'carol'].map(n => openUser(browser, room, n)));

  await Promise.all(users.map((u, i) => inGraph(u, (ui, graph, a) => {
    for (let k = 0; k < 10; k++) {
      graph.insertVertex(graph.getDefaultParent(), null, a.n + '-' + k, k * 30, a.i * 100, 80, 40);
    }
  }, { n: u.name, i })));

  await expectConverged(users);
  for (const u of users) expect(await cellCount(u)).toBe(30);
  await closeAll(users);
});

test('same label edited by two users at once: both converge to one value', async ({ browser }) => {
  const room = uniqueRoom('conc-label');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');

  const id = await insertVertex(A, 'start', 50, 50);
  await expect.poll(() => cellCount(B)).toBe(1);
  await expect.poll(() => cellCount(C)).toBe(1);

  for (let round = 0; round < 10; round++) {
    await Promise.all([setLabel(A, id, 'A' + round), setLabel(B, id, 'B' + round)]);
  }
  await expectConverged([A, B, C]);
  const final = await getLabel(C, id);
  expect(['A9', 'B9']).toContain(final);
  await closeAll([A, B, C]);
});

test('move vs delete vs restyle on the same shape converges', async ({ browser }) => {
  const room = uniqueRoom('conc-mixed');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');

  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await insertVertex(A, 'n' + i, i * 150, 40));
  await expect.poll(() => cellCount(C)).toBe(4);

  await Promise.all([
    inGraph(A, (ui, graph, a) => graph.moveCells([graph.model.getCell(a[0])], 40, 200), ids),
    inGraph(B, (ui, graph, a) => graph.removeCells([graph.model.getCell(a[0])]), ids),
    inGraph(C, (ui, graph, a) => graph.setCellStyles('fillColor', '#ff0000', [graph.model.getCell(a[0])]), ids),
    inGraph(A, (ui, graph, a) => graph.setCellStyles('strokeColor', '#00ff00', [graph.model.getCell(a[1])]), ids),
    inGraph(B, (ui, graph, a) => graph.setCellStyles('fillColor', '#0000ff', [graph.model.getCell(a[1])]), ids),
    inGraph(C, (ui, graph, a) => graph.insertEdge(graph.getDefaultParent(), null, '',
      graph.model.getCell(a[2]), graph.model.getCell(a[3])), ids),
  ]);

  const doc = await expectConverged([A, B, C]);
  // both style edits on n1 survive (different attributes of the style string are
  // one attribute for draw.io: the whole style; last writer wins)
  expect(doc).toContain('n1');
  await closeAll([A, B, C]);
});
