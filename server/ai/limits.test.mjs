// Daily AI limits (ADR 0027)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Limits, addressKey, clientAddress } from './limits.mjs';
import { createAi } from './index.mjs';
import { setMockScript, mockLog } from './mock.mjs';

const tmp = t => { const d = mkdtempSync(path.join(os.tmpdir(), 'lim-')); t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })); return d; };
const M = 1e6; // 1 M output tokens at 1 USD/MTok = 1 USD
const price = [0, 1, 0, 0];
const make = (dataDir, env = {}, extra = {}) => new Limits(env, { dataDir, price, ...extra }).load();

test('limits: defaults, off, and wrong settings', async t => {
  const d = tmp(t);
  const l = await make(d);
  assert.deepEqual([l.all, l.user], [10, 3]);
  const off = await make(d, { AI_LIMIT_USD_DAY: '0', AI_LIMIT_USD_DAY_USER: '0' });
  off.add('ip:1', 1000);
  assert.equal(off.reached('ip:1'), null);
  for (const v of ['ten', '-1']) assert.throws(() => new Limits({ AI_LIMIT_USD_DAY: v }, { dataDir: d }), /AI_LIMIT_USD_DAY/);
  // a wrong setting turns the AI off instead of running without a limit
  const ai = await createAi({ AI_PROVIDER: 'mock', AI_LIMIT_USD_DAY: '$10' }, { dataDir: d, testHooks: true, log() {}, broadcast() {} });
  assert.equal(ai.enabled, false);
});

test('limits: per person, then for everybody; a new day starts at zero', async t => {
  let now = Date.parse('2026-12-07T23:00:00Z');
  const l = await make(tmp(t), {}, { now: () => now });
  l.hold('ip:a', 0).done({ output: 3 * M });
  assert.deepEqual(l.hold('ip:a', 0).refused, { error: 'limit_user', limit: 3, resetAt: Date.parse('2026-12-08T00:00:00Z') });
  for (const k of ['ip:b', 'ip:c', 'ip:d']) l.hold(k, 0).done({ output: 2.5 * M });
  assert.equal(l.hold('ip:new', 0).refused.error, 'limit_all');
  now += 3600_000;
  assert.equal(l.hold('ip:a', 0).refused, undefined);
});

test('limits: calls running at the same time count at once; cut-off calls are charged', async t => {
  const l = await make(tmp(t), { AI_LIMIT_USD_DAY: '1', AI_LIMIT_USD_DAY_USER: '0' }, { price: [0, 100, 0, 0], maxOutput: 2000 }); // 0.2 USD held per call
  const held = [];
  for (let i = 0; i < 20; i++) { const h = l.hold('ip:' + i, 0); if (!h.refused) held.push(h); }
  assert.equal(held.length, 5);
  held[0].done(false);            // the provider refused it: free
  held[0].done(null);             // (only once)
  assert.equal(l.spent.all, 0);
  held[1].done(null);             // the browser went away
  assert.ok(Math.abs(l.spent.all - 0.2) < 1e-9);
  held.slice(2).forEach(h => h.done({ output: 100 }));
  assert.ok(Math.abs(l.held.all) < 1e-9);
  assert.equal(l.held.users.size, 0);
});

test('limits: the longest answer is held; a cut-off call costs by the time it ran', async t => {
  let now = Date.parse('2026-12-07T10:00:00Z');
  const l = await make(tmp(t), {}, { price: [0, 10, 0, 0], now: () => now }); // 32000 tokens = 0.32 USD
  const held = [];
  for (let i = 0; i < 100; i++) { const h = l.hold('ip:a', 0); if (!h.refused) held.push(h); }
  assert.equal(held.length, 10); // at most one call over the 3 USD of one person
  held[0].done(null);
  assert.ok(Math.abs(l.spent.all - 0.02) < 1e-9); // stopped at once: 2000 tokens
  now += 100_000;
  held[1].done(null);
  assert.ok(Math.abs(l.spent.all - 0.12) < 1e-9); // 100 s: 10000 tokens
  now += 900_000;
  held[2].done(null);
  assert.ok(Math.abs(l.spent.all - 0.44) < 1e-9); // never more than the longest answer
});

test('limits: today\'s amounts survive a restart, yesterday\'s and broken files do not matter', async t => {
  const d = tmp(t);
  const l = await make(d);
  l.add('ip:a', 2.9); l.add('ip:a', 0.2);
  await l.writing;
  const again = await make(d);
  assert.equal(again.reached('ip:a').error, 'limit_user');
  const next = await make(d, {}, { now: () => Date.now() + 86_400_000 });
  assert.equal(next.reached('ip:a'), null);
  writeFileSync(path.join(d, 'ai', 'spent-today.json'), '{broken');
  assert.equal((await make(d)).spent.all, 0);
});

