// Disk use without a login (REVIEW.md, 2026-12-14; docs/adr/0006 addendum):
// when the stored rooms reach their limit, a new room is refused with a
// reason and the page stops reconnecting; rooms that exist still open.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, insertVertex, expectConverged, testHook } from './helpers.mjs';

test('a new room is refused with a reason when storage is full; an existing room still opens', async ({ browser, request }) => {
  const old = uniqueRoom('quota-old');
  const A = await openUser(browser, old, 'alice');
  await insertVertex(A, 'kept', 20, 20);
  await expectConverged([A]);
  await testHook(request, '/__test/flush');
  try {
    // the test server holds many rooms already: one more is too many
    await testHook(request, '/__test/quota?maxRooms=1');
    const B = await openUser(browser, uniqueRoom('quota-new'), 'bob', { waitOnline: false });
    await expect.poll(() => B.frame.evaluate(() => window.__collab.state)).toBe('denied');
    await expect(B.page.locator('#toasts .toast.warn')).toContainText('保存領域が一杯');
    await expect(B.page.locator('#state')).toHaveText(/開けません/);
    // it does not keep trying
    const sockets = [];
    B.page.on('websocket', ws => sockets.push(ws));
    await B.page.waitForTimeout(3000);
    expect(sockets.length).toBe(0);
    // the room that exists opens for a newcomer
    const C = await openUser(browser, old, 'carol');
    await expectConverged([A, C]);
    await closeAll([B, C]);
  } finally {
    await testHook(request, '/__test/quota?maxRooms=0');
  }
  await closeAll([A]);
});
