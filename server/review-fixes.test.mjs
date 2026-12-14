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
  // ops of just under 1 MB each (counted as the text kept)
  for (let i = 1; i <= 101; i++) room.op('ed', { id: 'o' + i, diff: { x: 'a'.repeat(MB - 200) } });
  assert.equal(room.ops.length, 100);
  // refused without cutting the connection; the room is read-only (R18)
  assert.ok(got.ed.includes('refused') && got.ed.includes('full'));
  assert.equal(got.ed.includes('close 1008'), false);
  room.resume('ed');
  room.snapshotFrom('ed', { seq: 100, xml: '<mxfile/>' });
  clearTimeout(room.saveTimer);
  assert.equal(room.ops.length, 16);
  assert.equal(room.opBytes, room.ops.reduce((n, o) => n + o.raw.length, 0));
  assert.equal(room.sizes.size, 16);
  room.dispose();
  // small edits: the tail is counted in edits, everything after the snapshot stays
  const small = roomWith(['ed', false]).room;
  for (let i = 1; i <= 700; i++) small.op('ed', { id: 'o' + i, diff: {} });
  assert.equal(small.ops.length, 700);
  small.snapshotFrom('ed', { seq: 650, xml: '<mxfile/>' });
  clearTimeout(small.saveTimer);
  assert.equal(small.ops[0].seq, 201);
  small.dispose();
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
  const sockets = totals.sockets;
  try {
    // 600 sockets with 1 MB queued each (not cut off: under 1 MB is normal)
    totals.sockets = () => Array.from({ length: 600 }, () => ({ readyState: 1, bufferedAmount: 1024 * 1024 }));
    let closed = null;
    assert.equal(room.join('c', { readyState: 1, send() {}, close: code => { closed = code; } }, 'c', null, false), false);
    assert.equal(closed, 1013);
    assert.equal(room.clients.has('c'), false);
  } finally { totals.sockets = sockets; }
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

// ---------- Claude Security scan, 2026-12-13 (F1-F14) ----------
import { memSize, shed, evictIdle } from './rooms.mjs';
import { parseContext, applyOps } from './ai/layout.mjs';
import { RoomInstructions } from './ai/custom.mjs';

const MB = 1024 * 1024;
const fakeWs = (got = []) => ({ readyState: 1, bufferedAmount: 0, send: m => got.push(JSON.parse(m).t), close: code => got.push('close ' + code), terminate() {} });

test('S1: one person cannot fill the unsaved edits of everybody', () => {
  const room = new Room('s1', { storage: { load: async () => null, save: async () => {} } });
  const a = [], b = [];
  room.join('a', fakeWs(a), 'a', null, false, 'ip:1.1.1.1');
  room.join('b', fakeWs(b), 'b', null, false, 'ip:2.2.2.2');
  const held = totals.byWho.get('ip:1.1.1.1') || 0;
  try {
    totals.byWho.set('ip:1.1.1.1', 128 * MB); // a's share is used up (in other rooms)
    room.op('a', { id: 'x1', diff: { v: 1 } });
    assert.ok(a.includes('close 1008'));
    room.op('b', { id: 'x2', diff: { v: 2 } }); // b is not refused because of a
    assert.ok(b.includes('ack'));
    assert.equal(b.includes('close 1008'), false);
  } finally { totals.byWho.set('ip:1.1.1.1', held); }
  room.dispose();
  assert.equal(totals.byWho.has('ip:2.2.2.2'), false); // released with the room
});

test('S2: viewers cannot take the slots kept for editors; connections per person', () => {
  const room = new Room('s2', { storage: { load: async () => null, save: async () => {} }, maxClients: 5, editorSlots: 2, maxPerUser: 3 });
  for (let i = 0; i < 3; i++) {
    assert.equal(room.admit(true, 'v' + i), null);
    room.join('v' + i, fakeWs(), 'v', null, true, 'v' + i);
  }
  assert.equal(room.admit(true, 'v9'), 'room full'); // 3 viewers = 5 - 2 kept for editors
  assert.equal(room.admit(false, 'e1'), null);        // an editor still gets in
  room.join('e1', fakeWs(), 'e', null, false, 'p');
  room.join('e2', fakeWs(), 'e', null, false, 'p');
  assert.equal(room.admit(false, 'x'), 'room full');
  const many = new Room('s2b', { storage: { load: async () => null, save: async () => {} }, maxPerUser: 2 });
  many.join('a', fakeWs(), 'a', null, false, 'p');
  many.join('b', fakeWs(), 'b', null, false, 'p');
  assert.equal(many.admit(false, 'p'), 'too many connections');
  assert.equal(many.admit(false, 'q'), null);
  // 0: no limit per person (people behind one NAT address)
  const nat = new Room('s2c', { storage: { load: async () => null, save: async () => {} } });
  for (let i = 0; i < 30; i++) nat.join('n' + i, fakeWs(), 'n', null, false, 'p');
  assert.equal(nat.admit(false, 'p'), null);
});

