// More people and slow links: SCALE_USERS browsers (default 8, half of them
// behind a 150 ms delay proxy) plus SCALE_BOTS WebSocket bots that send
// presence and receive everything, editing at random for SCALE_MS.
// Runs on the second test server (port +2): its room limit is the default 50.
import { test, expect } from '@playwright/test';
import { WebSocket } from 'ws';
import { openUrl, closeAll, expectConverged } from './helpers.mjs';
import { startDelayProxy } from './delay-proxy.mjs';

const PORT = Number(process.env.TEST_PORT || 8090) + 2;
const PROXY_PORT = PORT + 1;
const BASE = `http://localhost:${PORT}`;
const SLOW_BASE = `http://localhost:${PROXY_PORT}`;
const USERS = Number(process.env.SCALE_USERS || 8);
const BOTS = Number(process.env.SCALE_BOTS || 30);
const DURATION_MS = Number(process.env.SCALE_MS || 20_000);
const DELAY_MS = 150;

test.setTimeout(15 * 60_000);

// Runs inside every editor: random edits at random intervals for `ms`.
function editLoop(ui, graph, { seed, ms }) {
  let s = seed;
  const rnd = n => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % n; };
  const end = Date.now() + ms;
  let count = 0;
  return new Promise(resolve => {
    (function step() {
      if (Date.now() > end) return resolve(count);
      try {
        const vertices = Object.values(graph.model.cells).filter(c => c.vertex && c.parent);
        const pick = () => vertices[rnd(vertices.length)];
        const p = graph.getDefaultParent();
        const op = vertices.length < 5 ? 0 : rnd(8);
        switch (op) {
          case 0: graph.insertVertex(p, null, 'v' + seed + '-' + count, rnd(1200), rnd(800), 80, 40); break;
          case 1: graph.moveCells([pick()], rnd(41) - 20, rnd(41) - 20); break;
          case 2: graph.model.setValue(pick(), 'L' + seed + '-' + count); break;
          case 3: graph.setCellStyles('fillColor', ['#f00', '#0f0', '#00f', '#ff0'][rnd(4)], [pick()]); break;
          case 4: graph.setCellStyles('strokeWidth', String(1 + rnd(4)), [pick()]); break;
          case 5: graph.insertEdge(p, null, '', pick(), pick()); break;
          case 6: if (vertices.length > 15) graph.removeCells([pick()]); break;
          case 7: { const v = pick(); graph.resizeCell(v, new mxRectangle(v.geometry.x, v.geometry.y, 60 + rnd(80), 30 + rnd(40))); break; }
        }
        count++;
      } catch (e) {
        window.__editErrors = (window.__editErrors || 0) + 1;
      }
      setTimeout(step, 200 + rnd(400));
    })();
  });
}

// Every editor records when a probe shape first appears.
async function installProbeWatch(u) {
  await u.frame.evaluate(() => {
    if (window.__probeSeen) return;
    window.__probeSeen = {};
    const model = window.__collab.ui.editor.graph.model;
    model.addListener(mxEvent.CHANGE, () => {
      for (const id in model.cells) {
        const v = model.cells[id].value;
        if (typeof v === 'string' && v.startsWith('probe-') && !window.__probeSeen[v]) window.__probeSeen[v] = Date.now();
      }
    });
  });
}

// User 0 adds `n` probe shapes one after another; returns delays per receiver.
async function measure(sender, receivers, tag, n) {
  for (const u of [sender, ...receivers]) await installProbeWatch(u);
  const delays = receivers.map(() => []);
  for (let i = 0; i < n; i++) {
    const label = `probe-${tag}-${i}`;
    const t0 = await sender.frame.evaluate(l => {
      const graph = window.__collab.ui.editor.graph;
      const t = Date.now();
      graph.insertVertex(graph.getDefaultParent(), null, l, 10 + (Date.now() % 500), 900, 60, 30);
      return t;
    }, label);
    for (let k = 0; k < receivers.length; k++) {
      await receivers[k].frame.waitForFunction(l => window.__probeSeen && window.__probeSeen[l], label, { timeout: 30_000, polling: 20 });
      delays[k].push((await receivers[k].frame.evaluate(l => window.__probeSeen[l], label)) - t0);
    }
    await sender.page.waitForTimeout(150);
  }
  return delays;
}

const stats = arr => {
  const a = [...arr].sort((x, y) => x - y);
  const q = p => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { median: q(0.5), p95: q(0.95), max: a[a.length - 1], n: a.length };
};

