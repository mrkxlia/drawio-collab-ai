// REVIEW.md R18 (rest, 2026-12-14): a diagram larger than one message is
// saved in parts; a room that cannot take more unsaved edits becomes
// read-only for everybody instead of cutting the connection on every edit.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, inGraph, insertVertex, expectConverged, testHook } from './helpers.mjs';

const MB = 1024 * 1024;
const state = (request, room) => testHook(request, `/__test/state?room=${room}`);

test('a diagram larger than one message is saved in parts and opens for a newcomer', async ({ browser, request }) => {
  test.setTimeout(120_000);
  const room = uniqueRoom('size-parts');
  const A = await openUser(browser, room, 'alice');
  // four changes of 3 MB each: every one fits a message, the diagram does not
  for (let i = 0; i < 4; i++) {
    await inGraph(A, (ui, graph, n) => graph.insertVertex(graph.getDefaultParent(), 'big' + n, String(n).repeat(3 * 1024 * 1024), n * 100, 0, 80, 40), i);
  }
  await expect.poll(async () => {
    const s = await state(request, room);
    return s.snapshotSeq === s.seq && s.snapshotLength > 12 * MB;
  }, { timeout: 30_000 }).toBe(true);
  expect(await A.frame.evaluate(() => window.__collab.snapshotParts)).toBeGreaterThan(0);
  expect(await A.frame.evaluate(() => window.__collab.snapshotTooLarge || 0)).toBe(0);
  // a newcomer gets the whole diagram (a welcome larger than one message)
  const B = await openUser(browser, room, 'bob');
  await insertVertex(B, 'after', 10, 200);
  await expectConverged([A, B], 60_000);
  await closeAll([A, B]);
});

test('a full room is read-only for everybody, keeps the connections, and is editable again once saved', async ({ browser, request }) => {
  test.setTimeout(120_000);
  const room = uniqueRoom('size-full');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await testHook(request, `/__test/nosnap?room=${room}`);
  await testHook(request, `/__test/unsaved?room=${room}&bytes=${200 * 1024}`);
  const sids = await Promise.all([A, B].map(u => u.frame.evaluate(() => window.__collab.sid)));
  // edits of 60 KB until the room is full
  for (let i = 0; i < 6; i++) {
    await inGraph(A, (ui, graph, n) => graph.insertVertex(graph.getDefaultParent(), 'v' + n, 'x'.repeat(60 * 1024), n * 90, 0, 80, 40), i);
    await A.page.waitForTimeout(150);
  }
  await expect.poll(() => B.frame.evaluate(() => window.__collab.frozen)).toBe(true);
  await expect.poll(() => A.frame.evaluate(() => window.__collab.frozen)).toBe(true);
  await expect(B.page.locator('#toasts .toast.warn')).toContainText('閲覧専用');
  expect((await state(request, room)).full).toBe(true);
  // the refused edit is gone from A, the editors are disabled, nobody was cut off
  expect(await A.frame.evaluate(() => window.__collab.refused)).toBeGreaterThan(0);
  expect(await inGraph(B, (ui, graph) => graph.isEnabled())).toBe(false);
  await expectConverged([A, B]);
  await new Promise(r => setTimeout(r, 1000));
  expect(await Promise.all([A, B].map(u => u.frame.evaluate(() => [window.__collab.sid, window.__collab.state])))).toEqual(sids.map(s => [s, 'online']));
  // snapshots are taken again: the room is saved and editable
  await testHook(request, `/__test/nosnap?room=${room}&on=0`);
  await expect.poll(() => B.frame.evaluate(() => window.__collab.frozen), { timeout: 30_000 }).toBe(false);
  expect(await inGraph(B, (ui, graph) => graph.isEnabled())).toBe(true);
  await insertVertex(B, 'again', 10, 300);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});
