// Layout check of a proposal (ADR 0023). After the model has finished, the
// server looks at the shapes the proposal adds or moves: shapes on top of
// each other (with the label under an icon), shapes sticking out of their
// container, shapes lying on a container they are not in. If there are
// problems, the model gets them once and fixes them. Edges are not checked
// here: the browser draws them around the shapes (public/collab-route.js).
//
// The geometry comes from the diagram text the browser sent (the <v .../>
// lines of the context) and the proposal's operations.

const ATTR = /([A-Za-z_]+)="([^"]*)"/g;
const unesc = s => s.replace(/&#10;/g, '\n').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const MAX_ISSUES = 12;
// cells read from the diagram text (the browser sends at most 800,000 characters)
const MAX_CELLS = 20_000;

function styleKey(style, key) {
  const m = new RegExp('(?:^|;)' + key + '=([^;]*)').exec(style || '');
  return m ? m[1] : null;
}

// the cells of the context: id -> { kind: 'v' | 'e' | 'layer', parent, x, y, w, h, style, label }
export function parseContext(text) {
  const cells = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = /^<(v|e|layer)\s/.exec(line);
    if (!m) continue;
    const a = {};
    for (const [, k, v] of line.matchAll(ATTR)) a[k] = unesc(v);
    if (!a.id) continue;
    if (cells.size >= MAX_CELLS && !cells.has(a.id)) break;
    const c = { kind: m[1], parent: a.parent || null, style: a.style || '', label: a.label || '' };
    if (m[1] === 'v') for (const k of ['x', 'y', 'w', 'h']) c[k] = Number(a[k]) || 0;
    if (m[1] === 'e') { c.source = a.source || null; c.target = a.target || null; }
    cells.set(a.id, c);
  }
  return cells;
}

// the cells after the proposal's operations (already checked by tools.mjs)
export function applyOps(cells, ops) {
  const out = new Map([...cells].map(([k, v]) => [k, { ...v }]));
  const touched = new Set();
  for (const o of ops) {
    if (o.op === 'add') {
      out.set(o.id, o.type === 'edge'
        ? { kind: 'e', parent: o.parent || null, style: o.style || '', label: o.label || '', source: o.source, target: o.target }
        : { kind: 'v', parent: o.parent || null, style: o.style || '', label: o.label || '', x: o.x, y: o.y, w: o.w, h: o.h });
      if (o.type !== 'edge') touched.add(o.id);
    } else if (o.op === 'update') {
      const c = out.get(o.id);
      if (!c) continue;
      for (const k of ['x', 'y', 'w', 'h']) if (o[k] !== undefined) { c[k] = o[k]; touched.add(o.id); }
      if (o.parent !== undefined) { c.parent = o.parent; touched.add(o.id); }
      if (o.label !== undefined) { c.label = o.label; if (c.kind === 'v') touched.add(o.id); }
      if (o.style_set) for (const [k, v] of Object.entries(o.style_set)) c.style = setKey(c.style, k, v);
      if (o.style_unset) for (const k of o.style_unset) c.style = setKey(c.style, k, null);
    } else if (o.op === 'delete') {
      // the cell, its content and connected edges (one pass over an index,
      // not a pass over all cells for every level)
      const next = new Map(); // id -> cells inside it or connected to it
      const link = (from, id) => { if (from == null) return; const l = next.get(from); if (l) l.push(id); else next.set(from, [id]); };
      for (const [id, c] of out) {
        link(c.parent, id);
        if (c.kind === 'e') { link(c.source, id); link(c.target, id); }
      }
      const gone = new Set([o.id]);
      const queue = [o.id];
      while (queue.length) {
        for (const id of next.get(queue.pop()) || []) if (!gone.has(id)) { gone.add(id); queue.push(id); }
      }
      for (const id of gone) { out.delete(id); touched.delete(id); }
    }
  }
  return { cells: out, touched };
}

/**
 * A shape that would end up inside itself (A in B, B in A) after the
 * operations: its id, or null. tools.mjs only rejects a cell being its own
 * parent; a loop would hang the layout check and break the editor.
 */
export function parentCycle(contextText, ops) {
  const { cells } = applyOps(parseContext(contextText), ops);
  const ok = new Set();
  for (const id of cells.keys()) {
    const path = new Set();
    for (let p = id; p && !ok.has(p); p = cells.get(p)?.parent) {
      if (path.has(p)) return p;
      path.add(p);
    }
    for (const p of path) ok.add(p);
  }
  return null;
}

function setKey(style, key, value) {
  const parts = String(style || '').split(';').filter(p => p && p.split('=')[0] !== key);
  if (value !== null && value !== undefined) parts.push(key + '=' + value);
  return parts.length ? parts.join(';') + ';' : '';
}

/**
 * Problems of the shapes the proposal adds or moves: a list of English
 * sentences for the model (at most MAX_ISSUES), empty when the layout is fine.
 */
// The check is skipped on diagrams beyond these sizes (it runs on the server's
// only thread): nesting deeper than MAX_DEPTH, or more than MAX_PAIRS pairs of
// shapes to compare.
const MAX_DEPTH = 40, MAX_PAIRS = 2_000_000;

