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

// ---------- security review, 2026-12-07 (second) ----------
import zlib from 'node:zlib';
import { History } from './persist.mjs';
import * as sandbox from './ai/sandbox.mjs';

// the longest time the server's own thread was blocked while fn ran
async function blockedWhile(fn) {
  let last = performance.now(), worst = 0;
  const t = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 5);
  try { await fn(); } finally { clearInterval(t); }
  return worst;
}
function pdfWith(content) {
  const z = zlib.deflateSync(content);
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R>>'];
  return Buffer.concat([Buffer.from('%PDF-1.4\n' + objs.map((o, i) => `${i + 1} 0 obj${o}endobj\n`).join('') + `4 0 obj<</Length ${z.length}/Filter/FlateDecode>>stream\n`),
    z, Buffer.from('\nendstream endobj\ntrailer<</Root 1 0 R/Size 5>>\n%%EOF')]);
}

test('sandbox: a file that unpacks to a lot of work does not stop the server', async () => {
  const docx = zipSync({ 'word/document.xml': strToU8('<w:p><w:t>a</w:t></w:p>'.repeat(1_500_000)) });
  const list = [{ name: 'x.docx', data: Buffer.from(docx).toString('base64') }];
  let r;
  const blocked = await blockedWhile(async () => { r = await sandbox.readAttachments(list, {}); });
  assert.equal(r.meta[0].kind, 'docx');
  assert.ok(blocked < 500, `blocked ${blocked} ms`);
  // and it is ended when it takes too long; the next job runs
  const pdf = pdfWith('BT ET\n'.repeat(5_000_000));
  const t = Date.now();
  await assert.rejects(sandbox.runJob('pdfText', [pdf], { ms: 1000 }), e => e.code === 'too_complex');
  assert.ok(Date.now() - t < 5000);
  assert.equal((await sandbox.pdfText(pdfWith('BT ET'))).total, 1);
  // the reason of a refusal comes through
  await assert.rejects(sandbox.readAttachments([{ name: 'x.bin', data: 'AAAA' }], {}), e => e.code === 'unsupported_type' && e.file === 'x.bin');
});

function roomWith(...people) {
  const room = new Room('r', { storage: { load: async () => null, save: async () => {} } });
  const got = {};
  for (const [sid, viewer] of people) {
    got[sid] = [];
    room.join(sid, { readyState: 1, send: m => got[sid].push(JSON.parse(m).t), close: code => got[sid].push('close ' + code) }, sid, null, viewer);
  }
  return { room, got, resyncs: sid => got[sid].filter(t => t === 'resync').length };
}

test('room: a viewer cannot make editors reload, but is still checked; one vote each; no votes ahead', () => {
  const { room, resyncs } = roomWith(['ed', false], ['view', true], ['ed2', false]);
  room.op('ed', { id: 'a', diff: {} });
  room.check('view', { seq: 1, h: 'bad' });
  room.check('ed', { seq: 1, h: 'good' });
  assert.equal(resyncs('ed'), 0);
  room.check('view', { seq: 1, h: 'bad' });
  assert.deepEqual([resyncs('ed'), resyncs('view')], [0, 1]);
  for (let i = 0; i < 5; i++) room.check('ed2', { seq: 1, h: 'other' });
  assert.deepEqual([resyncs('ed'), resyncs('ed2')], [0, 5]);
  // somebody whose state goes wrong later, without a new edit, is still found
  room.check('ed2', { seq: 1, h: 'good' });
  room.check('ed2', { seq: 1, h: 'broken' });
  assert.deepEqual([resyncs('ed'), resyncs('ed2')], [0, 6]);
  room.check('ed2', { seq: 2, h: 'future' });
  assert.equal(room.checks.has(2), false);
});

test('room: edits without a snapshot and the catch-up tail are bounded', () => {
  const { room, got } = roomWith(['ed', false]);
  const MB = 1024 * 1024;
  for (let i = 1; i <= 101; i++) room.op('ed', { id: 'o' + i, diff: {} }, MB);
  assert.equal(room.ops.length, 100);
  assert.ok(got.ed.includes('close 1008'));
  room.snapshotFrom('ed', { seq: 100, xml: '<mxfile/>' });
  clearTimeout(room.saveTimer);
  assert.equal(room.ops.length, 16);
  assert.equal(room.opBytes, 16 * MB);
  assert.equal(room.sizes.size, 16);
  // small edits: the tail is counted in edits, everything after the snapshot stays
  const small = roomWith(['ed', false]).room;
  for (let i = 1; i <= 700; i++) small.op('ed', { id: 'o' + i, diff: {} });
  assert.equal(small.ops.length, 700);
  small.snapshotFrom('ed', { seq: 650, xml: '<mxfile/>' });
  clearTimeout(small.saveTimer);
  assert.equal(small.ops[0].seq, 201);
});