test('S4: sockets that do not read make way for a large welcome', () => {
  const room = new Room('s4', { storage: { load: async () => null, save: async () => {} } });
  room.join('ed', fakeWs(), 'ed', null, false, 'p');
  room.op('ed', { id: 'o1', diff: { big: 'x'.repeat(2 * MB) } });
  const stuck = Array.from({ length: 20 }, () => ({ readyState: 1, bufferedAmount: 30 * MB, terminate() { this.readyState = 3; } }));
  const sockets = totals.sockets;
  try {
    totals.sockets = () => stuck;
    const got = [];
    assert.equal(room.join('new', fakeWs(got), 'new', null, false, 'q'), true);
    assert.deepEqual(got, ['welcome']);
    assert.ok(stuck.filter(w => w.readyState === 3).length >= 3); // the stuck ones were cut off
    assert.equal(shed(0), true);
  } finally { totals.sockets = sockets; }
  room.dispose();
});

test('S13: unsaved edits are counted as the text kept, not as the bytes received', () => {
  const room = new Room('s13', { storage: { load: async () => null, save: async () => {} } });
  room.join('ed', fakeWs(), 'ed', null, false, 'p');
  const msg = JSON.parse('{"t":"op","id":"n1","diff":{"a":[' + Array(1000).fill('1e20').join(',') + '],"b":"€"}}');
  room.op('ed', msg);
  const raw = room.ops[0].raw;
  assert.ok(raw.includes('100000000000000000000'));
  assert.equal(room.opBytes, raw.length * 2); // written out, and two bytes per character
  assert.equal(memSize('abc'), 3);
  assert.equal(memSize('ab€'), 6);
  room.dispose();
});

test('S14: snapshots of all rooms are limited; rooms nobody is in make way', () => {
  const store = { load: async () => null, save: async () => {} };
  const rooms = new Map();
  const before = totals.snapshots;
  const idle = new Room('s14a', { storage: store });
  idle.setSnapshot({ xml: 'x'.repeat(MB), seq: 3 });
  idle.savedSnapshot = idle.snapshot; // saved, nobody in it
  const busy = new Room('s14b', { storage: store });
  busy.join('ed', fakeWs(), 'ed', null, false, 'p');
  rooms.set('s14a', idle);
  rooms.set('s14b', busy);
  assert.equal(totals.snapshots, before + MB + busy.snapBytes); // busy: the empty diagram and its copy for joins
  assert.equal(busy.idle(), false);
  idle.joining = 1; // a connection is loading it: kept
  assert.deepEqual(evictIdle(rooms, { bytes: 1 }), { freed: 0, dropped: 0 });
  idle.joining = 0;
  assert.deepEqual(evictIdle(rooms, { bytes: 1 }), { freed: MB, dropped: 1 });
  assert.deepEqual([...rooms.keys()], ['s14b']);
  assert.equal(totals.snapshots, before + busy.snapBytes);
  // memory full and nothing to drop: the snapshot is refused
  const evict = totals.evict;
  try {
    totals.evict = () => {};
    busy.op('ed', { id: 'o', diff: { a: 1 } });
    const was = totals.snapshots;
    totals.snapshots = 1024 * MB;
    const xml = '<mxfile>' + 'x'.repeat(10_000) + '</mxfile>'; // larger than the one it replaces
    busy.snapshotFrom('ed', { seq: 1, xml });
    assert.equal(busy.snapshot.seq, 0);
    totals.snapshots = was;
    busy.snapshotFrom('ed', { seq: 1, xml });
    assert.equal(busy.snapshot.seq, 1);
  } finally { totals.evict = evict; }
  clearTimeout(busy.saveTimer);
  busy.saveTimer = null;
  busy.dispose();
  assert.equal(totals.snapshots, before);
});

