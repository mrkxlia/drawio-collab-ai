// Edge routing (public/collab-route.js, ADR 0023): lines go around shapes and
// do not run on top of each other.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { };
vm.runInNewContext(fs.readFileSync(new URL('../public/collab-route.js', import.meta.url), 'utf8'), ctx);
const R = ctx.CollabRoute;
const route = (...a) => JSON.parse(JSON.stringify(R.route(...a)));
const { segmentHitsBox, segmentsOverlap } = R;

const box = (id, x, y, w = 60, h = 60, extra = {}) => ({ id, x, y, w, h, ...extra });

// every problem of a routed result: segments through other shapes, pieces shared by two edges
function problems(boxes, edges, res) {
  const out = [];
  const byId = Object.fromEntries(boxes.map(b => [b.id, b]));
  for (const e of edges) {
    const r = res[e.id];
    if (!r) { out.push(`${e.id}: no route`); continue; }
    const p = r.path;
    for (let i = 0; i + 1 < p.length; i++) {
      assert.ok(Math.abs(p[i].x - p[i + 1].x) < 0.5 || Math.abs(p[i].y - p[i + 1].y) < 0.5, `${e.id} not orthogonal`);
      for (const b of boxes) {
        if (b.obstacle === false) continue;
        const own = b.id === e.source || b.id === e.target;
        // the edge's own shapes: only the first / last piece touches them (at the border)
        const hit = segmentHitsBox(p[i], p[i + 1], { ...b, h: b.h + (b.below || 0) });
        if (hit && !own) out.push(`${e.id} crosses ${b.id}`);
        if (hit && own && segmentHitsBox(p[i], p[i + 1], { x: b.x + 1, y: b.y + 1, w: b.w - 2, h: b.h + (b.below || 0) - 2 })) out.push(`${e.id} goes through its own end ${b.id}`);
      }
    }
    // the ends are on the shapes' borders
    const s = byId[e.source], t = byId[e.target];
    assert.ok(Math.abs(p[0].x - (s.x + r.exit.x * s.w)) < 0.6 && Math.abs(p[0].y - (s.y + r.exit.y * s.h)) < 0.6, `${e.id} exit`);
    const l = p[p.length - 1];
    assert.ok(Math.abs(l.x - (t.x + r.entry.x * t.w)) < 0.6 && Math.abs(l.y - (t.y + r.entry.y * t.h)) < 0.6, `${e.id} entry`);
  }
  for (let a = 0; a < edges.length; a++) for (let b = a + 1; b < edges.length; b++) {
    const pa = res[edges[a].id]?.path, pb = res[edges[b].id]?.path;
    if (!pa || !pb) continue;
    for (let i = 0; i + 1 < pa.length; i++) for (let j = 0; j + 1 < pb.length; j++) {
      if (segmentsOverlap(pa[i], pa[i + 1], pb[j], pb[j + 1], 2)) out.push(`${edges[a].id} runs along ${edges[b].id}`);
    }
  }
  return out;
}

test('route: around a shape in the way', () => {
  const boxes = [box('a', 0, 0), box('b', 200, 0), box('c', 400, 0)];
  const edges = [{ id: 'e1', source: 'a', target: 'c' }];
  const res = route(boxes, edges, []);
  assert.deepEqual(problems(boxes, edges, res), []);
  assert.ok(res.e1.points.length >= 2, 'it bends around b');
});

test('route: straight when nothing is in the way', () => {
  const boxes = [box('a', 0, 0), box('b', 300, 0)];
  const res = route(boxes, [{ id: 'e', source: 'a', target: 'b' }], []);
  assert.deepEqual(res.e.points, []);
  assert.deepEqual([res.e.exit, res.e.entry], [{ x: 1, y: 0.5 }, { x: 0, y: 0.5 }]);
});

test('route: fan-out from one shape does not share lines', () => {
  const boxes = [box('s', 0, 150, 80, 80), box('t1', 400, 0), box('t2', 400, 160), box('t3', 400, 320)];
  const edges = ['t1', 't2', 't3'].map((t, i) => ({ id: 'e' + i, source: 's', target: t }));
  assert.deepEqual(problems(boxes, edges, route(boxes, edges, [])), []);
});