test(`${USERS} users (half on a ${DELAY_MS} ms link) and ${BOTS} bots edit together and converge`, async ({ browser, request }) => {
  const proxy = await startDelayProxy({ listenPort: PROXY_PORT, targetPort: PORT, delayMs: DELAY_MS, jitterMs: 30 });
  const users = [];
  const bots = [];
  try {
    const created = await (await request.post(BASE + '/api/rooms', { headers: { Origin: BASE } })).json();
    const { room, links } = created;
    const key = new URL(BASE + links.edit).searchParams.get('k');
    const slow = new Set();

    // ---- phase 1: two users on the fast link (baseline)
    users.push(await openUrl(browser, BASE + links.edit, 'u0'));
    users.push(await openUrl(browser, BASE + links.edit, 'u1'));
    const base = await measure(users[0], [users[1]], 'base', 8);
    console.log(`scale: 2 users, fast link: ${JSON.stringify(stats(base[0]))}`);

    // ---- phase 2: everyone joins; odd users go through the delay proxy
    for (let i = 2; i < USERS; i++) {
      const isSlow = i % 2 === 1;
      const u = await openUrl(browser, (isSlow ? SLOW_BASE : BASE) + links.edit, 'u' + i);
      if (isSlow) slow.add(u);
      users.push(u);
    }
    const dv = (await (await request.get(BASE + '/__test/state')).json()).drawio;
    for (let i = 0; i < BOTS; i++) {
      const ws = new WebSocket(`ws://localhost:${PORT}/rt?room=${room}&name=bot${i}&pv=4&dv=${encodeURIComponent(dv)}&k=${key}`,
        { headers: { Origin: BASE } });
      const bot = { ws, lastSeq: 0, open: false, closed: null, timer: null };
      ws.on('message', d => {
        const m = JSON.parse(d);
        if (m.t === 'welcome') bot.lastSeq = m.seq;
        if (m.t === 'op') bot.lastSeq = Math.max(bot.lastSeq, m.seq);
      });
      ws.on('close', code => { bot.closed = code; clearInterval(bot.timer); });
      ws.on('error', () => {});
      // the Host must match the Origin (CSWSH check), so connect to localhost
      await new Promise((resolve, reject) => {
        ws.on('open', resolve);
        ws.on('unexpected-response', (req, res) => reject(new Error('bot refused: HTTP ' + res.statusCode)));
        setTimeout(() => reject(new Error('bot connect timeout')), 10_000);
      });
      bot.open = true;
      // presence traffic like a person moving the mouse: ~10 messages/s
      let n = 0;
      bot.timer = setInterval(() => {
        if (ws.readyState !== 1) return;
        n++;
        ws.send(JSON.stringify({ t: 'cursor', page: 'page-1', x: (n * 7 + i * 31) % 1200, y: (n * 3 + i * 17) % 800 }));
        if (n % 10 === 0) ws.send(JSON.stringify({ t: 'view', page: 'page-1', x: i * 10, y: 0, w: 1200, h: 700 }));
        if (n % 25 === 0) ws.send(JSON.stringify({ t: 'sel', page: 'page-1', ids: [] }));
      }, 100);
      bots.push(bot);
    }
    await expect.poll(() => users[0].frame.evaluate(() => window.__collab.peers.length)).toBe(USERS + BOTS);

    const fastRx = users.slice(1).filter(u => !slow.has(u));
    const slowRx = users.filter(u => slow.has(u));
    const busy = await measure(users[0], [...fastRx, ...slowRx], 'busy', 8);
    const fastDelays = busy.slice(0, fastRx.length).flat();
    const slowDelays = busy.slice(fastRx.length).flat();
    console.log(`scale: ${USERS} users + ${BOTS} bots, idle: fast ${JSON.stringify(stats(fastDelays))}, slow ${JSON.stringify(stats(slowDelays))}`);

    // ---- phase 3: everybody edits at random at the same time
    const t0 = Date.now();
    const counts = await Promise.all(users.map((u, i) => u.frame.evaluate(([src, a]) => {
      const ui = window.__collab.ui;
      // eslint-disable-next-line no-new-func
      return new Function('ui', 'graph', 'arg', 'return (' + src + ')(ui, graph, arg)')(ui, ui.editor.graph, a);
    }, [editLoop.toString(), { seed: 1000 + i * 7919, ms: DURATION_MS }])));
    const edits = counts.reduce((a, b) => a + b, 0);

    // ---- phase 4: everyone must end up with exactly the same diagram
    const doc = await expectConverged(users, 120_000);
    const convergeMs = Date.now() - t0 - DURATION_MS;
    const st = await (await request.get(`${BASE}/__test/state?room=${room}`)).json();
    const cells = JSON.parse(doc).pages.reduce((a, p) => a + p.cells.length, 0);
    console.log(`scale: ${edits} edits in ${DURATION_MS / 1000}s by ${USERS} users -> ${st.seq} ops, ${cells} cells, ` +
      `converged ${convergeMs} ms after the last edit, mismatches=${st.mismatches}, invalid=${st.invalid}`);

    // and editing still feels the same afterwards
    const after = await measure(users[0], [...fastRx, ...slowRx], 'after', 5);
    console.log(`scale: after the burst: fast ${JSON.stringify(stats(after.slice(0, fastRx.length).flat()))}, ` +
      `slow ${JSON.stringify(stats(after.slice(fastRx.length).flat()))}`);

    // nobody hit an error, needed a resync or was cut off
    for (const u of users) {
      expect(u.errors, u.name + ' page errors').toEqual([]);
      const info = await u.frame.evaluate(() => ({ resyncs: window.__collab.resyncs || 0, editErrors: window.__editErrors || 0,
        pageRootErrors: window.__collab.pageRootErrors || 0, missed: window.__collab.missed || 0, shadowErrors: window.__collab.shadowErrors || 0 }));
      expect(info, u.name).toEqual({ resyncs: 0, editErrors: 0, pageRootErrors: 0, missed: 0, shadowErrors: 0 });
    }
    expect(st.mismatches).toBe(0);
    expect(st.invalid).toBe(0);
    // every bot is still connected and has received every op
    const finalSeq = (await (await request.get(`${BASE}/__test/state?room=${room}`)).json()).seq;
    await expect.poll(() => bots.filter(b => b.lastSeq === finalSeq && b.closed === null).length).toBe(BOTS);
    // the slow link really was slower (the proxy works) but still converged
    expect(stats(slowDelays).median).toBeGreaterThan(stats(fastDelays).median + DELAY_MS);
  } finally {
    for (const b of bots) { clearInterval(b.timer); b.ws.close(); }
    await closeAll(users);
    await proxy.close();
  }
});
