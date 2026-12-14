// New rooms are limited by what is stored and by how many one person opens
// (docs/adr/0006, addendum 2026-12-14; REVIEW.md: disk use in open mode).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { StorageQuota, dirBytes } from './quota.mjs';
import { FileStorage } from './storage.mjs';

test('quota: stored rooms, stored bytes and new rooms an hour', async () => {
  let t = 0;
  const q = new StorageQuota({ env: { MAX_STORED_ROOMS: '4', MAX_DATA_GB: '1', NEW_ROOMS_PER_HOUR: '2' },
    measure: async () => ({ rooms: 1, bytes: 100 }), now: () => t });
  await q.refresh();
  assert.equal(q.check('a'), null);
  q.opened('a'); q.opened('a');
  assert.equal(q.check('a'), 'too many new rooms');
  assert.equal(q.check('b'), null);               // somebody else may
  q.opened('b');
  assert.equal(q.check('b'), 'storage full');     // 1 stored + 3 new
  await q.refresh();                               // the new ones are measured now (if saved)
  assert.equal(q.check('b'), null);
  t += 61 * 60 * 1000;                             // an hour later
  assert.equal(q.check('a'), null);
  q.bytes = 1024 ** 3;
  assert.equal(q.check('c'), 'storage full');
  // 0 turns a limit off
  const off = new StorageQuota({ env: { MAX_STORED_ROOMS: '0', MAX_DATA_GB: '0', NEW_ROOMS_PER_HOUR: '0' }, measure: async () => ({ rooms: 1e9, bytes: 1e15 }) });
  await off.refresh();
  off.opened('a');
  assert.equal(off.check('a'), null);
  assert.equal(off.byWho.size, 0);
});

test('quota: what is stored is measured (diagrams counted, every file of DATA_DIR in bytes)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'quota-'));
  try {
    const s = new FileStorage(dir);
    await s.save('one', 'x'.repeat(10));
    await s.save('two', 'y'.repeat(20));
    mkdirSync(path.join(dir, 'history', 'one'), { recursive: true });
    writeFileSync(path.join(dir, 'history', 'one', 'v1.drawio'), 'z'.repeat(5));
    assert.deepEqual(await s.usage(), { rooms: 2, bytes: 0 });
    assert.equal(await dirBytes(dir), 35);
    assert.equal(await dirBytes(path.join(dir, 'missing')), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- the server ----------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
let server, dir, dv;

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'srvq-'));
  server = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(PORT), DATA_DIR: dir, COLLAB_TEST_HOOKS: '1',
      CONNECT_BURST: '100000', NEW_ROOMS_PER_HOUR: '2', JOIN_DROP_MS: '300' } });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) break; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  dv = (await (await fetch(BASE + '/__test/state')).json()).drawio;
});
after(() => { server.kill(); rmSync(dir, { recursive: true, force: true }); });

// the first message of a connection to the room, and how it ended
async function open(room, then) {
  const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=${room}&name=t&pv=4&dv=${encodeURIComponent(dv)}`, { headers: { Origin: BASE } });
  const first = JSON.parse(await new Promise(r => ws.once('message', r)));
  if (then) await then(ws, first);
  ws.close();
  const code = await new Promise(r => ws.once('close', c => r(c)));
  return { t: first.t, reason: first.reason, code };
}
const hook = async p => (await fetch(BASE + p)).text();

test('server: new rooms beyond the limits are refused with a reason; rooms that exist always open', async () => {
  // a room with a saved diagram
  assert.equal((await open('q1', async (ws, w) => {
    ws.send(JSON.stringify({ t: 'op', id: 'q1:1', diff: {} }));
    await new Promise(r => setTimeout(r, 100));
    ws.send(JSON.stringify({ t: 'snapshot', seq: w.seq + 1, xml: '<mxfile><diagram id="p" name="P"></diagram></mxfile>' }));
    await new Promise(r => setTimeout(r, 100));
  })).t, 'welcome');
  await hook('/__test/flush');
  assert.equal((await open('q2')).t, 'welcome');
  // a third new room in the hour
  const third = await open('q3');
  assert.deepEqual([third.t, third.reason, third.code], ['denied', 'too many new rooms', 4003]);
  // rooms that exist (in memory, or stored after a restart) still open
  assert.equal((await open('q1')).t, 'welcome');
  await hook('/__test/reset');
  assert.equal((await open('q1')).t, 'welcome');
  // the stored rooms reach their limit: no new room for anybody
  assert.match(await hook('/__test/quota?maxRooms=1&perHour=0'), /"rooms":1/);
  assert.equal((await open('q4')).reason, 'storage full');
  assert.equal((await open('q1')).t, 'welcome');
  // ... or the stored bytes
  await hook('/__test/quota?maxRooms=0&maxBytes=1');
  assert.equal((await open('q5')).reason, 'storage full');
  await hook('/__test/quota?maxBytes=0');
  assert.equal((await open('q5')).t, 'welcome');
});
