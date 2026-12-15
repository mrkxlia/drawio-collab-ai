// Features added on top of the PoC: file attributes, style merge, changes lost
// to a concurrent delete, crash recovery from the op log, version history,
// session expiry, idle tabs and following another user.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, expectConverged, insertVertex, setLabel, getLabel,
  inGraph, cellCount, testHook, canonical, holdSends } from './helpers.mjs';

const styleOf = (u, id) => inGraph(u, (ui, graph, i) => graph.model.getStyle(graph.model.getCell(i)), id);

test('file variables and page groups are synced (also to late joiners)', async ({ browser }) => {
  const room = uniqueRoom('vars');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  // what Edit > Edit Data on the file does (Dialogs.js): set the attribute, then fileChanged()
  await inGraph(A, ui => {
    ui.fileNode.setAttribute('vars', JSON.stringify({ env: 'prod', region: 'ap-northeast-1' }));
    ui.updateFileVars();
    ui.getCurrentFile().fileChanged();
  });
  await expect.poll(() => inGraph(B, ui => ui.fileNode.getAttribute('vars')))
    .toBe(JSON.stringify({ env: 'prod', region: 'ap-northeast-1' }));
  await inGraph(B, ui => ui.setPageGroupsEnabled(true));
  await expect.poll(() => inGraph(A, ui => ui.isPageGroupsEnabled())).toBe(true);
  const doc = await expectConverged([A, B]);
  expect(JSON.parse(doc).attrs).toEqual({ vars: JSON.stringify({ env: 'prod', region: 'ap-northeast-1' }), pageGroups: '1' });

  // a label that uses the variable shows the value for the other user
  const id = await inGraph(A, (ui, graph) => {
    const obj = mxUtils.createXmlDocument().createElement('object');
    obj.setAttribute('label', 'env=%env%');
    obj.setAttribute('placeholders', '1');
    return graph.insertVertex(graph.getDefaultParent(), null, obj, 20, 20, 120, 40).id;
  });
  await expect.poll(() => inGraph(B, (ui, graph, i) => graph.getLabel(graph.model.getCell(i)), id)).toContain('prod');

  // a user joining later gets them from the snapshot or the ops
  const C = await openUser(browser, room, 'carol');
  await expect.poll(() => canonical(C)).toBe(await expectConverged([A, B]));
  // removing them is synced too
  await inGraph(C, ui => { ui.fileNode.removeAttribute('vars'); ui.getCurrentFile().fileChanged(); });
  await expect.poll(() => inGraph(A, ui => ui.fileNode.getAttribute('vars'))).toBe(null);
  await expectConverged([A, B, C]);
  await closeAll([A, B, C]);
});