export function layoutIssues(contextText, ops) {
  const { cells, touched } = applyOps(parseContext(contextText), ops);
  if (!touched.size) return [];
  // ancestors of each touched shape, found once (and the depth checked)
  const up = new Map();
  for (const id of touched) {
    const set = new Set();
    for (let p = cells.get(id)?.parent; p && !set.has(p); p = cells.get(p)?.parent) {
      set.add(p);
      if (set.size > MAX_DEPTH) return [];
    }
    up.set(id, set);
  }
  const isVertex = id => cells.get(id)?.kind === 'v';
  const children = new Map();
  for (const [id, c] of cells) if (c.parent && isVertex(c.parent) && c.kind === 'v') {
    if (!children.has(c.parent)) children.set(c.parent, []);
    children.get(c.parent).push(id);
  }
  const isContainer = id => {
    const s = cells.get(id).style;
    return children.has(id) || /(?:^|;)(?:container=1|swimlane|group)(?:;|$)/.test(s) || /(?:^|;)shape=(?:swimlane|table)(?:;|$)/.test(s);
  };
  const abs = new Map();
  const absOf = id => { // position on the page: walks up at most MAX_DEPTH parents (no recursion)
    if (abs.has(id)) return abs.get(id);
    const c = cells.get(id);
    let x = c.x, y = c.y;
    const seen = new Set([id]);
    for (let p = c.parent, n = 0; p && isVertex(p) && !seen.has(p) && n < MAX_DEPTH; p = cells.get(p).parent, n++) {
      seen.add(p);
      x += cells.get(p).x; y += cells.get(p).y;
    }
    const below = styleKey(c.style, 'verticalLabelPosition') === 'bottom' && c.label
      ? c.label.split('\n').length * 16 + 4 : 0;
    const r = { x, y, w: c.w, h: c.h, below };
    abs.set(id, r);
    return r;
  };
  // descendants of each touched shape, by one walk down the children
  const down = new Map();
  for (const id of touched) {
    const set = new Set(), todo = [id];
    while (todo.length) for (const k of children.get(todo.pop()) || []) if (!set.has(k)) { set.add(k); todo.push(k); }
    down.set(id, set);
  }
  const name = id => {
    const l = (cells.get(id).label || '').replace(/\s+/g, ' ').trim().slice(0, 40).replace(/"/g, "'");
    return l ? `"${l}" (${id})` : id;
  };
  const inter = (a, b, ah, bh) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 2 &&
    Math.min(a.y + ah, b.y + bh) - Math.max(a.y, b.y) > 2;
  const inside = (a, b) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.w <= b.x + b.w + 1 && a.y + a.h <= b.y + b.h + 1;

  const issues = [];
  const seen = new Set();
  // free text (a heading, a note on a shape) may sit anywhere
  const isText = id => /(?:^|;)(?:text|edgeLabel)(?:;|$)/.test(cells.get(id).style) || styleKey(cells.get(id).style, 'shape') === 'text';
  const vertices = [...cells.keys()].filter(id => isVertex(id) && !isText(id));
  if (touched.size * vertices.length > MAX_PAIRS) return [];
  for (const id of touched) {
    if (!isVertex(id) || isText(id)) continue;
    const a = absOf(id), ac = isContainer(id);
    const c = cells.get(id);
    // out of its container
    if (c.parent && isVertex(c.parent)) {
      const p = cells.get(c.parent);
      if (c.x < 0 || c.y < 0 || c.x + c.w > p.w + 1 || c.y + c.h + a.below > p.h + 1) {
        issues.push(`${name(id)} sticks out of its container ${name(c.parent)} (container ${p.w} x ${p.h}, shape at ${c.x},${c.y} size ${c.w} x ${c.h}${a.below ? ' plus its label below' : ''}): move it inside or make the container larger.`);
      }
    }
    for (const other of vertices) {
      if (other === id || up.get(id).has(other) || down.get(id).has(other)) continue;
      const key = [id, other].sort().join('|');
      if (seen.has(key)) continue;
      const b = absOf(other), bc = isContainer(other);
      if (!ac && !bc) {
        if (inter(a, b, a.h + a.below, b.h + b.below)) {
          seen.add(key);
          issues.push(`${name(id)} and ${name(other)} overlap${a.below || b.below ? ' (counting the label under an icon)' : ''}: move one of them (leave at least 40 px between shapes).`);
        }
      } else if (ac !== bc) {
        // a shape and a container it does not belong to
        const [s, k] = ac ? [other, id] : [id, other];
        const sb = absOf(s), kb = absOf(k);
        if (!inter(sb, kb, sb.h, kb.h)) continue;
        seen.add(key);
        issues.push(inside(sb, kb)
          ? `${name(s)} lies inside the container ${name(k)} but is not in it: set its parent to ${k} (x / y relative to the container) or move it out.`
          : `${name(s)} lies across the border of the container ${name(k)}: move it fully inside (and set parent) or outside.`);
      } else if (inter(a, b, a.h, b.h) && !inside(a, b) && !inside(b, a)) {
        seen.add(key);
        issues.push(`The containers ${name(id)} and ${name(other)} overlap: move them apart or nest one inside the other.`);
      }
      if (issues.length >= MAX_ISSUES) return issues;
    }
  }
  return issues;
}

// The message to the model after its answer
export function layoutMessage(issues) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return '<layout_check>\nAn automatic check of your proposal found these layout problems:\n' +
    issues.map(i => '- ' + esc(i)).join('\n') +
    '\n</layout_check>\nFix them with edit_cells (update x / y / w / h or parent; nothing is applied yet). ' +
    'Do not add waypoints: the editor draws the edges around the shapes by itself. ' +
    'If a problem is intended (for example a label on top of a shape), leave it. Then answer again in one to three short sentences.';
}
