// Hardening checks: WebSocket origin (CSWSH), outdated clients, message
// validation, rate limit, room size, CSP / caching / compression, and that the
// editor contacts no external host.
import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';
import { uniqueRoom, openUser, closeAll, inGraph, testHook, insertVertex, expectConverged } from './helpers.mjs';

const PORT = Number(process.env.TEST_PORT || 8090);
const ORIGIN = `http://localhost:${PORT}`;

function connect(room, { origin = ORIGIN, dv, pv = 4, extra = '', waitClose = false } = {}) {
  const headers = origin ? { Origin: origin } : {};
  const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=${room}&name=bot&pv=${pv}&dv=${encodeURIComponent(dv)}${extra}`, { headers });
  const messages = [];
  ws.on('message', d => messages.push(JSON.parse(d)));
  const result = new Promise(resolve => {
    ws.on('unexpected-response', (req, res) => resolve({ status: res.statusCode }));
    ws.on('close', (code) => resolve({ code, messages }));
    if (!waitClose) ws.on('open', () => resolve({ open: true, ws, messages }));
    ws.on('error', () => {});
  });
  return { ws, messages, result };
}

async function drawioVersion(request) {
  return (await testHook(request, '/__test/state')).drawio;
}

test('WebSocket from another origin or without Origin is refused', async ({ request }) => {
  const dv = await drawioVersion(request);
  expect((await connect('sec1', { origin: 'http://evil.example', dv }).result).status).toBe(403);
  expect((await connect('sec1', { origin: null, dv }).result).status).toBe(403);
  const ok = await connect('sec1', { dv }).result;
  expect(ok.open).toBe(true);
  ok.ws.close();
});

test('a client running another draw.io build is told to reload', async ({ request }) => {
  const r = await connect('sec2', { dv: '1.0.0', waitClose: true }).result;
  expect(r.code).toBe(4001);
  expect(r.messages[0].t).toBe('outdated');
  expect(r.messages[0].drawio).toBe(await drawioVersion(request));
  const r2 = await connect('sec2', { dv: await drawioVersion(request), pv: 1, waitClose: true }).result;
  expect(r2.code).toBe(4001);
});

test('malformed messages are ignored and floods are cut off', async ({ request }) => {
  const dv = await drawioVersion(request);
  const room = uniqueRoom('sec3');
  const c = await connect(room, { dv }).result;
  expect(c.open).toBe(true);
  c.ws.send(JSON.stringify({ t: 'op', id: 'x', diff: [1, 2, 3] }));
  c.ws.send(JSON.stringify({ t: 'sel', page: 'p', ids: Array.from({ length: 2000 }, (_, i) => 'c' + i) }));
  c.ws.send(JSON.stringify({ t: 'cursor', page: 'p', x: 'NaN', y: 1 }));
  c.ws.send(JSON.stringify({ t: 'whatever' }));
  c.ws.send(JSON.stringify({ t: 'view', page: 'p', x: 0, y: 0, w: 0, h: 10 }));
  c.ws.send(JSON.stringify({ t: 'op', id: 'y', diff: {}, sb: 'not an object' }));
  c.ws.send(JSON.stringify({ t: 'snapshot', seq: 0, xml: '<mxfile/>', label: 'x'.repeat(61) }));
  await new Promise(r => setTimeout(r, 300));
  const st = await testHook(request, `/__test/state?room=${room}`);
  expect(st.invalid).toBe(7);
  expect(st.seq).toBe(0);

  const closed = new Promise(resolve => c.ws.on('close', code => resolve(code)));
  for (let i = 0; i < 2000; i++) c.ws.send(JSON.stringify({ t: 'cursor', page: 'p', x: i, y: i }));
  expect(await closed).toBe(1008);
});

test('a broken handshake or an oversized / malformed frame never stops the server', async ({ request }) => {
  const net = await import('node:net');
  const raw = text => new Promise(resolve => {
    const sock = net.connect(PORT, 'localhost', () => sock.write(text));
    let got = '';
    sock.on('data', d => { got += d; });
    sock.on('close', () => resolve(got));
    sock.on('error', () => resolve(got));
    setTimeout(() => sock.destroy(), 2000);
  });
  // a URL that new URL() cannot read, before any authentication
  const bad = await raw(`GET //[ HTTP/1.1\r\nHost: localhost:${PORT}\r\nOrigin: ${ORIGIN}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  expect(bad).toMatch(/^HTTP\/1\.1 400/);
  expect((await request.get('/healthz')).ok()).toBe(true);

  const dv = await drawioVersion(request);
  // a frame over the 8 MB limit: the connection is closed (1009), the server stays up
  const c = await connect(uniqueRoom('sec9'), { dv }).result;
  expect(c.open).toBe(true);
  const closed = new Promise(resolve => c.ws.on('close', code => resolve(code)));
  c.ws.send('x'.repeat(9 * 1024 * 1024));
  expect(await closed).toBe(1009);
  // a frame with an invalid opcode
  const d = await connect(uniqueRoom('sec9'), { dv }).result;
  expect(d.open).toBe(true);
  const closed2 = new Promise(resolve => d.ws.on('close', code => resolve(code)));
  d.ws._socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0])); // opcode 3 (reserved), masked, empty
  expect(await closed2).toBe(1002);
  expect((await request.get('/healthz')).ok()).toBe(true);
  const e = await connect(uniqueRoom('sec9'), { dv }).result;
  expect(e.open).toBe(true);
  e.ws.close();
});

