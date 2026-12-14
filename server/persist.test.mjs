// The op log (crash recovery) and the version history (REVIEW.md: unit tests
// for persist.mjs, 2026-12-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpLog, History } from './persist.mjs';
import { storedOp, digest } from './rooms.mjs';

const tmp = t => { const d = mkdtempSync(path.join(os.tmpdir(), 'pers-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })); return d; };
const op = (seq, id = 'o' + seq) => storedOp({ t: 'op', seq, id, diff: { x: seq }, from: 's' });

test('op log: appended ops come back; compact keeps only the ops after the snapshot', async t => {
  const log = new OpLog(tmp(t));
  assert.equal(await log.load('r1'), null);
  await Promise.all([1, 2, 3, 4].map(s => log.append('r1', op(s)))); // in order although not awaited one by one
  let r = await log.load('r1');
  assert.equal(r.snapshotSeq, 0);
  assert.deepEqual(r.ops.map(o => o.seq), [1, 2, 3, 4]);
  assert.equal(r.saving, null);
  await log.compact('r1', 2, r.ops);
  r = await log.load('r1');
  assert.equal(r.snapshotSeq, 2);
  assert.deepEqual(r.ops.map(o => [o.seq, o.id]), [[3, 'o3'], [4, 'o4']]);
});

test('op log: a torn last line and ops out of order are left out; the saving mark counts only ahead of the snapshot', async t => {
  const dir = tmp(t);
  const log = new OpLog(dir);
  mkdirSync(path.join(dir, 'oplog'), { recursive: true });
  const lines = [JSON.stringify({ snapshotSeq: 5 }), op(4).raw, op(6).raw, op(6, 'again').raw, op(7).raw,
    JSON.stringify({ saving: 7, sha: digest('<x/>') }), '{"t":"op","seq":8,"id":"o8","di'];
  writeFileSync(path.join(dir, 'oplog', 'r2.jsonl'), lines.join('\n') + '\n');
  const r = await log.load('r2');
  assert.deepEqual(r.ops.map(o => [o.seq, o.id]), [[6, 'o6'], [7, 'o7']]);
  assert.deepEqual(r.saving, { seq: 7, sha: digest('<x/>') });
  // a mark at or below the snapshot is old news
  await log.compact('r2', 7, r.ops);
  await log.markSaving('r2', 7, '<x/>');
  assert.equal((await log.load('r2')).saving, null);
});

test('op log: room ids that are not plain names are refused', async t => {
  const log = new OpLog(tmp(t));
  assert.throws(() => log.file('../etc'));
  assert.throws(() => log.file('a/b'));
});

test('history: named versions are kept; automatic ones are thinned (all of a day, hourly for a week, then daily)', async t => {
  const dir = tmp(t);
  const h = new History(dir, { HISTORY_INTERVAL_SEC: '0', HISTORY_MAX_AUTO: '1000' });
  const H = 3600e3, D = 24 * H, now = Date.UTC(2026, 11, 14, 12);
  const named = await h.save('r3', 1, '<named/>', 'リリース前 <b>', now - 30 * D);
  assert.equal(named.label, 'リリース前 b'); // cleaned
  // every 20 minutes for 10 days
  let seq = 2;
  for (let at = now - 10 * D; at <= now; at += H / 3) await h.blobs.put('r3', History.fileName(at, seq++, null), '<a/>');
  await h.thin('r3', now);
  const list = await h.list('r3');
  const auto = list.filter(v => !v.label);
  assert.ok(list.some(v => v.label === 'リリース前 b'), 'named version kept');
  const lastDay = auto.filter(v => now - v.time < D).length;
  const week = auto.filter(v => now - v.time >= D && now - v.time < 7 * D).length;
  const older = auto.filter(v => now - v.time >= 7 * D).length;
  assert.equal(lastDay, 72);           // every one of the last day
  assert.ok(week >= 143 && week <= 145, 'one an hour: ' + week);
  assert.ok(older >= 3 && older <= 4, 'one a day: ' + older);
  assert.equal(await h.get('r3', '../../x'), null);
  assert.equal(String(await h.get('r3', named.id)), '<named/>');
});

test('history: an automatic version only when the diagram changed and the interval passed (or forced)', async t => {
  const h = new History(tmp(t), { HISTORY_INTERVAL_SEC: '3600' });
  assert.ok(await h.maybeAuto('r4', 1, '<a/>'));            // the first one
  assert.equal(await h.maybeAuto('r4', 2, '<b/>'), null);   // too soon
  assert.equal(await h.maybeAuto('r4', 1, '<a/>', true), null); // unchanged
  assert.ok(await h.maybeAuto('r4', 2, '<b/>', true));      // forced (room empties, server stops)
  assert.equal((await h.list('r4')).length, 2);
});
