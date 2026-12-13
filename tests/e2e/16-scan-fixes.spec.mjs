// Claude Security scan of 2026-12-13 (docs/REVIEW.md): what a crafted client
// sends cannot make a room impossible to load, and draw.io opened by another
// site does not join a room.
import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';
import { uniqueRoom, openUser, closeAll, insertVertex, expectConverged } from './helpers.mjs';

const PORT = Number(process.env.TEST_PORT || 8090);
const ORIGIN = `http://localhost:${PORT}`;

// A script client in the room: sends the messages, then leaves.
async function bot(request, room, messages) {
  const { drawio } = await (await request.get('/__test/state')).json();
  const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=${room}&name=bot&pv=4&dv=${encodeURIComponent(drawio)}`, { headers: { Origin: ORIGIN } });
  await new Promise(r => ws.once('message', r)); // welcome
  for (const m of messages) ws.send(JSON.stringify(m));
  await new Promise(r => setTimeout(r, 300));
  ws.close();
  await new Promise(r => ws.once('close', r));
}

test('a crafted op (a changed cell that is not an object) does not stop the room from loading', async ({ browser, request }) => {
  const room = uniqueRoom('s6');
  const a = await openUser(browser, room, 'A');
  await insertVertex(a, 'before', 40, 40);
  await bot(request, room, [{ t: 'op', id: 'evil:1', diff: { u: { p: { cells: { u: { c: 1 } } } } }, sb: { p: { c: null } } }]);
  // the one who was there stays, a new one loads the room
  const b = await openUser(browser, room, 'B');
  await insertVertex(b, 'after', 200, 40);
  await expectConverged([a, b]);
  expect(await a.frame.evaluate(() => window.__collab.resyncs || 0)).toBe(0);
  await closeAll([a, b]);
});

test('a snapshot that cannot be read does not stop the room from loading', async ({ browser, request }) => {
  const room = uniqueRoom('s14');
  await bot(request, room, [
    { t: 'op', id: 'evil:2', diff: { u: {} } },
    { t: 'snapshot', seq: 1, xml: '<mxfile><diagram id="p" name="P">!!! not base64 !!!</diagram></mxfile>' },
  ]);
  const a = await openUser(browser, room, 'A'); // online (the old client reloaded forever)
  expect(await a.frame.evaluate(() => window.__collab.skipped)).toBeGreaterThan(0);
  await insertVertex(a, 'works', 40, 40);
  const b = await openUser(browser, room, 'B');
  await expectConverged([a, b]);
  await closeAll([a, b]);
});

test('draw.io opened outside the room page (by another site) does not join the room', async ({ browser, request }) => {
  const room = uniqueRoom('s9');
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/drawio/index.html?embed=1&proto=json&room=${room}&name=x`);
  await page.waitForFunction(() => window.Draw && window.EditorUi, null, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => typeof window.__collab)).toBe('undefined');
  expect(await (await request.get('/__test/rooms')).json()).not.toContain(room);
  await context.close();
});