test('rooms are limited in size', async ({ request }) => {
  const dv = await drawioVersion(request);
  const room = uniqueRoom('sec4');
  const open = [];
  for (let i = 0; i < 20; i++) {
    const r = await connect(room, { dv }).result;
    expect(r.open).toBe(true);
    open.push(r.ws);
  }
  const extra = await connect(room, { dv }).result;
  expect(extra.code === 1013 || extra.open).toBeTruthy();
  if (extra.open) {
    const code = await new Promise(resolve => extra.ws.on('close', resolve));
    expect(code).toBe(1013);
  }
  open.forEach(ws => ws.close());
});

test('HTML has a CSP, bundles are compressed and revalidated', async ({ request }) => {
  for (const path of ['/', '/r/x', '/drawio/index.html']) {
    const res = await request.get(path);
    const csp = res.headers()['content-security-policy'];
    expect(csp, path).toContain("script-src 'self'");
    expect(csp, path).toContain("frame-ancestors 'self'");
    expect(csp, path).toContain("connect-src 'self'");
  }
  const app = await request.get('/drawio/js/app.min.js', { headers: { 'Accept-Encoding': 'gzip' } });
  expect(app.headers()['content-encoding']).toBe('gzip');
  expect(app.headers()['cache-control']).toBe('no-cache');
  const etag = app.headers()['etag'];
  expect(etag).toBeTruthy();
  const again = await request.get('/drawio/js/app.min.js', { headers: { 'If-None-Match': etag } });
  expect(again.status()).toBe(304);
});

test('the editor contacts no host other than this server', async ({ browser }) => {
  const room = uniqueRoom('external');
  const context = await browser.newContext();
  const external = [];
  context.on('request', r => {
    const u = new URL(r.url());
    if (u.protocol.startsWith('http') && u.host !== `localhost:${PORT}`) external.push(r.url());
  });
  const page = await context.newPage();
  const violations = [];
  page.on('console', m => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  await page.goto(`/r/${room}?name=alice`);
  const frame = await (await page.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.state === 'online', null, { timeout: 60_000 });
  frame.on && null;
  // open the cloud palettes and draw a few icons
  const titles = await frame.locator('.geSidebarContainer .geTitle').all();
  for (const t of titles.slice(0, 10)) await t.click({ timeout: 2000 }).catch(() => {});
  await frame.evaluate(() => {
    const g = window.__collab.ui.editor.graph;
    g.insertVertex(g.getDefaultParent(), null, 'EC2', 20, 20, 78, 78, 'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.ec2;');
    g.insertVertex(g.getDefaultParent(), null, '', 200, 20, 64, 64, 'image;image=img/lib/azure2/compute/Virtual_Machine.svg;');
  });
  await page.waitForTimeout(3000);
  expect(external).toEqual([]);
  console.log('CSP violations:', violations.length, violations.slice(0, 3));
  await context.close();
});

test('select-all is not broadcast as a huge remote selection', async ({ browser }) => {
  const room = uniqueRoom('bigsel');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await inGraph(A, (ui, graph) => {
    graph.model.beginUpdate();
    try { for (let i = 0; i < 80; i++) graph.insertVertex(graph.getDefaultParent(), null, 'n' + i, (i % 10) * 60, Math.floor(i / 10) * 40, 50, 30); }
    finally { graph.model.endUpdate(); }
  });
  await expectConverged([A, B]);
  // outlines drawn on the canvas, not counting the remote cursor arrows
  const outlines = () => B.frame.evaluate(() => [...document.querySelectorAll('svg path[stroke], svg rect[stroke]')]
    .filter(el => !el.closest('.collab-cursor')).length);
  const before = await outlines();
  await inGraph(A, (ui, graph) => graph.selectAll());
  await B.page.waitForTimeout(1000);
  expect(await outlines()).toBe(before);
  // a small selection is still shown
  await inGraph(A, (ui, graph) => graph.setSelectionCells(graph.getChildVertices().slice(0, 3)));
  await expect.poll(outlines).toBeGreaterThan(before);
  await closeAll([A, B]);
});
