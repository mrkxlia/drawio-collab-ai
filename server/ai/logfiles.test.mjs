// The AI chat files stay small; old audit files go after AI_AUDIT_KEEP_DAYS
// (REVIEW.md minor items, 2026-12-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatFiles, pruneAudit } from './logfiles.mjs';

const tmp = t => { const d = mkdtempSync(path.join(os.tmpdir(), 'logf-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })); return d; };

test('chat file: written anew with the kept entries when it gets too large; no entry lost while writing', async t => {
  const dir = tmp(t);
  const chat = new ChatFiles(dir, { maxBytes: 2000 });
  const kept = [];
  const writes = [];
  for (let i = 0; i < 200; i++) {
    const e = { n: i, text: 'x'.repeat(40) };
    kept.push(e);
    if (kept.length > 10) kept.shift();
    writes.push(chat.append('r1', e, () => kept.slice())); // not awaited: they overlap
  }
  await Promise.all(writes);
  const f = path.join(dir, 'r1.jsonl');
  assert.ok(statSync(f).size <= 2000 + 100, 'stays near the limit');
  const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  // the newest entries are there, in order, each once
  const ns = lines.map(e => e.n);
  assert.equal(ns[ns.length - 1], 199);
  assert.deepEqual(ns, [...ns].sort((a, b) => a - b));
  assert.equal(new Set(ns).size, ns.length);
  assert.ok(ns.length >= 10);
});

test('audit: files older than the days kept are deleted; 0 keeps everything; other files stay', async t => {
  const dir = tmp(t);
  for (const n of ['ai-20261101.jsonl', 'ai-20261113.jsonl', 'ai-20261114.jsonl', 'ai-20261214.jsonl', 'notes.txt']) writeFileSync(path.join(dir, n), '{}\n');
  const now = Date.UTC(2026, 11, 14, 12);
  assert.deepEqual(await pruneAudit(dir, 0, now), []);
  assert.deepEqual((await pruneAudit(dir, 30, now)).sort(), ['ai-20261101.jsonl', 'ai-20261113.jsonl']);
  assert.deepEqual(readdirSync(dir).sort(), ['ai-20261114.jsonl', 'ai-20261214.jsonl', 'notes.txt']);
  assert.deepEqual(await pruneAudit(path.join(dir, 'none'), 30, now), []);
});
