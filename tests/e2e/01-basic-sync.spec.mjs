// Edits made through the real UI (mouse/keyboard) show up for other users.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, cellCount, expectConverged, cellCenter,
  canvasPoint, getGeometry, getLabel, inGraph } from './helpers.mjs';

test('shape added from the sidebar appears for the other users', async ({ browser }) => {
  const room = uniqueRoom('basic');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const C = await openUser(browser, room, 'carol');

  // click the first shape of the "General" palette (rectangle)
  await A.frame.locator('.geSidebarContainer a.geItem').first().click();
  await expect.poll(() => cellCount(A)).toBe(1);
  await expect.poll(() => cellCount(B)).toBe(1);
  await expect.poll(() => cellCount(C)).toBe(1);
  await expectConverged([A, B, C]);
  await closeAll([A, B, C]);
});

test('label typed and shape dragged by one user are seen by the others', async ({ browser }) => {
  const room = uniqueRoom('basic');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');

  await A.frame.locator('.geSidebarContainer a.geItem').first().click();
  await expect.poll(() => cellCount(B)).toBe(1);
  // the sidebar re-selects the new shape asynchronously after inserting it
  await expect.poll(() => inGraph(A, (ui, graph) => graph.getSelectionCount())).toBe(1);
  const id = await inGraph(A, (ui, graph) => graph.getSelectionCell().id);

  // type a label: typing with a selected shape starts the in-place editor
  await A.page.keyboard.type('Web Server');
  const empty = await canvasPoint(A, 0.9, 0.9);
  await A.page.mouse.click(empty.x, empty.y); // click on empty canvas ends editing
  await expect.poll(() => getLabel(B, id)).toBe('Web Server');

  // drag the shape 200px right, 100px down
  const before = await getGeometry(B, id);
  const c = await cellCenter(A, id);
  await A.page.mouse.move(c.x, c.y);
  await A.page.mouse.down();
  await A.page.mouse.move(c.x + 100, c.y + 50, { steps: 5 });
  await A.page.mouse.move(c.x + 200, c.y + 100, { steps: 5 });
  await A.page.mouse.up();
  await expect.poll(async () => {
    const g = await getGeometry(B, id);
    return g.x > before.x + 150 && g.y > before.y + 50;
  }).toBe(true);

  // delete with the keyboard
  await A.page.mouse.click(c.x + 200, c.y + 100);
  await A.page.keyboard.press('Delete');
  await expect.poll(() => cellCount(B)).toBe(0);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('pages: adding and renaming a page is synced', async ({ browser }) => {
  const room = uniqueRoom('pages');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');

  await inGraph(A, ui => { ui.insertPage(); });
  await expect.poll(() => inGraph(B, ui => ui.pages.length)).toBe(2);
  // same change the rename dialog executes
  await inGraph(A, ui => { ui.editor.graph.model.execute(new RenamePage(ui, ui.pages[1], 'Network')); });
  await expect.poll(() => inGraph(B, ui => ui.pages.map(p => p.getName()).join(','))).toBe('Page-1,Network');
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('AWS / Azure libraries are in the sidebar and their shapes sync', async ({ browser }) => {
  const room = uniqueRoom('cloud');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');

  const titles = await A.frame.locator('.geSidebarContainer .geTitle').allTextContents();
  const joined = titles.join(' | ');
  expect(joined).toMatch(/AWS/);
  expect(joined).toMatch(/Azure/);

  // an AWS EC2 icon and an Azure VM icon, connected by an edge
  const ids = await inGraph(A, (ui, graph) => {
    const p = graph.getDefaultParent();
    graph.model.beginUpdate();
    try {
      const ec2 = graph.insertVertex(p, null, 'EC2', 40, 40, 78, 78,
        'sketch=0;outlineConnect=0;fontColor=#232F3E;fillColor=#ED7100;strokeColor=#ffffff;dashed=0;' +
        'verticalLabelPosition=bottom;verticalAlign=top;align=center;html=1;fontSize=12;aspect=fixed;' +
        'shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.ec2;');
      const vm = graph.insertVertex(p, null, 'Azure VM', 300, 40, 69, 64,
        'image;aspect=fixed;html=1;points=[];align=center;fontSize=12;image=img/lib/azure2/compute/Virtual_Machine.svg;');
      const e = graph.insertEdge(p, null, 'VPN', ec2, vm);
      return [ec2.id, vm.id, e.id];
    } finally {
      graph.model.endUpdate();
    }
  });
  await expect.poll(() => cellCount(B)).toBe(3);
  // rendered on B (state + shape exist)
  const rendered = await inGraph(B, (ui, graph, a) =>
    a.every(id => { const s = graph.view.getState(graph.model.getCell(id)); return s && s.shape; }), ids);
  expect(rendered).toBe(true);
  await expectConverged([A, B]);
  await B.page.screenshot({ path: test.info().outputPath('cloud-shapes.png') });
  await closeAll([A, B]);
});

test('propagation latency A -> B (local server)', async ({ browser }) => {
  const room = uniqueRoom('latency');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const label = 'lat-' + i;
    await B.frame.evaluate(l => {
      window.__seen = new Promise(resolve => {
        const graph = window.__collab.ui.editor.graph;
        const check = () => {
          if (Object.values(graph.model.cells).some(c => c.value === l)) {
            graph.model.removeListener(check);
            resolve(performance.timeOrigin + performance.now());
          }
        };
        graph.model.addListener('change', check);
      });
    }, label);
    const t0 = await A.frame.evaluate(l => {
      const g = window.__collab.ui.editor.graph;
      g.insertVertex(g.getDefaultParent(), null, l, 10, 10, 40, 20);
      return performance.timeOrigin + performance.now();
    }, label);
    const t1 = await B.frame.evaluate(() => window.__seen);
    samples.push(t1 - t0);
  }
  samples.sort((a, b) => a - b);
  const median = samples[10], p95 = samples[18];
  console.log(`latency: median ${median.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (includes 30 ms batching)`);
  expect(median).toBeLessThan(500);
  await closeAll([A, B]);
});