test('style merge: different keys changed at the same time are both kept', async ({ browser }) => {
  const room = uniqueRoom('stylemerge');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const id = await insertVertex(A, 'S', 40, 40, 'rounded=1;whiteSpace=wrap;html=1;');
  await expectConverged([A, B]);

  // both change the style before seeing each other's change
  await holdSends(A, true);
  await holdSends(B, true);
  await inGraph(A, (ui, graph, i) => graph.setCellStyles('fillColor', '#ff0000', [graph.model.getCell(i)]), id);
  await inGraph(B, (ui, graph, i) => {
    graph.setCellStyles('strokeWidth', '4', [graph.model.getCell(i)]);
    graph.setCellStyles('rounded', null, [graph.model.getCell(i)]);
  }, id);
  await A.frame.evaluate(() => window.__collab.flush());
  await B.frame.evaluate(() => window.__collab.flush());
  await holdSends(A, false);
  await holdSends(B, false);
  await expectConverged([A, B]);
  const style = await styleOf(A, id);
  expect(style).toContain('fillColor=#ff0000');
  expect(style).toContain('strokeWidth=4');
  expect(style).not.toContain('rounded=1');
  expect(style).toContain('whiteSpace=wrap');

  // the same key at the same time: one value wins, everyone agrees
  await holdSends(A, true);
  await holdSends(B, true);
  await inGraph(A, (ui, graph, i) => graph.setCellStyles('fillColor', '#00ff00', [graph.model.getCell(i)]), id);
  await inGraph(B, (ui, graph, i) => graph.setCellStyles('fillColor', '#0000ff', [graph.model.getCell(i)]), id);
  await A.frame.evaluate(() => window.__collab.flush());
  await B.frame.evaluate(() => window.__collab.flush());
  await holdSends(A, false);
  await holdSends(B, false);
  await expectConverged([A, B]);
  expect(await styleOf(A, id)).toMatch(/fillColor=#(00ff00|0000ff)/);
  expect(await styleOf(A, id)).toContain('strokeWidth=4');
  await closeAll([A, B]);
});

test('style merge function', async ({ browser }) => {
  const A = await openUser(browser, uniqueRoom('mergefn'), 'alice');
  const r = await A.frame.evaluate(() => {
    const m = window.__collab.mergeStyle;
    return [
      m('a=1;b=2;', 'a=9;b=2;', 'a=1;b=2;c=3;'),       // mine changes a, theirs added c
      m('text;a=1;', 'text;', 'text;a=1;b=2;'),        // mine removed a
      m('a=1;', 'a=1;', 'a=2;'),                        // mine unchanged
      m('a=1;', 'a=2;', 'a=1;'),                        // theirs unchanged
      m(null, 'a=1;', 'b=2;'),                          // no style before
      m('a=1;', null, 'a=1;b=2;'),                      // mine removed the whole style
    ];
  });
  expect(r).toEqual(['a=9;b=2;c=3;', 'text;b=2;', 'a=2;', 'a=2;', 'b=2;a=1;', 'b=2;']);
  await closeAll([A]);
});

test('a change lost to a concurrent delete is reported and can be restored', async ({ browser }) => {
  const room = uniqueRoom('lost');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const x = await insertVertex(A, 'X', 40, 40);
  const vpc = await inGraph(A, (ui, graph) => graph.insertVertex(graph.getDefaultParent(), null, 'VPC', 300, 100, 300, 200,
    'container=1;collapsible=0;fillColor=none;').id);
  await expectConverged([A, B]);

  // B edits X and adds a shape into the VPC; its messages are slow, and
  // meanwhile A deletes both
  await holdSends(B, true);
  await setLabel(B, x, 'edited by bob');
  const child = await inGraph(B, (ui, graph, id) =>
    graph.insertVertex(graph.model.getCell(id), null, 'EC2', 50, 60, 80, 40).id, vpc);
  await B.frame.evaluate(() => window.__collab.flush());
  await inGraph(A, (ui, graph, ids) => graph.removeCells(ids.map(i => graph.model.getCell(i))), [x, vpc]);

  // B is told, with an action to undo the loss
  const toast = B.page.locator('.toast', { hasText: '失われました' });
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('2 個');
  await holdSends(B, false);
  await expectConverged([A, B]);
  expect(await cellCount(A)).toBe(0);

  await toast.getByRole('button', { name: '元に戻す' }).click();
  await expect.poll(() => getLabel(A, x)).toBe('edited by bob');
  await expect.poll(() => getLabel(A, child)).toBe('EC2');
  // the child keeps its absolute position although its container is gone
  const geo = await inGraph(A, (ui, graph, i) => {
    const c = graph.model.getCell(i);
    return { x: c.geometry.x, y: c.geometry.y, parent: c.parent.id };
  }, child);
  expect(geo).toEqual({ x: 350, y: 160, parent: '1' });
  await expectConverged([A, B]);
  for (const u of [A, B]) expect(u.errors).toEqual([]);
  await closeAll([A, B]);
});

test('edits survive a server crash before any snapshot was saved (op log)', async ({ browser, request }) => {
  const room = uniqueRoom('crash');
  await testHook(request, `/__test/nosnap?room=${room}`);
  const A = await openUser(browser, room, 'alice');
  for (let i = 0; i < 3; i++) await insertVertex(A, 'logged' + i, i * 130, 60);
  await setLabel(A, await insertVertex(A, 'tmp', 40, 200), 'renamed');
  const doc = await expectConverged([A]);
  expect((await testHook(request, `/__test/state?room=${room}`)).snapshotSeq).toBe(0);
  const seq = (await testHook(request, `/__test/state?room=${room}`)).seq;

  await testHook(request, '/__test/kill'); // crash: nothing is saved
  // A reconnects on its own and catches up from the recovered op log
  await A.frame.waitForFunction(() => window.__collab.state === 'online', null, { timeout: 30_000 });
  const B = await openUser(browser, room, 'bob');
  await expect.poll(() => canonical(B)).toBe(doc);
  expect((await testHook(request, `/__test/state?room=${room}`)).seq).toBe(seq);
  await insertVertex(B, 'after crash', 400, 300);
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('version history: named versions, automatic versions, restore and undo', async ({ browser, request }) => {
  const room = uniqueRoom('history');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const first = await insertVertex(A, 'v1 shape', 40, 40);
  const v1 = await expectConverged([A, B]);

  await A.page.getByRole('button', { name: '履歴' }).click();
  await A.page.locator('#versionLabel').fill('レビュー前');
  await A.page.getByRole('button', { name: '今の状態を保存' }).click();
  await expect(A.page.locator('.toast', { hasText: 'レビュー前' })).toBeVisible();
  await expect(A.page.locator('#versions li .label')).toContainText(['レビュー前']);

  // more edits; automatic versions appear (HISTORY_INTERVAL_SEC=1 in tests)
  await setLabel(B, first, 'changed');
  await insertVertex(B, 'v2 shape', 300, 40);
  await expectConverged([A, B]);
  await expect.poll(async () => (await request.get(`/api/rooms/${room}/history`).then(r => r.json()))
    .versions.filter(v => !v.label).length, { timeout: 15_000 }).toBeGreaterThan(0);

  // download of a version is a .drawio file
  const named = (await request.get(`/api/rooms/${room}/history`).then(r => r.json())).versions.find(v => v.label);
  const file = await request.get(`/api/rooms/${room}/history/${named.id}`);
  expect(file.headers()['content-disposition']).toContain('.drawio');
  expect(await file.text()).toContain('v1 shape');
  expect((await request.get(`/api/rooms/${room}/history/../../etc`)).status()).toBe(404);

  // restore: everyone sees the old state
  await A.page.locator('#versions li', { hasText: 'レビュー前' }).getByRole('button', { name: 'この版に戻す' }).click();
  await expect.poll(() => cellCount(B)).toBe(1);
  await expect.poll(() => getLabel(B, first)).toBe('v1 shape');
  expect(await expectConverged([A, B])).toBe(v1);

  // and it is one undoable step
  await inGraph(A, ui => ui.actions.get('undo').funct());
  await expect.poll(() => cellCount(B)).toBe(2);
  await expect.poll(() => getLabel(B, first)).toBe('changed');
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('an expired login session is shown, and the tab recovers after login', async ({ browser, request }) => {
  const room = uniqueRoom('expired');
  const A = await openUser(browser, room, 'alice');
  await testHook(request, '/__test/deny?ms=8000');
  await testHook(request, `/__test/drop?room=${room}&ms=0`);
  await expect(A.page.locator('#state')).toHaveAttribute('data-s', 'unauthorized', { timeout: 15_000 });
  await expect(A.page.locator('#state')).toContainText('ログインの有効期限');
  await expect(A.page.locator('#state')).toHaveAttribute('data-s', 'online', { timeout: 20_000 });
  await closeAll([A]);
});

// REVIEW.md B9 (measured on AWS 2026-12-15): behind ALB + Cognito an expired
// login turns an AI request into a redirect to the sign-in page (fetch fails)
test('an AI request after the login expired says so (redirect or 401); the request stays', async ({ browser, request }) => {
  const A = await openUser(browser, uniqueRoom('expired-ai'), 'alice');
  await A.page.click('#aiBtn');
  for (const how of ['redirect=1', 'redirect=0']) {
    await testHook(request, `/__test/deny?ms=6000&${how}`);
    await A.page.fill('#aiInput', '構成図を描いて');
    await A.page.press('#aiInput', 'Control+Enter');
    await expect(A.page.locator('#toasts')).toContainText('ログインの有効期限が切れました', { timeout: 10_000 });
    await expect(A.page.locator('#aiInput')).toHaveValue('構成図を描いて');
    await A.page.evaluate(() => document.getElementById('toasts').replaceChildren());
    await testHook(request, '/__test/deny?ms=0');
  }
  await closeAll([A]);
});

test('an unused tab disconnects and catches up when used again', async ({ browser, request }) => {
  const room = uniqueRoom('idle');
  const A = await openUser(browser, room, 'alice');
  // B's tab gives up its connection after 2 s without input
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`/r/${room}?name=bob&collabIdle=2`);
  const frame = await (await page.waitForSelector('iframe#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.state === 'online', null, { timeout: 60_000 });
  await expect(page.locator('#state')).toHaveAttribute('data-s', 'idle', { timeout: 15_000 });
  await expect.poll(async () => (await testHook(request, `/__test/state?room=${room}`)).clients).toBe(1);

  await insertVertex(A, 'while bob was away', 40, 40);
  await page.mouse.move(600, 400);
  await page.mouse.move(620, 420);
  await expect(page.locator('#state')).toHaveAttribute('data-s', 'online', { timeout: 15_000 });
  const B = { name: 'bob', context: ctx, page, frame, errors: [] };
  await expectConverged([A, B]);
  await closeAll([A, B]);
});

test('following another user shows what they look at, across pages', async ({ browser }) => {
  const room = uniqueRoom('follow');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await insertVertex(B, 'far away', 2000, 1500);
  await inGraph(B, ui => ui.insertPage());
  await expectConverged([A, B]);

  await A.page.locator('#peers button.peer', { hasText: 'bob' }).click();
  await expect(A.page.locator('#peers .peer.following')).toHaveText('bob');

  // B goes to page 1, zooms and scrolls to the far shape
  await inGraph(B, (ui, graph) => {
    ui.selectPage(ui.pages[0]);
    graph.zoomTo(1.5);
    graph.scrollCellToVisible(graph.model.getCell(Object.keys(graph.model.cells).find(k => graph.model.cells[k].value === 'far away')), true);
  });
  const center = u => inGraph(u, (ui, graph) => {
    const s = graph.view.scale, t = graph.view.translate, c = graph.container;
    return { page: ui.currentPage.getId(), x: (c.scrollLeft + c.clientWidth / 2) / s - t.x,
      y: (c.scrollTop + c.clientHeight / 2) / s - t.y, s };
  });
  await expect.poll(async () => {
    const [a, b] = [await center(A), await center(B)];
    return a.page === b.page && Math.abs(a.x - b.x) < 60 && Math.abs(a.y - b.y) < 60;
  }, { timeout: 10_000 }).toBe(true);

  // B switches to page 2: A follows
  await inGraph(B, ui => ui.selectPage(ui.pages[1]));
  await expect.poll(async () => (await center(A)).page).toBe((await center(B)).page);

  // A scrolls with the wheel: following stops
  const box = await A.page.locator('iframe#editor').boundingBox();
  await A.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await A.page.mouse.wheel(0, 300);
  await expect(A.page.locator('#peers .peer.following')).toHaveCount(0);
  await closeAll([A, B]);
});

test('automatic versions are not repeated when nothing changed (room empties, server restarts)', async () => {
  const { History } = await import('../../server/persist.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const dir = await mkdtemp((await import('node:os')).tmpdir() + '/hist-');
  try {
    const h = new History(dir, { HISTORY_INTERVAL_SEC: '0' });
    expect(await h.maybeAuto('r1', 3, '<x/>', true)).not.toBeNull();
    expect(await h.maybeAuto('r1', 3, '<x/>', true)).toBeNull();   // room emptied again
    const restarted = new History(dir, { HISTORY_INTERVAL_SEC: '0' });
    expect(await restarted.maybeAuto('r1', 3, '<x/>', true)).toBeNull(); // shutdown/restart
    expect(await restarted.maybeAuto('r1', 4, '<y/>', true)).not.toBeNull();
    expect((await restarted.list('r1')).map(v => v.seq)).toEqual([4, 3]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a .drawio file from this computer replaces the diagram for everybody; the state before is kept as a version', async ({ browser, request }) => {
  const room = uniqueRoom('open-file');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  await insertVertex(A, 'old', 40, 40);
  await expect.poll(() => cellCount(B)).toBe(1);
  const xml = '<mxfile><diagram id="p1" name="Network"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    '<mxCell id="f1" value="from-file" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="10" y="10" width="80" height="40" as="geometry"/></mxCell>' +
    '<mxCell id="f2" value="second" vertex="1" parent="1"><mxGeometry x="200" y="10" width="80" height="40" as="geometry"/></mxCell>' +
    '</root></mxGraphModel></diagram></mxfile>';
  A.page.once('dialog', d => d.accept());
  await A.page.setInputFiles('#openFileInput', { name: 'network.drawio', mimeType: 'application/xml', buffer: Buffer.from(xml) });
  await expect(A.page.locator('#toasts')).toContainText('「network.drawio」を開きました');
  const labels = u => inGraph(u, (ui, graph) => Object.values(graph.model.cells).filter(c => c.vertex).map(c => c.value).sort());
  await expect.poll(() => labels(B)).toEqual(['from-file', 'second']);
  await expectConverged([A, B]);
  await expect.poll(async () => (await (await request.get(`/api/rooms/${room}/history`)).json()).versions
    .some(v => v.label && v.label.includes('ファイルを開く前'))).toBe(true);
  // not a draw.io file: refused
  await A.page.setInputFiles('#openFileInput', { name: 'notes.xml', mimeType: 'application/xml', buffer: Buffer.from('<notes/>') });
  await expect(A.page.locator('#toasts')).toContainText('draw.io のファイルではありません（notes.xml）');
  // viewers do not get the button
  const V = await openUser(browser, room, 'viewer', { view: true });
  await expect(V.page.locator('#openFile')).toBeHidden();
  await closeAll([A, B, V]);
});
