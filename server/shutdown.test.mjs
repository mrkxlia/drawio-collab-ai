// SIGTERM: rooms are saved and the process ends; a save that hangs does not
// keep it alive past SHUTDOWN_TIMEOUT_SEC (REVIEW.md minor items, 2026-12-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function start(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stop-'));
  const port = 19000 + Math.floor(Math.random() * 1000);
  const p = spawn(process.execPath, ['server/server.mjs'], { cwd: ROOT, stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: dir, COLLAB_TEST_HOOKS: '1', SHUTDOWN_TIMEOUT_SEC: '1' } });
  t.after(() => { p.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  const ended = new Promise(r => p.on('exit', code => r(code)));
  return { p, base, ended };
}
const within = (promise, ms) => Promise.race([promise, new Promise(r => setTimeout(() => r('still running'), ms))]);

test('shutdown: ends with 0 after saving', async t => {
  const s = await start(t);
  s.p.kill('SIGTERM');
  assert.equal(await within(s.ended, 5000), 0);
});

test('shutdown: a save that hangs is given up after SHUTDOWN_TIMEOUT_SEC (exit 1)', async t => {
  const s = await start(t);
  assert.ok((await fetch(s.base + '/__test/stall-saves')).ok);
  const t0 = Date.now();
  s.p.kill('SIGTERM');
  assert.equal(await within(s.ended, 5000), 1);
  assert.ok(Date.now() - t0 >= 900, 'waited for the saves first');
});
