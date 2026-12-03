// ACCESS_MODE=link (second test server, see playwright.config.mjs): rooms are
// opened with capability links; the server enforces the role of the key.
import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';
import { openUrl, closeAll, expectConverged, insertVertex, inGraph, cellCount } from './helpers.mjs';

const PORT = Number(process.env.TEST_PORT || 8090) + 2;
const BASE = `http://localhost:${PORT}`;

async function createRoom(request) {
  const r = await request.post(BASE + '/api/rooms', { headers: { Origin: BASE } });
  expect(r.ok()).toBeTruthy();
  return r.json();
}

test('rooms are created from the lobby and opened only with their links', async ({ browser, request }) => {
  // lobby: only "create" in link mode
  const ctx = await browser.newContext();
  const lobby = await ctx.newPage();
  await lobby.goto(BASE + '/');
  await expect(lobby.locator('#openRoom')).toBeHidden();
  await lobby.locator('#name').fill('alice');
  await lobby.getByRole('button', { name: '新しい図を作成' }).click();
  await lobby.waitForURL(/\/r\/[A-Za-z0-9_-]+\?k=/);
  const frame = await (await lobby.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.state === 'online', null, { timeout: 60_000 });
  const A = { name: 'alice', context: ctx, page: lobby, frame, errors: [] };

  // the share dialog has an edit link and a view link
  await lobby.getByRole('button', { name: '共有' }).click();
  const inputs = lobby.locator('#shareLinks input');
  await expect(inputs).toHaveCount(2);
  const [editLink, viewLink] = [await inputs.nth(0).inputValue(), await inputs.nth(1).inputValue()];
  expect(editLink).not.toBe(viewLink);
  await lobby.getByRole('button', { name: '閉じる' }).click();

  // without a key or with a wrong one: no access
  const room = new URL(editLink).pathname.split('/').pop();
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage();
  await p2.goto(`${BASE}/r/${room}?name=mallory`);
  await expect(p2.locator('#state')).toHaveAttribute('data-s', 'forbidden');
  await p2.goto(`${BASE}/r/${room}?name=mallory&k=${'x'.repeat(32)}`);
  await expect(p2.locator('#state')).toHaveAttribute('data-s', 'forbidden');
  expect((await request.get(`${BASE}/api/rooms/${room}/history`)).status()).toBe(403);
  await ctx2.close();

  // edit link: a second editor
  const B = await openUrl(browser, editLink, 'bob');
  await insertVertex(B, 'from bob', 40, 40);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('a view link cannot edit, even with ?view=0 or a forged edit', async ({ browser, request }) => {
  const { links } = await createRoom(request);
  const A = await openUrl(browser, BASE + links.edit, 'alice');
  // "view=0" in the URL changes nothing: the key decides
  const V = await openUrl(browser, BASE + links.view + '&view=0', 'viewer');
  await expect(A.page.locator('#peers .peer')).toHaveText(['alice', 'viewer（閲覧）']);
  expect(await inGraph(V, (ui, graph) => graph.isEnabled())).toBe(false);
  await expect(V.page.locator('#historyBtn')).toBeVisible();
  await expect(V.page.locator('#versionForm')).toBeHidden();

  await insertVertex(A, 'from alice', 40, 40);
  await expect.poll(() => cellCount(V)).toBe(1);
  await inGraph(V, (ui, graph) => {
    graph.setEnabled(true);
    graph.insertVertex(graph.getDefaultParent(), null, 'hacked', 200, 40, 80, 40);
  });
  await V.page.waitForTimeout(1500);
  expect(await cellCount(A)).toBe(1);

  // the viewer can only hand out the view link
  await V.page.getByRole('button', { name: '共有' }).click();
  await expect(V.page.locator('#shareLinks input')).toHaveCount(1);
  expect(await V.page.locator('#shareLinks input').inputValue()).toBe(BASE + links.view);
  await closeAll([A, V]);
});

test('WebSocket and API refuse requests without a valid key; room creation needs same origin', async ({ request }) => {
  const { room, links } = await createRoom(request);
  const dv = (await (await request.get(BASE + '/__test/state')).json()).drawio;
  const status = extra => new Promise(resolve => {
    const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=${room}&name=bot&pv=4&dv=${encodeURIComponent(dv)}${extra}`,
      { headers: { Origin: BASE } });
    ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
    ws.on('open', () => { ws.close(); resolve(101); });
    ws.on('error', () => {});
  });
  expect(await status('')).toBe(403);
  expect(await status('&k=nope')).toBe(403);
  expect(await status('&k=' + new URL(BASE + links.edit).searchParams.get('k'))).toBe(101);
  // a key of another room does not open this one
  const other = await createRoom(request);
  expect(await status('&k=' + new URL(BASE + other.links.edit).searchParams.get('k'))).toBe(403);

  expect((await request.post(BASE + '/api/rooms', { headers: { Origin: 'http://evil.example' } })).status()).toBe(403);
  expect((await request.post(BASE + '/api/rooms')).status()).toBe(403);
});
