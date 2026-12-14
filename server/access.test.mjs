// Capability links (ACCESS_MODE=link): roles, expiry and revoking
// (docs/adr/0007, addendum 2026-12-14; REVIEW.md B10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Access, createAccess } from './access.mjs';
import { LocalBlobs } from './storage.mjs';
import { History } from './persist.mjs';

const q = s => new URLSearchParams(s);
const keyOf = link => new URL(link, 'http://x').searchParams.get('k');

test('access: the key decides the role; other rooms, roles and made-up keys get nothing', async () => {
  const a = new Access('link', 'secret');
  const links = a.links('room1', 'edit');
  assert.deepEqual(await a.grant('room1', q('k=' + keyOf(links.edit))), { role: 'edit', exp: 0 });
  assert.equal(await a.role('room1', q('k=' + keyOf(links.view))), 'view');
  assert.equal(await a.role('room2', q('k=' + keyOf(links.edit))), null);
  for (const k of ['', 'x', 'a.b', '1.2.3.4', 'zz.0.' + keyOf(links.edit), '0.x.' + keyOf(links.edit), '99999999999.0.abc']) {
    assert.equal(await a.role('room1', q('k=' + encodeURIComponent(k))), null, k);
  }
  // a viewer may hand out only the view link
  assert.deepEqual(Object.keys(a.links('room1', 'view')), ['view']);
  // open mode: the name is enough, view=1 only asks for the view
  const open = new Access('open', null);
  assert.equal(await open.role('r', q('')), 'edit');
  assert.equal(await open.role('r', q('view=1')), 'view');
});

test('access: a link with an expiry works until then; links made from it expire no later', async () => {
  let now = Date.UTC(2026, 11, 14);
  const a = new Access('link', 'secret', { now: () => now, days: 7 });
  const exp = a.expiry();
  assert.equal(exp, now / 1000 + 7 * 86400);
  const links = a.links('r', 'edit', exp);
  assert.match(keyOf(links.edit), /^[0-9a-z]+\.0\.[A-Za-z0-9_-]{32}$/);
  assert.equal(links.expires, new Date(exp * 1000).toISOString());
  const g = await a.grant('r', q('k=' + keyOf(links.edit)));
  assert.deepEqual(g, { role: 'edit', exp });
  // asking for 30 days from a link that ends in 7 gives 7
  assert.equal(a.expiry(30, g.exp), exp);
  assert.equal(a.expiry(1, g.exp), now / 1000 + 86400);
  // the expiry cannot be changed without the secret
  const forged = keyOf(links.edit).replace(/^[0-9a-z]+/, (exp + 86400 * 365).toString(36));
  assert.equal(await a.role('r', q('k=' + forged)), null);
  now += 8 * 86400 * 1000;
  assert.deepEqual(await a.grant('r', q('k=' + keyOf(links.edit))), { error: 'expired' });
  // LINK_MAX_DAYS: no link without an end, none longer
  const capped = new Access('link', 'secret', { now: () => now, maxDays: 30 });
  assert.equal(capped.expiry(0), now / 1000 + 30 * 86400);
  assert.equal(capped.expiry(365), now / 1000 + 30 * 86400);
});

test('access: revoking ends every link of the room, also after a restart; other rooms keep theirs', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acc-'));
  try {
    const blobs = new LocalBlobs(path.join(dir, 'history'));
    const env = { ACCESS_MODE: 'link', ROOM_SECRET: 'secret' };
    const a = await createAccess(env, dir, blobs);
    const plain = a.links('r', 'edit');                 // links handed out before
    const timed = a.links('r', 'view', a.expiry(3));
    const other = a.links('r2', 'edit');
    assert.equal(await a.revoke('r'), 1);
    assert.deepEqual(await a.grant('r', q('k=' + keyOf(plain.edit))), { error: 'revoked' });
    assert.deepEqual(await a.grant('r', q('k=' + keyOf(timed.view))), { error: 'revoked' });
    assert.equal(await a.role('r2', q('k=' + keyOf(other.edit))), 'edit');
    const fresh = a.links('r', 'edit');
    assert.equal(await a.role('r', q('k=' + keyOf(fresh.edit))), 'edit');
    // a restarted server reads the generation back
    const b = await createAccess(env, dir, blobs);
    assert.equal(await b.role('r', q('k=' + keyOf(plain.edit))), null);
    assert.equal(await b.role('r', q('k=' + keyOf(fresh.edit))), 'edit');
    // the file next to the versions is not a version
    assert.deepEqual(await new History(dir, {}, blobs).list('r'), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