test('S6: an op whose changed cells or base styles are not objects / strings is refused', () => {
  const op = (diff, sb) => validateMessage({ t: 'op', id: 'a', diff, ...(sb ? { sb } : {}) });
  assert.equal(op({ u: { p: { cells: { u: { c: 1 } } } } }, { p: { c: null } }), false);
  assert.equal(op({ u: { p: { cells: { u: { c: 'x' } } } } }), false);
  assert.equal(op({ u: { p: 'x' } }), false);
  assert.equal(op({ u: { p: { cells: { u: { c: { style: 's' } } } } } }, { p: { c: 1 } }), false);
  assert.equal(op({ u: { p: { cells: { u: { c: { style: 's' } } } } } }, { p: { c: 'base' } }), true);
  assert.equal(op({ u: { p: { cells: { i: [{ id: 'n' }], r: ['c'], u: { c: { geometry: {} } } }, name: 'P' } }, f: {} }), true);
});

test('S7: pictures of all Office files of a request together are limited', () => {
  // a docx with 8 pictures of 3.7 MB of zeros (a few KB packed)
  const png = Buffer.alloc(Math.floor(3.7 * MB));
  png.set([0x89, 0x50, 0x4e, 0x47], 0);
  const parts = { '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8('<w:t>a</w:t>') };
  for (let i = 1; i <= 8; i++) parts[`word/media/image${i}.png`] = new Uint8Array(png);
  const data = Buffer.from(zipSync(parts)).toString('base64');
  assert.ok(data.length < 1024 * 1024);
  const { blocks } = readDirect(Array.from({ length: 5 }, (_, i) => ({ name: i + '.docx', data })), { image: true });
  const bytes = blocks.filter(b => b.type === 'image').reduce((n, b) => n + Buffer.from(b.source.data, 'base64').length, 0);
  assert.ok(bytes <= 20 * MB, bytes);
  assert.ok(bytes > 15 * MB); // the budget is used, not refused outright
});

test('S11: deleting a cell with a long chain of content stays fast', () => {
  const n = 20_000;
  const lines = [];
  for (let i = n; i >= 1; i--) lines.push(`<v id="k${i}" parent="k${i - 1}" x="0" y="0" w="1" h="1"/>`); // deepest first
  lines.push('<v id="k0" parent="1" x="0" y="0" w="1" h="1"/>');
  const cells = parseContext(lines.join('\n'));
  const t = Date.now();
  const { cells: out } = applyOps(cells, [{ op: 'delete', id: 'k0' }]);
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  assert.equal(out.size, 0);
  // and the closure is the same as before: content, edges to it, edges inside it
  const c = parseContext('<v id="a" parent="1"/>\n<v id="b" parent="a"/>\n<v id="z" parent="1"/>\n<e id="e1" parent="1" source="b" target="z"/>\n<e id="e2" parent="1" source="z" target="z"/>');
  assert.deepEqual([...applyOps(c, [{ op: 'delete', id: 'a' }]).cells.keys()], ['z', 'e2']);
  // the diagram text gives at most 20,000 cells
  assert.equal(parseContext(Array.from({ length: 25_000 }, (_, i) => `<v id="m${i}"/>`).join('\n')).size, 20_000);
});

test('S3: instructions of many rooms do not stay in memory', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ri = new RoomInstructions(dir);
  for (let i = 0; i < 300; i++) await ri.set('room' + i, 'text ' + i, 'me');
  assert.ok(ri.cache.size <= 200);
  assert.equal((await ri.get('room0')).text, 'text 0'); // still on disk
});

// ---------- R18: diagrams larger than one message (2026-12-14) ----------

function r18Room(opts = {}) {
  const room = new Room('r18', { storage: { load: async () => null, save: async () => {} }, maxMessage: 1000, ...opts });
  const got = { a: [], b: [] };
  const ws = list => ({ readyState: 1, bufferedAmount: 0, send: m => list.push(JSON.parse(m)), close: c => list.push({ t: 'close ' + c }) });
  room.join('a', ws(got.a), 'a', null, false, 'pa');
  room.join('b', ws(got.b), 'b', null, false, 'pb');
  return { room, got };
}