test('route: an icon\'s label below is kept clear', () => {
  const boxes = [box('a', 0, 0, 48, 48, { below: 30 }), box('b', 0, 200, 48, 48, { below: 30 }), box('c', 200, 100, 48, 48, { below: 30 })];
  const edges = [{ id: 'e1', source: 'a', target: 'b' }, { id: 'e2', source: 'c', target: 'a' }];
  const res = route(boxes, edges, []);
  assert.deepEqual(problems(boxes, edges, res), []);
});

test('route: containers are not obstacles, other edges (fixed) are avoided', () => {
  const boxes = [box('vpc', -40, -40, 600, 200, { obstacle: false }), box('a', 0, 20), box('b', 400, 20)];
  // an existing edge on the straight line between a and b
  const fixed = [[{ x: 60, y: 50 }, { x: 400, y: 50 }]];
  const res = route(boxes, [{ id: 'e', source: 'a', target: 'b' }], fixed);
  assert.ok(res.e);
  for (let i = 0; i + 1 < res.e.path.length; i++) {
    assert.ok(!segmentsOverlap(res.e.path[i], res.e.path[i + 1], fixed[0][0], fixed[0][1], 2), 'runs along the fixed edge');
  }
});

test('route: a grid of icons with many edges', () => {
  // 5 x 4 icons 100 px apart with labels below, edges between random pairs
  const boxes = [];
  for (let r = 0; r < 4; r++) for (let c = 0; c < 5; c++) boxes.push(box(`v${r}${c}`, c * 160, r * 160, 60, 60, { below: 20 }));
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const edges = [];
  while (edges.length < 24) {
    const a = boxes[rnd(boxes.length)].id, b = boxes[rnd(boxes.length)].id;
    if (a !== b && !edges.some(e => (e.source === a && e.target === b) || (e.source === b && e.target === a))) edges.push({ id: 'e' + edges.length, source: a, target: b });
  }
  const t0 = Date.now();
  const res = route(boxes, edges, []);
  const ms = Date.now() - t0;
  const p = problems(boxes, edges, res);
  assert.deepEqual(p.filter(x => !/runs along/.test(x)), [], 'no line through a shape');
  // a few shared pieces may be unavoidable in a dense grid, but few
  assert.ok(p.length <= 2, p.join('; '));
  assert.ok(ms < 3000, `took ${ms} ms`);
});

// REVIEW.md R19 (2026-12-14): a turned shape covers its turned outline, and
// the ports are given on the unturned shape (draw.io turns them with it).
test('route: a turned shape is avoided as it is drawn; its ports are given unturned', () => {
  const { rotatedBox } = R;
  const unrotatePort = (...a) => JSON.parse(JSON.stringify(R.unrotatePort(...a))); // (objects of the script's own realm)
  // a flat bar below the shapes, turned upright, stands between them
  const bar = rotatedBox(box('bar', 150, 300, 300, 20), 90);
  assert.deepEqual([bar.x, bar.y, bar.w, bar.h].map(v => Math.round(v)), [290, 160, 20, 300]);
  const turned45 = rotatedBox(box('d', 0, 0, 100, 100), 45);
  assert.ok(Math.abs(turned45.w - 141.42) < 0.01 && Math.abs(turned45.x + 20.71) < 0.01);
  assert.equal(rotatedBox(box('n', 1, 2), 360).x, 1);
  const boxes = [box('a', 100, 150), box('b', 500, 150), bar];
  const edges = [{ id: 'e', source: 'a', target: 'b' }];
  const res = route(boxes, edges);
  assert.deepEqual(problems(boxes, edges, res), []);
  // without the turn the bar would be flat below the line: the straight way would be taken
  const flat = route([box('a', 100, 150), box('b', 500, 150), box('bar', 150, 300, 300, 20)], edges);
  assert.ok(res.e.points.length > flat.e.points.length);
  // ports: the top of the drawn shape is the left side of the shape turned by 90 degrees
  assert.deepEqual(unrotatePort({ x: 0.5, y: 0 }, 90), { x: 0, y: 0.5 });
  assert.deepEqual(unrotatePort({ x: 1, y: 0.25 }, 90), { x: 0.25, y: 0 });
  assert.deepEqual(unrotatePort({ x: 0.5, y: 0 }, 180), { x: 0.5, y: 1 });
  assert.deepEqual(unrotatePort({ x: 0.5, y: 0 }, -90), { x: 1, y: 0.5 });
  assert.deepEqual(unrotatePort({ x: 0.3, y: 1 }, 0), { x: 0.3, y: 1 });
  assert.equal(unrotatePort({ x: 0.5, y: 0 }, 45), null);
});
