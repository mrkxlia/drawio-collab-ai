// Edge routing that keeps lines off shapes and off each other (ADR 0023).
//
// draw.io's orthogonal edge style draws each edge on its own: it does not
// look at the shapes in between or at the other edges, so lines run across
// icons and on top of each other. This finds, for each edge, an orthogonal
// path around the shapes (with a margin, and the label under an icon) that
// avoids running along other edges and has few bends and crossings. The
// result is the side and place where the edge leaves and enters its shapes
// (exitX / entryX ...) and the corners as waypoints.
//
// Plain functions without draw.io (unit tests run them in Node): used by
// collab-ai.js for AI proposals and for the "線を整える" button.
(function (root) {
  'use strict';

  var MARGIN = 12;   // clearance around a shape
  var LANE = 10;     // distance between parallel lines in a wide channel
  var BEND = 24;     // cost of a bend, in px of length
  var OVERLAP = 600; // cost of running along another edge (per piece of grid)
  var CROSS = 30;    // cost of crossing another edge
  var PORT_USED = 600; // a port another edge already uses: their ends would run on top of each other
  var OFF_CENTER = 4; // small cost of a port that is not in the middle of a side
  var BELOW = 120;   // cost of leaving through the label under an icon
  var MAX_LINES = 900; // grid size limit in each direction (very large pages)

  // sides: 0 left, 1 right, 2 top, 3 bottom; directions of moves: 0 -x, 1 +x, 2 -y, 3 +y
  var NORMAL = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  function sortedUnique(list) {
    list.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var v = Math.round(list[i] * 2) / 2;
      if (!out.length || v - out[out.length - 1] > 0.75) out.push(v);
    }
    return out;
  }
  function indexOf(arr, v) { // exact (within 0.75) or -1
    var lo = 0, hi = arr.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (Math.abs(arr[mid] - v) <= 0.75) return mid;
      if (arr[mid] < v) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  // binary heap of [cost, state]
  function Heap() { this.c = []; this.s = []; }
  Heap.prototype.push = function (cost, state) {
    var c = this.c, s = this.s, i = c.length;
    c.push(cost); s.push(state);
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (c[p] <= cost) break;
      c[i] = c[p]; s[i] = s[p]; i = p;
    }
    c[i] = cost; s[i] = state;
  };
  Heap.prototype.pop = function () {
    var c = this.c, s = this.s, top = s[0], lc = c.pop(), ls = s.pop(), n = c.length;
    if (n) {
      var i = 0;
      for (;;) {
        var l = 2 * i + 1, r = l + 1, m = i, mc = lc;
        if (l < n && c[l] < mc) { m = l; mc = c[l]; }
        if (r < n && c[r] < mc) { m = r; mc = c[r]; }
        if (m === i) break;
        c[i] = c[m]; s[i] = s[m]; i = m;
      }
      c[i] = lc; s[i] = ls;
    }
    return top;
  };

  /**
   * boxes: [{ id, x, y, w, h, obstacle (false for containers), below (label height under it) }]
   *        absolute coordinates; every vertex the edges may meet
   * edges: [{ id, source, target }] to route (ids of boxes)
   * fixed: [[{x, y}, ...], ...] paths of the other edges (kept as they are)
   * -> { edgeId: { exit: {x, y}, entry: {x, y}, points: [{x, y}, ...] } } (edges without a path are left out)
   */
  function route(boxes, edges, fixed) {
    var byId = Object.create(null);
    boxes.forEach(function (b) { byId[b.id] = b; });
    var obst = boxes.filter(function (b) { return b.obstacle !== false && b.w > 0 && b.h > 0; });
    // inflated boxes: [x0, y0, x1, y1]
    var inf = obst.map(function (b) {
      return [b.x - MARGIN, b.y - MARGIN, b.x + b.w + MARGIN, b.y + b.h + (b.below || 0) + MARGIN];
    });
    var infOf = Object.create(null);
    obst.forEach(function (b, i) { infOf[b.id] = inf[i]; });

    var todo = edges.filter(function (e) {
      var s = byId[e.source], t = byId[e.target];
      if (!s || !t || s === t) return false;
      // one inside the other (an edge to its own container): leave it
      var inside = function (a, b) { return a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h; };
      return !inside(s, t) && !inside(t, s);
    });
    if (!todo.length) return {};

    // ports: where an edge may leave or enter a box
    function ports(b) {
      var out = [];
      var fr = function (len) { return len >= 60 ? [0.5, 0.25, 0.75] : [0.5]; };
      [0, 1].forEach(function (side) {
        fr(b.h).forEach(function (f) { out.push({ side: side, f: f, x: side ? b.x + b.w : b.x, y: b.y + f * b.h }); });
      });
      [2, 3].forEach(function (side) {
        fr(b.w).forEach(function (f) { out.push({ side: side, f: f, x: b.x + f * b.w, y: side === 3 ? b.y + b.h : b.y }); });
      });
      out.forEach(function (p) {
        var stub = MARGIN + (p.side === 3 ? (b.below || 0) : 0);
        p.qx = p.x + NORMAL[p.side][0] * stub;
        p.qy = p.y + NORMAL[p.side][1] * stub;
      });
      return out;
    }

    // grid lines: clearance lines around the shapes, the middle of the
    // channels between them (with extra lanes when wide), the ports
    var xs = [], ys = [];
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    inf.forEach(function (r) {
      xs.push(r[0], r[2]); ys.push(r[1], r[3]);
      minX = Math.min(minX, r[0]); minY = Math.min(minY, r[1]); maxX = Math.max(maxX, r[2]); maxY = Math.max(maxY, r[3]);
    });
    var portCache = Object.create(null);
    todo.forEach(function (e) {
      [e.source, e.target].forEach(function (id) {
        if (portCache[id]) return;
        var b = byId[id];
        portCache[id] = ports(b);
        portCache[id].forEach(function (p) { xs.push(p.x, p.qx); ys.push(p.y, p.qy); });
        minX = Math.min(minX, b.x - MARGIN); minY = Math.min(minY, b.y - MARGIN);
        maxX = Math.max(maxX, b.x + b.w + MARGIN); maxY = Math.max(maxY, b.y + b.h + (b.below || 0) + MARGIN);
      });
    });
    xs.push(minX - 3 * MARGIN, maxX + 3 * MARGIN);
    ys.push(minY - 3 * MARGIN, maxY + 3 * MARGIN);
    var channels = function (list) {
      var u = sortedUnique(list.slice()), add = [];
      for (var i = 0; i + 1 < u.length; i++) {
        var gap = u[i + 1] - u[i];
        if (gap < 6) continue;
        var mid = (u[i] + u[i + 1]) / 2;
        add.push(mid);
        if (gap >= 6 * LANE) add.push(mid - LANE, mid + LANE);
      }
      return sortedUnique(list.concat(add));
    };
    xs = channels(xs); ys = channels(ys);
    if (xs.length > MAX_LINES || ys.length > MAX_LINES) return {};
    var nx = xs.length, ny = ys.length;

    // how many inflated boxes cover each node and the middle of each move
    // (an edge may pass through the margin of its own two shapes)
    var inOpen = function (r, x, y) { return x > r[0] + 0.25 && x < r[2] - 0.25 && y > r[1] + 0.25 && y < r[3] - 0.25; };
    var coverCount = function (x, y) {
      var n = 0;
      for (var i = 0; i < inf.length; i++) if (inOpen(inf[i], x, y)) n++;
      return n;
    };
    var nodeCover = new Int16Array(nx * ny).fill(-1);
    var hCover = new Int16Array(Math.max(1, (nx - 1) * ny)).fill(-1); // move (ix, iy) -> (ix + 1, iy)
    var vCover = new Int16Array(Math.max(1, nx * (ny - 1))).fill(-1); // move (ix, iy) -> (ix, iy + 1)
    var nodeAt = function (ix, iy) {
      var k = iy * nx + ix;
      if (nodeCover[k] < 0) nodeCover[k] = coverCount(xs[ix], ys[iy]);
      return nodeCover[k];
    };
    var hAt = function (ix, iy) {
      var k = iy * (nx - 1) + ix;
      if (hCover[k] < 0) hCover[k] = coverCount((xs[ix] + xs[ix + 1]) / 2, ys[iy]);
      return hCover[k];
    };
    var vAt = function (ix, iy) {
      var k = iy * nx + ix;
      if (vCover[k] < 0) vCover[k] = coverCount(xs[ix], (ys[iy] + ys[iy + 1]) / 2);
      return vCover[k];
    };

    // what other edges occupy: grid moves along them, nodes they pass straight through
    var hOcc = new Uint8Array(Math.max(1, (nx - 1) * ny));
    var vOcc = new Uint8Array(Math.max(1, nx * (ny - 1)));
    var nodeH = new Uint8Array(nx * ny), nodeV = new Uint8Array(nx * ny);
    var portUsed = Object.create(null); // "box|side|f"
    var nearRows = function (arr, v) { // indexes of lines within 4 px of v
      var out = [];
      for (var i = 0; i < arr.length; i++) if (Math.abs(arr[i] - v) <= 4) out.push(i);
      return out;
    };
    function occupy(path) { // [{x, y}, ...] (any path, snapped to the grid where it runs on it)
      for (var i = 0; i + 1 < path.length; i++) {
        var a = path[i], b = path[i + 1];
        if (Math.abs(a.y - b.y) < 0.5) {
          var x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
          nearRows(ys, a.y).forEach(function (iy) {
            for (var ix = 0; ix + 1 < nx; ix++) {
              if (xs[ix] >= x0 - 0.5 && xs[ix + 1] <= x1 + 0.5) hOcc[iy * (nx - 1) + ix] = 1;
              if (xs[ix] > x0 + 0.5 && xs[ix] < x1 - 0.5) nodeH[iy * nx + ix] = 1;
            }
            if (xs[nx - 1] > x0 + 0.5 && xs[nx - 1] < x1 - 0.5) nodeH[iy * nx + nx - 1] = 1;
          });
        } else if (Math.abs(a.x - b.x) < 0.5) {
          var y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
          nearRows(xs, a.x).forEach(function (ix) {
            for (var iy = 0; iy + 1 < ny; iy++) {
              if (ys[iy] >= y0 - 0.5 && ys[iy + 1] <= y1 + 0.5) vOcc[iy * nx + ix] = 1;
              if (ys[iy] > y0 + 0.5 && ys[iy] < y1 - 0.5) nodeV[iy * nx + ix] = 1;
            }
            if (ys[ny - 1] > y0 + 0.5 && ys[ny - 1] < y1 - 0.5) nodeV[(ny - 1) * nx + ix] = 1;
          });
        }
      }
    }
    (fixed || []).forEach(function (p) { if (p && p.length > 1) occupy(p); });

    // shorter edges first: they get the straight lines
    var dist = function (e) {
      var s = byId[e.source], t = byId[e.target];
      return Math.abs(s.x + s.w / 2 - t.x - t.w / 2) + Math.abs(s.y + s.h / 2 - t.y - t.h / 2);
    };
    todo.sort(function (a, b) { return dist(a) - dist(b); });

    var out = {};
    var N = nx * ny;
    var gCost = new Float64Array(N * 4), prev = new Int32Array(N * 4), stamp = new Int32Array(N * 4);
    var run = 0;
    // a box in grid indexes around two shapes (pad px), for a first, small search
    var lowIndex = function (arr, v) { var i = 0; while (i < arr.length - 1 && arr[i + 1] <= v) i++; return i; };
    var highIndex = function (arr, v) { var i = arr.length - 1; while (i > 0 && arr[i - 1] >= v) i--; return i; };

    todo.forEach(function (e) {
      var S = byId[e.source], T = byId[e.target];
      var sInf = infOf[S.id] || null, tInf = infOf[T.id] || null;
      var sb = S.y + S.h + (S.below || 0), tb = T.y + T.h + (T.below || 0);
      // covered by something other than the edge's own two shapes, or inside one of them
      function blockedAt(n, x, y) {
        if (sInf && x > sInf[0] + 0.25 && x < sInf[2] - 0.25 && y > sInf[1] + 0.25 && y < sInf[3] - 0.25) n--;
        if (tInf && x > tInf[0] + 0.25 && x < tInf[2] - 0.25 && y > tInf[1] + 0.25 && y < tInf[3] - 0.25) n--;
        if (n > 0) return true;
        if (x > S.x + 0.5 && x < S.x + S.w - 0.5 && y > S.y + 0.5 && y < sb - 0.5) return true;
        return x > T.x + 0.5 && x < T.x + T.w - 0.5 && y > T.y + 0.5 && y < tb - 0.5;
      }
      var goals = Object.create(null); // node index -> [{ port, cost }]
      var nGoals = 0;
      portCache[T.id].forEach(function (p) {
        var ix = indexOf(xs, p.qx), iy = indexOf(ys, p.qy);
        if (ix < 0 || iy < 0 || blockedAt(nodeAt(ix, iy), xs[ix], ys[iy])) return;
        var c = (p.f === 0.5 ? 0 : OFF_CENTER) + (portUsed[T.id + '|' + p.side + '|' + p.f] ? PORT_USED : 0) +
          (p.side === 3 && T.below ? BELOW : 0);
        (goals[iy * nx + ix] = goals[iy * nx + ix] || []).push({ port: p, cost: c });
        nGoals++;
      });
      if (!nGoals) return;
      // lower bound of the rest: the distance to the target's clearance box
      var gx0 = T.x - MARGIN, gx1 = T.x + T.w + MARGIN, gy0 = T.y - MARGIN, gy1 = tb + MARGIN;
      var h = function (x, y) {
        return (x < gx0 ? gx0 - x : x > gx1 ? x - gx1 : 0) + (y < gy0 ? gy0 - y : y > gy1 ? y - gy1 : 0);
      };
      var startPort = []; // state -> port

      function search(bx0, by0, bx1, by1) {
        run++;
        var heap = new Heap();
        portCache[S.id].forEach(function (p) {
          var ix = indexOf(xs, p.qx), iy = indexOf(ys, p.qy);
          if (ix < 0 || iy < 0 || blockedAt(nodeAt(ix, iy), xs[ix], ys[iy])) return;
          var dir = p.side; // the stub moves in the direction of the side's normal (same numbering)
          var st = (iy * nx + ix) * 4 + dir;
          var c = Math.abs(p.qx - p.x) + Math.abs(p.qy - p.y) + (p.f === 0.5 ? 0 : OFF_CENTER) +
            (portUsed[S.id + '|' + p.side + '|' + p.f] ? PORT_USED : 0) + (p.side === 3 && S.below ? BELOW : 0);
          if (stamp[st] === run && gCost[st] <= c) return;
          stamp[st] = run; gCost[st] = c; prev[st] = -1; startPort[st] = p;
          heap.push(c + h(xs[ix], ys[iy]), st);
        });
        var found = -1, foundPort = null, best = Infinity, expanded = 0;
        while (heap.c.length) {
          var topCost = heap.c[0];
          if (topCost >= best) break;
          var st = heap.pop();
          var node = st >> 2, dir = st & 3, ix = node % nx, iy = (node - ix) / nx;
          var g = gCost[st];
          if (topCost > g + h(xs[ix], ys[iy]) + 1e-6) continue; // stale
          if (++expanded > 150000) break;
          // arriving: the last piece goes into the shape against the port's normal
          var gl = goals[node];
          if (gl) {
            for (var j = 0; j < gl.length; j++) {
              var p = gl[j].port, inward = p.side ^ 1; // moving against the normal
              if (dir === p.side) continue; // coming from inside the shape
              var c = g + gl[j].cost + (dir !== inward ? BEND : 0) + Math.abs(p.qx - p.x) + Math.abs(p.qy - p.y);
              if (c < best) { best = c; found = st; foundPort = p; }
            }
          }
          for (var d = 0; d < 4; d++) {
            if ((d ^ 1) === dir) continue; // no going back
            var jx = ix + (d === 0 ? -1 : d === 1 ? 1 : 0), jy = iy + (d === 2 ? -1 : d === 3 ? 1 : 0);
            if (jx < bx0 || jy < by0 || jx > bx1 || jy > by1) continue;
            var horiz = d < 2;
            var cov = horiz ? hAt(Math.min(ix, jx), iy) : vAt(ix, Math.min(iy, jy));
            if (blockedAt(cov, (xs[ix] + xs[jx]) / 2, (ys[iy] + ys[jy]) / 2)) continue;
            var nn = jy * nx + jx;
            if (blockedAt(nodeAt(jx, jy), xs[jx], ys[jy])) continue;
            var cost = g + Math.abs(xs[jx] - xs[ix]) + Math.abs(ys[jy] - ys[iy]) + (d !== dir ? BEND : 0);
            if (horiz ? hOcc[iy * (nx - 1) + Math.min(ix, jx)] : vOcc[Math.min(iy, jy) * nx + ix]) cost += OVERLAP;
            // crossing a line that passes straight through the next node
            if (horiz ? nodeV[nn] : nodeH[nn]) cost += CROSS;
            var ns = nn * 4 + d;
            if (stamp[ns] === run && gCost[ns] <= cost) continue;
            stamp[ns] = run; gCost[ns] = cost; prev[ns] = st;
            heap.push(cost + h(xs[jx], ys[jy]), ns);
          }
        }
        return found < 0 ? null : { found: found, port: foundPort };
      }

      // first near the two shapes, then (blocked there) on the whole page
      var PAD = 160;
      var r = search(lowIndex(xs, Math.min(S.x, T.x) - PAD), lowIndex(ys, Math.min(S.y, T.y) - PAD),
        highIndex(xs, Math.max(S.x + S.w, T.x + T.w) + PAD), highIndex(ys, Math.max(sb, tb) + PAD)) ||
        search(0, 0, nx - 1, ny - 1);
      if (!r) return;
      var found = r.found, foundPort = r.port;
      // back from the goal to the start
      var nodes = [];
      var s0 = found;
      for (var s = found; s >= 0; s = prev[s]) { nodes.push(s >> 2); s0 = s; }
      nodes.reverse();
      var sp = startPort[s0];
      var pts = [{ x: sp.x, y: sp.y }];
      nodes.forEach(function (n) { pts.push({ x: xs[n % nx], y: ys[Math.floor(n / nx)] }); });
      pts.push({ x: foundPort.x, y: foundPort.y });
      // corners only
      var simple = [pts[0]];
      for (var i = 1; i + 1 < pts.length; i++) {
        var a = simple[simple.length - 1], b = pts[i], c2 = pts[i + 1];
        var straight = (Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c2.x) < 0.5) || (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c2.y) < 0.5);
        if (!straight && (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5)) simple.push(b);
      }
      simple.push(pts[pts.length - 1]);
      occupy(simple);
      portUsed[S.id + '|' + sp.side + '|' + sp.f] = 1;
      portUsed[T.id + '|' + foundPort.side + '|' + foundPort.f] = 1;
      var rel = function (p) { return { x: p.side === 0 ? 0 : p.side === 1 ? 1 : p.f, y: p.side === 2 ? 0 : p.side === 3 ? 1 : p.f }; };
      out[e.id] = { exit: rel(sp), entry: rel(foundPort), points: simple.slice(1, -1), path: simple };
    });
    return out;
  }

  // ---------- checks (tests, and the AI layout check) ----------
  // Does an axis-aligned segment pass through the inside of a box?
  function segmentHitsBox(a, b, box, pad) {
    pad = pad || 0;
    var x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    return x1 > box.x - pad + 0.5 && x0 < box.x + box.w + pad - 0.5 && y1 > box.y - pad + 0.5 && y0 < box.y + box.h + pad - 0.5;
  }
  // Two axis-aligned segments on the same line sharing a piece longer than min
  function segmentsOverlap(a, b, c, d, min) {
    min = min || 1;
    if (Math.abs(a.y - b.y) < 0.5 && Math.abs(c.y - d.y) < 0.5 && Math.abs(a.y - c.y) < 2) {
      return Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) > min;
    }
    if (Math.abs(a.x - b.x) < 0.5 && Math.abs(c.x - d.x) < 0.5 && Math.abs(a.x - c.x) < 2) {
      return Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) > min;
    }
    return false;
  }

  // ---------- rotated shapes (REVIEW.md R19) ----------
  // draw.io turns a shape about its center, clockwise by `rotation` degrees;
  // its geometry stays the unturned one. What it covers on the page:
  function rotatedBox(b, rotation) {
    var r = ((Number(rotation) || 0) % 360 + 360) % 360;
    if (!r) return b;
    var a = r * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    var w = b.w * c + b.h * s, h = b.w * s + b.h * c;
    var out = {};
    for (var k in b) out[k] = b[k];
    out.x = b.x + b.w / 2 - w / 2; out.y = b.y + b.h / 2 - h / 2; out.w = w; out.h = h;
    return out;
  }
  // A port on the covered box (fractions) as draw.io's exitX / exitY, which
  // are taken on the unturned shape and then turned with it. Only for turns
  // by a multiple of 90 degrees (null otherwise: the port is not on the shape).
  function unrotatePort(p, rotation) {
    var r = ((Number(rotation) || 0) % 360 + 360) % 360;
    if (r % 90) return null;
    var x = p.x, y = p.y;
    for (var k = 0; k < r / 90; k++) { var t = x; x = y; y = 1 - t; } // undo a quarter turn
    return { x: Math.round(x * 1e4) / 1e4, y: Math.round(y * 1e4) / 1e4 };
  }

  var api = { route: route, segmentHitsBox: segmentHitsBox, segmentsOverlap: segmentsOverlap, MARGIN: MARGIN,
    rotatedBox: rotatedBox, unrotatePort: unrotatePort };
  root.CollabRoute = api;
})(typeof window !== 'undefined' ? window : globalThis);