test('history: a room has at most 500 named versions; automatic ones go on', async () => {
  const names = Array.from({ length: 500 }, (_, i) => History.fileName(i + 1, i, 'v'));
  const blobs = { list: async () => names, put: async (id, n) => names.push(n), del: async () => {} };
  const h = new History('/nowhere', {}, blobs);
  await assert.rejects(h.save('r', 1, 'x', 'one more'), /too many named versions/);
  await h.save('r', 1, 'x');
  assert.equal(names.length, 501);
});

// ---------- Claude Security scan, 2026-12-10 (F1-F8) ----------
import { validateMessage } from './validate.mjs';
import { totals } from './rooms.mjs';
import { AttachmentError, readAttachments as readDirect } from './ai/attachments.mjs';

test('F1: a deeply nested op is refused before it reaches the room', () => {
  let deep = [];
  for (let i = 0; i < 100_000; i++) deep = [deep];
  const text = JSON.stringify({ t: 'op', id: 'a', diff: { a: [] } }).replace('[]', '['.repeat(100_000) + ']'.repeat(100_000));
  const msg = JSON.parse(text); // JSON.parse accepts it, JSON.stringify would throw
  assert.equal(validateMessage(msg), false);
  assert.equal(validateMessage({ t: 'op', id: 'a', diff: { u: { c1: { style: 'x', geometry: { x: 1 } } } } }), true);
  assert.equal(validateMessage({ t: 'op', id: 'a', diff: {}, sb: JSON.parse('{"a":' + '['.repeat(50) + ']'.repeat(50) + '}') }), false);
});

test('F2: a client that does not read is cut off instead of queuing without limit', () => {
  const { room } = roomWith(['ed', false]);
  let ended = false, sent = 0;
  room.join('slow', { readyState: 1, bufferedAmount: 40 * 1024 * 1024, send: () => sent++, terminate: () => { ended = true; }, close() {} }, 'slow', null, true);
  room.relay('ed', { t: 'sel', page: 'p', ids: [] });
  assert.equal(ended, true);
  assert.equal(sent, 0);
});

test('F7: ops are kept as text and joined as text; a large welcome is refused while all queues are full', () => {
  const { room } = roomWith(['ed', false]);
  room.op('ed', { id: 'o1', diff: { big: 'x'.repeat(2 * 1024 * 1024) } });
  assert.equal(typeof room.ops[0].raw, 'string');
  assert.equal(room.ops[0].diff, undefined);
  let got = null;
  room.join('b', { readyState: 1, send: m => { got = JSON.parse(m); }, close() {} }, 'b', null, false);
  assert.equal(got.ops[0].diff.big.length, 2 * 1024 * 1024);
  const queued = totals.queued;
  try {
    totals.queued = () => 600 * 1024 * 1024;
    let closed = null;
    assert.equal(room.join('c', { readyState: 1, send() {}, close: code => { closed = code; } }, 'c', null, false), false);
    assert.equal(closed, 1013);
    assert.equal(room.clients.has('c'), false);
  } finally { totals.queued = queued; }
  room.dispose();
});

test('F8: unsaved edits of all rooms together are limited', () => {
  const { room, got } = roomWith(['ed', false]);
  const before = totals.waiting;
  room.op('ed', { id: 'o1', diff: { a: 1 } });
  assert.ok(totals.waiting > before);
  const saved = totals.waiting;
  try {
    totals.waiting = 512 * 1024 * 1024;
    room.op('ed', { id: 'o2', diff: { a: 2 } });
    assert.ok(got.ed.includes('close 1008'));
  } finally { totals.waiting = saved; }
  room.dispose();
  assert.equal(totals.waiting, before);
});

test('F3: a zip entry that copies more than it declares, or many entries on the same data, are refused', () => {
  const zip = Buffer.from(zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': [strToU8('<w:t>a</w:t>'.repeat(1000)), { level: 0 }] }));
  // set the central directory's uncompressed size of the stored entry to 0
  for (let i = zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2])); i >= 0; i = zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2]), i + 4)) {
    if (zip.toString('latin1', i + 46, i + 46 + zip.readUInt16LE(i + 28)) === 'word/document.xml') zip.writeUInt32LE(0, i + 24);
  }
  assert.throws(() => readDirect([{ name: 'x.docx', data: zip.toString('base64') }], { office: true }), e => e instanceof AttachmentError && e.code === 'broken_file');
  const many = {};
  for (let i = 0; i < 3001; i++) many['word/media/a' + i + '.png'] = [new Uint8Array(1), { level: 0 }];
  many['word/document.xml'] = strToU8('<w:t>a</w:t>');
  assert.throws(() => readDirect([{ name: 'm.docx', data: Buffer.from(zipSync(many)).toString('base64') }], { office: true }), e => e.code === 'broken_file');
});

