// Fixes from the code review of 2026-12-07 (docs/REVIEW.md, "2026-12-07"):
// a room whose storage cannot be read, saves running at the same time, a
// crafted Office file, a proposal that puts a container into its own content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { Room } from './rooms.mjs';
import { FileStorage } from './storage.mjs';
import { readAttachments } from './ai/attachments.mjs';
import { layoutIssues, parentCycle } from './ai/layout.mjs';

const XML = n => `<mxfile><diagram id="p" name="P">${'x'.repeat(n)}</diagram></mxfile>`;

test('room: a storage error does not open the room (the real diagram is never overwritten)', async () => {
  const saved = [];
  const storage = { load: async () => { throw new Error('S3 503'); }, save: async (id, xml) => saved.push(xml) };
  const room = new Room('r1', { storage });
  await assert.rejects(room.ready, /S3 503/);
  room.snapshot = { xml: XML(1), seq: 5 }; // even if something set a snapshot
  await room.flush({ final: true });
  assert.deepEqual(saved, []);
  // "no diagram yet" is not an error
  const empty = new Room('r2', { storage: { load: async () => null, save: async () => {} } });
  await empty.ready;
  assert.equal(empty.failed, undefined);
});

test('room: saves run one at a time, the newest snapshot is written last', async () => {
  const order = [];
  let running = 0, overlap = false, started;
  const first = new Promise(r => { started = r; });
  const storage = {
    load: async () => null,
    save: async (id, xml) => {
      if (running++) overlap = true;
      started();
      await new Promise(r => setTimeout(r, order.length ? 0 : 30));
      order.push(xml);
      running--;
    },
  };
  const room = new Room('r3', { storage });
  await room.ready;
  room.snapshot = { xml: 'old', seq: 1 };
  const a = room.flush();                 // slow save of "old" has started
  await first;
  room.snapshot = { xml: 'new', seq: 2 };
  const b = room.flush({ final: true });  // the last person leaves meanwhile
  await Promise.all([a, b]);
  assert.equal(overlap, false);
  assert.deepEqual(order, ['old', 'new']);
});

test('file storage: saves of the same room at the same time do not collide', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'st-'));
  const s = new FileStorage(dir);
  const big = i => XML(200000) + i;
  await Promise.all([0, 1, 2, 3, 4].map(i => s.save('room', big(i))));
  assert.match(readFileSync(path.join(dir, 'room.drawio'), 'utf8'), /\d$/);
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  rmSync(dir, { recursive: true });
});

test('attachments: a crafted docx (unclosed tags) is read in linear time', () => {
  const docx = name => zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'word/document.xml': strToU8(name),
  });
  for (const body of ['<a '.repeat(200000), '<a b="'.repeat(100000), '<!--'.repeat(100000)]) {
    const t = Date.now();
    try { readAttachments([{ name: 'x.docx', data: Buffer.from(docx(body)).toString('base64') }]); } catch { /* refused is fine */ }
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  }
});

test('layout: a parent loop is found, and the layout check never hangs on one', () => {
  const ctx = [
    '<v id="a" style="container=1;" label="A" x="0" y="0" w="300" h="300"/>',
    '<v id="b" parent="a" style="container=1;" label="B" x="10" y="10" w="200" h="200"/>',
    '<v id="c" parent="b" style="rounded=1;" label="C" x="10" y="10" w="50" h="50"/>',
  ].join('\n');
  assert.equal(parentCycle(ctx, [{ op: 'update', id: 'c', x: 20 }]), null);
  assert.ok(parentCycle(ctx, [{ op: 'update', id: 'a', parent: 'c' }]));
  assert.ok(parentCycle(ctx, [{ op: 'update', id: 'a', parent: 'b' }, { op: 'update', id: 'z' }]));
  const t = Date.now();
  layoutIssues(ctx, [{ op: 'update', id: 'a', parent: 'c', x: 5 }]);
  assert.ok(Date.now() - t < 1000);
});
