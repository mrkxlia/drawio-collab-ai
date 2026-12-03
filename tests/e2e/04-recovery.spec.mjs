// Joining late, server restart, network outage.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, insertVertex, setLabel, getLabel,
  cellCount, testHook, canonical } from './helpers.mjs';

test('a user joining late gets the full current diagram', async ({ browser }) => {
  const room = uniqueRoom('late');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  for (let i = 0; i < 5; i++) await insertVertex(i % 2 ? B : A, 'shape' + i, i * 130, 60);
  const doc = await expectConverged([A, B]);

  const D = await openUser(browser, room, 'dave');
  await expect.poll(() => canonical(D)).toBe(doc);
  await closeAll([A, B, D]);
});

test('a user joining right after edits, before any snapshot exists, gets them', async ({ browser, request }) => {
  // regression: ops after the snapshot were lost for a joiner whose blank page
  // had another id (patched pages kept stale XML)
  const room = uniqueRoom('early');
  // no snapshot is taken in this room, so B must get the edits as ops
  await testHook(request, `/__test/nosnap?room=${room}`);
  const A = await openUser(browser, room, 'alice');
  for (let i = 0; i < 3; i++) await insertVertex(A, 'early' + i, i * 130, 60);
  const doc = await expectConverged([A]);
  expect((await testHook(request, `/__test/state?room=${room}`)).snapshotSeq).toBe(0);
  const B = await openUser(browser, room, 'bob');
  await expect.poll(() => canonical(B)).toBe(doc);
  await closeAll([A, B]);
});

test('diagram survives a server restart (persisted snapshot)', async ({ browser, request }) => {
  const room = uniqueRoom('persist');
  const A = await openUser(browser, room, 'alice');
  for (let i = 0; i < 3; i++) await insertVertex(A, 'keep' + i, i * 130, 60);
  const doc = await expectConverged([A]);
  // the client uploads a snapshot ~1.5 s after its last acknowledged op
  await expect.poll(async () => (await testHook(request, `/__test/state?room=${room}`)).snapshotSeq,
    { timeout: 10_000 }).toBeGreaterThan(0);
  await testHook(request, '/__test/flush');
  await A.context.close();

  await testHook(request, '/__test/reset'); // forget all in-memory state
  const B = await openUser(browser, room, 'bob');
  await expect.poll(() => canonical(B)).toBe(doc);
  await closeAll([B]);
});

test('edits made during a network outage are merged after reconnect', async ({ browser, request }) => {
  const room = uniqueRoom('outage');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');
  const shared = await insertVertex(A, 'shared', 50, 50);
  await expectConverged([A, B, C]);

  // cut everyone off for 3 s
  await testHook(request, `/__test/drop?room=${room}&ms=3000`);
  await expect(A.page.locator('#state')).not.toHaveText('オンライン');

  const offA = await insertVertex(A, 'made-offline-by-alice', 50, 200);
  const offB = await insertVertex(B, 'made-offline-by-bob', 250, 200);
  await setLabel(C, shared, 'renamed-offline-by-carol');

  await expect(A.page.locator('#state')).toHaveText('オンライン', { timeout: 20_000 });
  await expectConverged([A, B, C], 30_000);
  for (const u of [A, B, C]) {
    expect(await getLabel(u, offA)).toBe('made-offline-by-alice');
    expect(await getLabel(u, offB)).toBe('made-offline-by-bob');
    expect(await getLabel(u, shared)).toBe('renamed-offline-by-carol');
    expect(await cellCount(u)).toBe(3);
  }
  await closeAll([A, B, C]);
});

test('connection drop while sending does not duplicate shapes', async ({ browser, request }) => {
  const room = uniqueRoom('dup');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  // insert and immediately drop, so some ops are sequenced but not acknowledged
  await insertVertex(A, 'x1', 0, 0);
  await insertVertex(A, 'x2', 150, 0);
  await testHook(request, `/__test/drop?room=${room}&ms=500`);
  await insertVertex(A, 'x3', 300, 0);
  await expectConverged([A, B], 30_000);
  expect(await cellCount(A)).toBe(3);
  expect(await cellCount(B)).toBe(3);
  await closeAll([A, B]);
});