test('R18: a snapshot larger than one message is put together from parts', () => {
  const { room } = r18Room();
  room.op('a', { id: 'o1', diff: {} });
  const xml = '<mxfile>' + 'y'.repeat(2500) + '</mxfile>';
  const before = totals.snapshots;
  room.snapshotPart('a', { seq: 1, i: 0, data: xml.slice(0, 1000) });
  room.snapshotPart('b', { seq: 1, i: 0, data: 'other' });          // another sender waits its turn
  room.snapshotPart('a', { seq: 1, i: 1, data: xml.slice(1000, 2000) });
  assert.equal(totals.snapshots - before, 2000);                     // parts are counted while they come
  room.snapshotPart('a', { seq: 1, i: 2, data: xml.slice(2000), last: true });
  clearTimeout(room.saveTimer);
  assert.equal(room.snapshot.xml, xml);
  assert.equal(room.snapshot.seq, 1);
  assert.equal(room.parts, null);
  room.dispose();
});

test('R18: parts out of order, too large, or from a leaver are dropped', () => {
  const { room } = r18Room({ maxDiagram: 1500 });
  room.op('a', { id: 'o1', diff: {} });
  const before = totals.snapshots;
  room.snapshotPart('a', { seq: 1, i: 0, data: 'a'.repeat(800) });
  room.snapshotPart('a', { seq: 1, i: 2, data: 'b', last: true });  // a gap
  assert.equal(room.parts, null);
  assert.equal(room.snapshot.seq, 0);
  room.snapshotPart('a', { seq: 1, i: 0, data: 'a'.repeat(800) });
  room.snapshotPart('a', { seq: 1, i: 1, data: 'a'.repeat(800), last: true }); // over 1500
  assert.equal(room.parts, null);
  assert.equal(room.snapshot.seq, 0);
  room.snapshotPart('b', { seq: 1, i: 0, data: 'a'.repeat(800) });
  room.leave('b');
  assert.equal(room.parts, null);
  assert.equal(totals.snapshots, before);
  assert.equal(validateMessage({ t: 'snapshot-part', seq: 1, i: -1, data: 'x' }), false);
  assert.equal(validateMessage({ t: 'snapshot-part', seq: 1, i: 0, data: 'x', last: true }), true);
  room.dispose();
});

test('R18: a full room refuses edits without cutting anyone off, and takes them again once saved', () => {
  const { room, got } = r18Room();
  const MB = 1024 * 1024;
  for (let i = 1; i <= 100; i++) room.op('a', { id: 'o' + i, diff: { x: 'a'.repeat(MB - 200) } });
  room.op('a', { id: 'o101', diff: { x: 'a'.repeat(MB - 200) } });
  const t = list => list.map(m => m.t);
  assert.ok(t(got.a).includes('refused'));
  assert.ok(t(got.b).includes('full'));                               // everybody is told
  assert.equal(t(got.a).some(x => x.startsWith('close')), false);
  room.op('b', { id: 'small', diff: {} });                            // nobody's edits go in
  assert.equal(got.b.filter(m => m.t === 'refused').length, 1);
  room.op('a', { id: 'o102', diff: {} });                             // still in flight before 'resume'
  assert.equal(room.seq, 100);
  // a newcomer learns it in the welcome
  const c = [];
  room.join('c', { readyState: 1, bufferedAmount: 0, send: m => c.push(JSON.parse(m)), close() {} }, 'c', null, false, 'pc');
  assert.equal(c[0].full, true);
  // saved: edits are taken again
  room.snapshotFrom('a', { seq: 100, xml: '<mxfile/>' });
  clearTimeout(room.saveTimer);
  assert.deepEqual(got.b.filter(m => m.t === 'full').map(m => m.on), [true, false]);
  room.op('a', { id: 'o103', diff: {} });
  assert.equal(room.seq, 100);                                        // a has not said 'resume'
  room.resume('a');
  room.op('a', { id: 'o104', diff: {} });
  assert.equal(room.seq, 101);
  room.dispose();
});
