// The server as a whole (started as its own process): fixes from the Claude
// Security scan of 2026-12-13 that live in server.mjs (docs/REVIEW.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const HEADERS = { Origin: BASE };
let server, out = '', dir, dv;

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'srv-'));
  server = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, PORT: String(PORT), DATA_DIR: dir, COLLAB_TEST_HOOKS: '1', AI_PROVIDER: 'mock',
      CONNECT_BURST: '100000', JOIN_DROP_MS: '300', BODY_TIMEOUT_MS: '1500' } });
  server.stdout.on('data', d => { out += d; });
  server.stderr.on('data', d => { out += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) break; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  dv = (await (await fetch(BASE + '/__test/state')).json()).drawio;
});
after(() => { server.kill(); rmSync(dir, { recursive: true, force: true }); });

const rooms = async () => (await fetch(BASE + '/__test/rooms')).json();
const wait = ms => new Promise(r => setTimeout(r, ms));

test('S5: a client value in the URL cannot add lines to the log', async () => {
  const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=logroom&pv=0&dv=x%0AAUDIT%20%7B%22kind%22%3A%22run%22%7D%0A`, { headers: HEADERS });
  await new Promise(r => ws.on('close', r));
  await wait(100);
  assert.match(out, /reject outdated client logroom dv="x\\nAUDIT/);
  assert.equal(out.split('\n').some(l => l.startsWith('AUDIT')), false);
});

test('S8: a connection that closes while its room loads does not leave the room behind', async () => {
  // the upgrade request and a close frame in one write: the socket is closed
  // before the room has been read from storage
  const key = Buffer.from('0123456789abcdef').toString('base64');
  const req = `GET /rt?room=leak1&pv=4&dv=${encodeURIComponent(dv || '')} HTTP/1.1\r\nHost: localhost:${PORT}\r\nOrigin: ${BASE}\r\n` +
    `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
  const close = Buffer.from([0x88, 0x82, 1, 2, 3, 4, 0x03 ^ 1, 0xe8 ^ 2]); // masked close 1000
  const sock = net.connect(PORT, 'localhost');
  await new Promise(r => sock.on('connect', r));
  sock.write(Buffer.concat([Buffer.from(req), close]));
  await new Promise(r => { sock.on('close', r); sock.on('error', r); sock.resume(); });
  await wait(800); // JOIN_DROP_MS=300
  assert.equal((await rooms()).includes('leak1'), false);
});

test('S10: a slow request body holds no AI slot, and ends after BODY_TIMEOUT_MS', async () => {
  const slow = [];
  for (let i = 0; i < 30; i++) {
    const s = net.connect(PORT, 'localhost');
    s.on('error', () => {});
    s.write(`POST /api/rooms/slow${i}/ai?name=x HTTP/1.1\r\nHost: localhost:${PORT}\r\nOrigin: ${BASE}\r\nContent-Type: application/json\r\nContent-Length: 30000\r\n\r\n{"prompt":"`);
    slow.push(s);
  }
  await wait(300);
  const r = await fetch(`${BASE}/api/rooms/fast/ai/estimate?name=x`, { method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/json' }, body: '{}' });
  assert.notEqual(r.status, 429); // the old code: 429 files_busy (24 slots taken)
  const ended = await Promise.all(slow.map(s => new Promise(res => { s.on('close', () => res(true)); setTimeout(() => res(false), 4000); })));
  assert.ok(ended.every(Boolean), 'slow bodies are cut off');
});

test('S3: instructions and meeting notes only for a room somebody is in', async () => {
  const post = room => fetch(`${BASE}/api/rooms/${room}/ai/instructions?name=x`, { method: 'POST', headers: { ...HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
  assert.equal((await post('nobody1')).status, 409);
  const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=someone1&name=a&pv=4&dv=${encodeURIComponent(dv || '')}`, { headers: HEADERS });
  await new Promise(r => ws.on('message', r));
  assert.equal((await post('someone1')).status, 200);
  ws.close();
});

test('S9/S12: pages are not shared with a site that opened them; files are sent whole and streamed', async () => {
  for (const p of ['/', '/r/x', '/drawio/index.html']) {
    assert.equal((await fetch(BASE + p)).headers.get('cross-origin-opener-policy'), 'same-origin', p);
  }
  const file = path.join(ROOT, 'drawio-webapp/js/app.min.js');
  const r = await fetch(BASE + '/drawio/js/app.min.js', { headers: { 'Accept-Encoding': 'identity' } });
  assert.equal(Number(r.headers.get('content-length')), statSync(file).size);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(readFileSync(file)));
  // compressed at the same time: one compression, the same bytes for all
  const gz = await Promise.all([1, 2, 3].map(() => fetch(BASE + '/drawio/js/PreConfig.js', { headers: { 'Accept-Encoding': 'gzip' } }).then(x => x.text())));
  assert.equal(new Set(gz).size, 1);
});
