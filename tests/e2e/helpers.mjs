import { expect } from '@playwright/test';

let roomCounter = 0;
export function uniqueRoom(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${++roomCounter}`;
}

// Each user = separate browser context (separate cookies/storage, like separate people).
export async function openUser(browser, room, name, { view = false, waitOnline = true, init = null } = {}) {
  const context = await browser.newContext();
  if (init) await context.addInitScript(init); // runs in every frame, the draw.io frame too
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`/r/${room}?name=${encodeURIComponent(name)}${view ? '&view=1' : ''}`);
  const frame = await (await page.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.ui, null, { timeout: 60_000 });
  if (waitOnline) {
    await frame.waitForFunction(() => window.__collab.state === 'online', null, { timeout: 60_000 });
  }
  return { name, context, page, frame, errors };
}

// Opens an arbitrary room URL (e.g. a capability link with ?k=...).
export async function openUrl(browser, url, name, { waitOnline = true } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const u = new URL(url); // absolute URL
  u.searchParams.set('name', name);
  await page.goto(u.href);
  const frame = await (await page.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.ui, null, { timeout: 60_000 });
  if (waitOnline) {
    await frame.waitForFunction(() => window.__collab.state === 'online', null, { timeout: 60_000 });
  }
  return { name, context, page, frame, errors };
}

// Holds back everything the user's browser sends over the WebSocket (as if
// its messages were slow), until released. Receiving still works.
export function holdSends(u, on) {
  return u.frame.evaluate(hold => {
    if (!window.__holdInstalled) {
      window.__holdInstalled = true;
      window.__held = [];
      const orig = WebSocket.prototype.send;
      WebSocket.prototype.__origSend = orig;
      WebSocket.prototype.send = function (d) {
        if (window.__holding) window.__held.push([this, d]); else orig.call(this, d);
      };
    }
    window.__holding = hold;
    if (!hold) window.__held.splice(0).forEach(([ws, d]) => { if (ws.readyState === 1) ws.__origSend(d); });
  }, on);
}

export async function closeAll(users) {
  for (const u of users) await u.context.close();
}

export const canonical = u => u.frame.evaluate(() => window.__collab.canonical());

export async function cellCount(u) {
  return u.frame.evaluate(() => {
    const m = window.__collab.ui.editor.graph.model;
    return Object.keys(m.cells).length - 2; // minus root and default layer
  });
}

// Waits until every user has flushed local edits, has no unacknowledged op and
// shows exactly the same document.
export async function expectConverged(users, timeout = 20_000) {
  let states = [];
  try {
    await expect.poll(async () => {
      states = await Promise.all(users.map(u => u.frame.evaluate(() => {
        window.__collab.flush();
        return { c: window.__collab.canonical(), p: window.__collab.pending,
          s: window.__collab.state, seq: window.__collab.seq };
      })));
      const allIdle = states.every(s => s.p === 0 && s.s === 'online');
      const same = states.every(s => s.c === states[0].c);
      return allIdle && same;
    }, { timeout, intervals: [200, 300, 500] }).toBe(true);
  } catch (e) {
    // Print what differs, to make failures diagnosable.
    const docs = states.map(s => JSON.parse(s.c).pages);
    users.forEach((u, i) => {
      const s = states[i];
      console.log(`[${u.name}] state=${s.s} pending=${s.p} seq=${s.seq} pages=${docs[i].map(p => p.id + ':' + p.cells.length).join(',')}`);
    });
    const index = d => new Map(d.flatMap(p => p.cells.map(c => [p.id + '/' + c[0], JSON.stringify(c)])));
    const base = index(docs[0]);
    docs.slice(1).forEach((d, k) => {
      const other = index(d);
      for (const [key, v] of base) if (other.get(key) !== v) console.log(`  diff ${users[0].name} vs ${users[k + 1].name} ${key}: ${v} <> ${other.get(key)}`);
      for (const [key, v] of other) if (!base.has(key)) console.log(`  only in ${users[k + 1].name} ${key}: ${v}`);
    });
    throw e;
  }
  return canonical(users[0]);
}

// Runs code inside the draw.io iframe with `graph` and `ui` in scope.
export function inGraph(u, fn, arg) {
  return u.frame.evaluate(([src, a]) => {
    const ui = window.__collab.ui;
    const graph = ui.editor.graph;
    // eslint-disable-next-line no-new-func
    return new Function('ui', 'graph', 'arg', 'return (' + src + ')(ui, graph, arg)')(ui, graph, a);
  }, [fn.toString(), arg]);
}

export function insertVertex(u, label, x, y, style = null) {
  return inGraph(u, (ui, graph, a) => {
    const v = graph.insertVertex(graph.getDefaultParent(), null, a.label, a.x, a.y, 120, 60, a.style);
    return v.id;
  }, { label, x, y, style });
}

export function setLabel(u, id, label) {
  return inGraph(u, (ui, graph, a) => {
    graph.model.setValue(graph.model.getCell(a.id), a.label);
  }, { id, label });
}

export function getLabel(u, id) {
  return inGraph(u, (ui, graph, a) => {
    const c = graph.model.getCell(a.id);
    return c ? graph.convertValueToString(c) : null;
  }, { id });
}

export function getGeometry(u, id) {
  return inGraph(u, (ui, graph, a) => {
    const c = graph.model.getCell(a.id);
    return c && c.geometry ? { x: c.geometry.x, y: c.geometry.y } : null;
  }, { id });
}

// Center of a cell in page (viewport) coordinates, for real mouse interaction.
export async function cellCenter(u, id) {
  const box = await u.page.locator('iframe#editor').boundingBox();
  const inner = await inGraph(u, (ui, graph, a) => {
    const state = graph.view.getState(graph.model.getCell(a.id));
    const r = graph.container.getBoundingClientRect();
    return { x: r.left + state.getCenterX() - graph.container.scrollLeft,
      y: r.top + state.getCenterY() - graph.container.scrollTop };
  }, { id });
  return { x: box.x + inner.x, y: box.y + inner.y };
}

export async function canvasPoint(u, fx = 0.6, fy = 0.6) {
  const box = await u.page.locator('iframe#editor').boundingBox();
  const r = await u.frame.evaluate(() => {
    const c = window.__collab.ui.editor.graph.container.getBoundingClientRect();
    return { x: c.left, y: c.top, w: c.width, h: c.height };
  });
  return { x: box.x + r.x + r.w * fx, y: box.y + r.y + r.h * fy };
}

export async function testHook(request, path) {
  const res = await request.get(path);
  expect(res.ok()).toBeTruthy();
  return res.headers()['content-type']?.includes('json') ? res.json() : res.text();
}