test('limits: who is one person', () => {
  assert.equal(Limits.key({ sub: 'u1', ip: '1.2.3.4', name: 'x' }), 'id:u1');
  assert.equal(Limits.key({ ip: '::ffff:1.2.3.4', name: 'x' }), 'ip:1.2.3.4');
  assert.equal(addressKey('2001:db8:0:1:aaaa::1'), addressKey('2001:0db8::1:ffff:1:2:3'));
  assert.notEqual(addressKey('2001:db8:0:1::1'), addressKey('2001:db8:0:2::1'));
  assert.equal(addressKey('garbage'), 'unknown');
  const req = (xff, ip = '10.0.0.9') => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: ip } });
  // not behind a proxy: the header is the client's own invention
  assert.equal(clientAddress(req('9.9.9.9')), '10.0.0.9');
  // behind one: only what that proxy added counts
  assert.equal(clientAddress(req('9.9.9.9, 1.2.3.4'), 1), '1.2.3.4');
  assert.equal(clientAddress(req('9.9.9.9, 1.2.3.4, 5.6.7.8'), 2), '1.2.3.4');
  assert.equal(clientAddress(req(null), 1), '10.0.0.9');
  assert.equal(clientAddress(req('nonsense'), 1), '10.0.0.9');
});

// ---------- in the AI itself, with the scripted model ----------
class Res extends EventEmitter {
  constructor() { super(); this.out = ''; this.status = null; this.ended = new Promise(r => { this.end = x => { if (x) this.out += x; r(); }; }); }
  writeHead(s) { this.status = s; }
  write(x) { this.out += x; }
}
const ask = (ai, room, user, prompt) => {
  const res = new Res();
  const body = { prompt, context: { text: '', ids: {}, pageName: 'P' } };
  return { res, done: ai.run({}, res, { room, user, body }) };
};

test('AI: a request over the limit is refused before the model is called', async t => {
  const d = tmp(t);
  const ai = await createAi({ AI_PROVIDER: 'mock', AI_PRICE: '3000,15000', AI_LIMIT_USD_DAY_USER: '0.5', AI_LIMIT_USD_DAY: '0' },
    { dataDir: d, testHooks: true, log() {}, broadcast() {} });
  const a = { name: 'a', ip: '1.1.1.1' };
  const one = ask(ai, 'r1', a, 'hello');
  await one.done;
  assert.equal(one.res.status, 200);
  const calls = mockLog.length;
  // another room and another name do not help
  for (let i = 0; i < 3; i++) {
    const two = ask(ai, 'r' + i, { name: 'b' + i, ip: '1.1.1.1' }, 'hello');
    await two.done;
    assert.equal(two.res.status, 429);
    assert.equal(JSON.parse(two.res.out).error, 'limit_user');
  }
  assert.equal(mockLog.length, calls);
  const other = ask(ai, 'r9', { name: 'c', ip: '2.2.2.2' }, 'hello');
  await other.done;
  assert.equal(other.res.status, 200);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const log = readFileSync(path.join(d, 'audit', `ai-${day}.jsonl`), 'utf8');
  assert.equal(log.split('"kind":"limit"').length - 1, 1); // one line, not one per attempt
});

test('AI: asking and closing the tab at once is charged; a limit reached in the middle keeps the proposal', async t => {
  const d = tmp(t);
  const env = { AI_PROVIDER: 'mock', AI_PRICE: '3000,15000', AI_LIMIT_USD_DAY: '0', AI_LIMIT_USD_DAY_USER: '1000' };
  const ai = await createAi(env, { dataDir: d, testHooks: true, log() {}, broadcast() {} });
  setMockScript('slow', [{ delay: 5000, text: 'x' }]);
  const r = ask(ai, 'r1', { name: 'a', ip: '1.1.1.1' }, '[[mock:slow]]');
  await new Promise(s => setTimeout(s, 100));
  r.res.emit('close');
  await r.done;
  assert.ok(ai.limits.spent.all > 10, 'charged ' + ai.limits.spent.all);
  assert.ok(Math.abs(ai.limits.held.all) < 1e-6);
  // ... and what is charged is what the chat shows and the audit log keeps, marked as an estimate (R15)
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rec = readFileSync(path.join(d, 'audit', `ai-${day}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(x => x.kind === 'run');
  assert.equal(rec.outcome, 'aborted');
  assert.equal(rec.usage_estimated, true);
  assert.ok(rec.usage.output >= 2000 && rec.usage.input > 0, JSON.stringify(rec.usage));
  assert.ok(Math.abs(rec.usd - ai.limits.spent.all) < 1e-9);

  ai.limits.user = 0.5;
  const op = { op: 'add_vertex', id: 'n1', label: 'A', style: 'rounded=1;', x: 0, y: 0, width: 80, height: 40 };
  setMockScript('two', [{ text: 'first', tools: [{ name: 'search_shapes', input: { query: 'ec2' } }] }, { text: 'never', tools: [{ name: 'edit_cells', input: { operations: [op] } }] }]);
  const m = ask(ai, 'r2', { name: 'z', ip: '3.3.3.3' }, '[[mock:two]]');
  await m.done;
  assert.equal(m.res.status, 200);
  assert.match(m.res.out, /first/);
  assert.match(m.res.out, /利用上限に達したため、途中で止めました/);
  assert.doesNotMatch(m.res.out, /never/);
});

test('limits: the guess of a cut-off call uses the input read so far; a call that ended is not guessed again', async t => {
  let now = 0;
  const l = await make(tmp(t), {}, { now: () => now });
  const h = l.hold('ip:a', 500);
  now = 50_000;
  assert.deepEqual(h.guess(null), { input: 500, output: 5000, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(h.guess({ input: 1200, output: 1, cacheRead: 300, cacheWrite: 0 }), { input: 1200, output: 5000, cacheRead: 300, cacheWrite: 0 });
  assert.equal(h.done({ input: 1, output: 1 }), true);
  assert.equal(h.done(h.guess(null)), false); // charged once
});
