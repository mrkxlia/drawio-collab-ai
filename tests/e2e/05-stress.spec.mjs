// Random edits from three users for a while, then everyone must agree.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, inGraph, cellCount, testHook } from './helpers.mjs';

const DURATION_MS = Number(process.env.STRESS_MS || 10_000);

function randomEdit(ui, graph, seed) {
  let s = seed;
  const rnd = n => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % n; };
  const vertices = Object.values(graph.model.cells).filter(c => c.vertex);
  const pick = () => vertices[rnd(vertices.length)];
  const op = vertices.length < 3 ? 0 : rnd(6);
  const p = graph.getDefaultParent();
  switch (op) {
    case 0: graph.insertVertex(p, null, 'v' + seed, rnd(800), rnd(500), 80, 40); break;
    case 1: graph.moveCells([pick()], rnd(41) - 20, rnd(41) - 20); break;
    case 2: graph.model.setValue(pick(), 'L' + seed); break;
    case 3: graph.setCellStyles('fillColor', ['#f00', '#0f0', '#00f', '#ff0'][rnd(4)], [pick()]); break;
    case 4: graph.insertEdge(p, null, '', pick(), pick()); break;
    case 5: if (vertices.length > 8) graph.removeCells([pick()]); break;
  }
}

test(`three users make random edits for ${DURATION_MS / 1000}s and converge`, async ({ browser, request }) => {
  const room = uniqueRoom('stress');
  const users = await Promise.all(['alice', 'bob', 'carol'].map(n => openUser(browser, room, n)));
  const end = Date.now() + DURATION_MS;
  let ops = 0;

  await Promise.all(users.map(async (u, i) => {
    let seed = (i + 1) * 7919;
    while (Date.now() < end) {
      await inGraph(u, randomEdit, seed++);
      ops++;
      await u.page.waitForTimeout(20 + (seed % 60));
    }
  }));

  await expectConverged(users, 60_000);
  const n = await cellCount(users[0]);
  console.log(`stress: ${ops} edits, ${n} cells at the end`);
  expect(n).toBeGreaterThan(0);
  for (const u of users) expect(u.errors).toEqual([]);
  // the state hashes reported by the clients never disagreed
  await users[0].page.waitForTimeout(1500);
  expect((await testHook(request, `/__test/state?room=${room}`)).mismatches).toBe(0);
  for (const u of users) expect(await u.frame.evaluate(() => window.__collab.resyncs || 0)).toBe(0);
  // the quick way (changed cells only) was used and missed nothing
  for (const u of users) {
    const c = await u.frame.evaluate(() => { const a = window.__collab; return { direct: a.direct || 0, renders: a.renders, missed: a.missed || 0, shadowErrors: a.shadowErrors || 0, copies: a.shadowCopies || 0 }; });
    console.log(`stress ${u.name}: ${JSON.stringify(c)}`);
    expect(c.direct).toBeGreaterThan(0);
    expect({ missed: c.missed, shadowErrors: c.shadowErrors }).toEqual({ missed: 0, shadowErrors: 0 });
  }
  // no op storm: once idle, nobody keeps sending (reactive changes settle)
  const seq1 = (await testHook(request, `/__test/state?room=${room}`)).seq;
  await users[0].page.waitForTimeout(3000);
  expect((await testHook(request, `/__test/state?room=${room}`)).seq).toBe(seq1);
  await closeAll(users);
});
