// A room: one sequence of edits for everybody, catch-up after a short
// disconnect, viewers do not edit (REVIEW.md: unit tests for rooms.mjs, 2026-12-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room } from './rooms.mjs';

function setup() {
  const room = new Room('r', { storage: { load: async () => null, save: async () => {} } });
  const got = {};
  const join = (sid, since = null, viewer = false) => {
    got[sid] = [];
    return room.join(sid, { readyState: 1, send: m => got[sid].push(JSON.parse(m)), close: code => got[sid].push({ t: 'close', code }) },
      sid, since, viewer);
  };
  const of = (sid, t) => got[sid].filter(m => m.t === t);
  return { room, got, join, of };
}

test('room: edits get one sequence; the sender gets an ack, the others the op; a resent edit is not counted twice', t => {
  const { room, join, of } = setup();
  t.after(() => room.dispose());
  join('a'); join('b');
  room.op('a', { id: 'x1', diff: { k: 1 } });
  room.op('b', { id: 'x2', diff: { k: 2 } });
  room.op('a', { id: 'x1', diff: { k: 1 } }); // sent again after a reconnect
  assert.equal(room.seq, 2);
  assert.deepEqual(of('a', 'ack').map(m => [m.id, m.seq]), [['x1', 1], ['x1', 1]]);
  assert.deepEqual(of('a', 'op').map(m => m.seq), [2]);
  assert.deepEqual(of('b', 'op').map(m => [m.seq, m.id, m.from]), [[1, 'x1', 'a']]);
  assert.deepEqual(of('b', 'ack').map(m => m.seq), [2]);
});

test('room: who comes back after a short break gets only what it missed; who is new gets everything', t => {
  const { room, join, of } = setup();
  t.after(() => room.dispose());
  join('a');
  for (let i = 1; i <= 5; i++) room.op('a', { id: 'o' + i, diff: { i } });
  join('back', 3);
  const w = of('back', 'welcome')[0];
  assert.equal(w.mode, 'catchup');
  assert.deepEqual(w.ops.map(o => o.seq), [4, 5]);
  join('new');
  const n = of('new', 'welcome')[0];
  assert.equal(n.mode, 'full');
  assert.deepEqual(n.ops.map(o => o.seq), [1, 2, 3, 4, 5]);
  assert.equal(n.seq, 5);
  // a number from the future or not a number: everything
  join('odd', 99);
  assert.equal(of('odd', 'welcome')[0].mode, 'full');
});

test('room: a viewer\'s edits are ignored; viewers and editors are told who is there; leaving is announced', t => {
  const { room, join, of } = setup();
  t.after(() => room.dispose());
  join('ed'); join('v', null, true);
  assert.equal(of('v', 'welcome')[0].role, 'view');
  room.op('v', { id: 'bad', diff: { k: 1 } });
  assert.equal(room.seq, 0);
  assert.equal(of('ed', 'op').length, 0);
  assert.ok(of('ed', 'peers').at(-1).peers.length === 2);
  room.leave('v');
  assert.deepEqual(of('ed', 'leave').map(m => m.sid), ['v']);
  room.leave('v'); // twice: nothing more
  assert.equal(of('ed', 'leave').length, 1);
});