test('F4: the layout check stays fast on a very deep nesting', () => {
  const lines = ['<v id="c0" style="container=1;" label="" x="0" y="0" w="0" h="0"/>'];
  for (let i = 1; i < 10_000; i++) lines.push(`<v id="c${i}" parent="c${i - 1}" style="container=1;" label="" x="0" y="0" w="0" h="0"/>`);
  const ops = Array.from({ length: 60 }, (_, i) => ({ op: 'add', id: 'n' + i, parent: 'c9999', x: i * 100, y: 0, w: 10, h: 10, style: 'rounded=1;', label: 'n' }));
  const t = Date.now();
  layoutIssues(lines.join('\n'), ops);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

test('F5/F6: a file that needs too much memory ends its own process, not the server', async () => {
  const bomb = pdfWith(Buffer.alloc(400 * 1024 * 1024, 32)); // inflates to 400 MB
  const t = Date.now();
  await assert.rejects(sandbox.runJob('pdfText', [bomb], { ms: 60_000, memoryMb: 250 }), e => e.code === 'too_complex');
  assert.ok(Date.now() - t < 30_000, `took ${Date.now() - t} ms`); // memory, not the 60 s time limit
  assert.equal((await sandbox.pdfText(pdfWith('BT ET'))).total, 1); // the next job runs
});

// ---------- R14: the op log after a stop between save and compaction, gaps, a failed write ----------
import { OpLog } from './persist.mjs';
import { promises as fsp } from 'node:fs';

async function logRoom(t, id = 'r14') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'r14-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = new FileStorage(path.join(dir, 'rooms')), oplog = new OpLog(dir);
  const open = async () => {
    const room = new Room(id, { storage, oplog });
    await room.ready;
    room.join('ed', { readyState: 1, send() {}, close() {} }, 'ed', null, false);
    return room;
  };
  return { storage, oplog, open, settle: () => oplog.chains.get(id) };
}

test('R14: ops already in the saved diagram are not applied again after a stop before compaction', async t => {
  const { oplog, open, settle } = await logRoom(t);
  const room = await open();
  for (let i = 1; i <= 3; i++) room.op('ed', { id: 'o' + i, diff: { n: i } });
  await settle();
  room.snapshot = { xml: XML(10), seq: 3 };
  oplog.compact = async () => { throw new Error('stopped'); }; // the server stops here
  await room.flush();
  clearTimeout(room.saveTimer);
  delete oplog.compact;
  const again = await open();
  assert.equal(again.snapshot.xml, XML(10));
  assert.equal(again.ops.length, 0, 'ops 1-3 are in the snapshot');
  assert.equal(again.seq, 3);
});

test('R14: a save that did not happen keeps the ops (the hash does not match)', async t => {
  const { storage, open, settle } = await logRoom(t);
  const room = await open();
  for (let i = 1; i <= 3; i++) room.op('ed', { id: 'o' + i, diff: { n: i } });
  await settle();
  room.snapshot = { xml: XML(10), seq: 3 };
  storage.save = async () => { throw new Error('S3 503'); };
  await room.flush();
  clearTimeout(room.saveTimer);
  delete storage.save;
  const again = await open();
  assert.deepEqual(again.ops.map(o => o.seq), [1, 2, 3]);
});

test('R14: ops after a gap in the log are not applied', async t => {
  const { oplog, open } = await logRoom(t);
  await fsp.mkdir(oplog.dir, { recursive: true });
  const line = s => JSON.stringify({ t: 'op', seq: s, id: 'o' + s, diff: { n: s }, from: 'x' });
  await fsp.writeFile(oplog.file('r14'), [JSON.stringify({ snapshotSeq: 0 }), line(1), line(2), line(4), line(5)].join('\n') + '\n');
  const room = await open();
  assert.deepEqual(room.ops.map(o => o.seq), [1, 2]);
  assert.equal(room.seq, 2);
});

test('R14: after a failed write the log is written anew from memory', async t => {
  const { oplog, open, settle } = await logRoom(t);
  const room = await open();
  const append = oplog.append.bind(oplog);
  let fail = true;
  oplog.append = (id, op) => (op.seq === 2 && fail ? (fail = false, Promise.reject(new Error('disk full'))) : append(id, op));
  for (let i = 1; i <= 4; i++) {
    room.op('ed', { id: 'o' + i, diff: { n: i } });
    await settle();
  }
  assert.equal(room.oplogBroken, true);
  await room.flush();
  assert.equal(room.oplogBroken, false);
  room.op('ed', { id: 'o5', diff: { n: 5 } });
  await settle();
  const again = await open();
  assert.deepEqual(again.ops.map(o => o.seq), [1, 2, 3, 4, 5]);
});
