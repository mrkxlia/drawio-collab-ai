// Who is here, where their mouse is, what they selected.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, canvasPoint, insertVertex, inGraph, cellCount } from './helpers.mjs';

test('participant list shows everyone and updates on leave', async ({ browser }) => {
  const room = uniqueRoom('presence');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');

  await expect(A.page.locator('#peers .peer')).toHaveText(['alice', 'bob', 'carol'], { useInnerText: true });
  await expect(A.page.locator('#state')).toHaveText('オンライン');
  await C.context.close();
  await expect(A.page.locator('#peers .peer')).toHaveText(['alice', 'bob']);
  await closeAll([A, B]);
});

test('remote cursor with name follows the mouse', async ({ browser }) => {
  const room = uniqueRoom('cursor');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');

  const p = await canvasPoint(A, 0.5, 0.5);
  await A.page.mouse.move(p.x, p.y);
  await A.page.mouse.move(p.x + 40, p.y + 30, { steps: 4 });
  const cursor = B.frame.locator('.collab-cursor[data-name="alice"]');
  await expect(cursor).toBeVisible();
  await expect(cursor).toContainText('alice');
  const first = await cursor.boundingBox();

  await A.page.mouse.move(p.x + 200, p.y + 120, { steps: 6 });
  await expect.poll(async () => (await cursor.boundingBox()).x).toBeGreaterThan(first.x + 100);

  // leaving the canvas hides it
  await A.page.mouse.move(5, 5);
  await expect(cursor).toBeHidden();
  await closeAll([A, B]);
});

test('remote selection is highlighted in the user colour', async ({ browser }) => {
  const room = uniqueRoom('selection');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');

  const id = await insertVertex(A, 'DB', 100, 100);
  await expect.poll(() => cellCount(B)).toBe(1);
  const before = await B.frame.locator('svg path[stroke], svg rect[stroke]').count();
  await inGraph(A, (ui, graph, a) => graph.setSelectionCell(graph.model.getCell(a)), id);
  // mxCellHighlight draws an extra outline on B
  await expect.poll(() => B.frame.locator('svg path[stroke], svg rect[stroke]').count()).toBeGreaterThan(before);
  await closeAll([A, B]);
});
