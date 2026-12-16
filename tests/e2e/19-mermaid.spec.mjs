// Mermaid to shapes (ADR 0029): the header's "Mermaid から図" and a Mermaid
// block pasted into the AI request box become editable draw.io shapes with
// draw.io's own converter, synced to everybody, undone with one Ctrl+Z.
import { test, expect } from '@playwright/test';
import { uniqueRoom, openUser, closeAll, cellCount, expectConverged } from './helpers.mjs';

const SUMMARY = [
  '## 会議のまとめ（Copilot）',
  '- 利用者は ALB を通って 2 台の EC2 に入る',
  '',
  '```mermaid',
  'flowchart LR',
  '  user[利用者] --> alb[ALB]',
  '  alb --> ec2a[EC2 a]',
  '  alb --> ec2c[EC2 c]',
  '  ec2a --> rds[(RDS)]',
  '  ec2c --> rds',
  '```',
  '',
  '次回までに見積もりを出す',
].join('\n');

// the labels of the shapes on the page (Mermaid's converter puts them in the value or a label attribute)
const labels = u => u.frame.evaluate(() => {
  const m = window.__collab.ui.editor.graph.model;
  const out = [];
  for (const id in m.cells) {
    const c = m.cells[id];
    if (!c.vertex) continue;
    const v = c.value;
    const s = v && typeof v === 'object' ? (v.getAttribute('label') || '') : String(v || '');
    if (s) out.push(s.replace(/<[^>]*>/g, ''));
  }
  return out;
});

test('Mermaid from the header dialog becomes shapes for everybody, one Ctrl+Z undoes it', async ({ browser }) => {
  const room = uniqueRoom('mermaid');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  const V = await openUser(browser, room, 'viewer', { view: true });
  await expect(V.page.locator('#mermaidBtn')).toBeHidden();

  await A.page.click('#mermaidBtn');
  await expect(A.page.locator('#mermaidDialog')).toBeVisible();
  await expect(A.page.locator('#mermaidInsert')).toBeDisabled();
  await A.page.fill('#mermaidText', 'ただの文章です');
  await expect(A.page.locator('#mermaidFound')).toContainText('見つかりません');
  await A.page.fill('#mermaidText', SUMMARY);
  await expect(A.page.locator('#mermaidFound')).toContainText('1 つ見つかりました');
  await A.page.click('#mermaidInsert');
  await expect(A.page.locator('#mermaidDialog')).toBeHidden({ timeout: 30_000 });
  await expect(A.page.locator('#toasts')).toContainText('Mermaid から図を 1 つ置きました');

  await expectConverged([A, B, V]);
  for (const u of [A, B]) {
    const l = await labels(u);
    for (const want of ['利用者', 'ALB', 'EC2 a', 'EC2 c', 'RDS']) expect(l.some(s => s.includes(want)), `${u.name}: ${want}`).toBe(true);
  }
  expect(await cellCount(B)).toBeGreaterThan(5);

  // one undo takes it all away, for everybody
  await A.frame.evaluate(() => window.__collab.ui.actions.get('undo').funct());
  await expectConverged([A, B, V]);
  expect(await cellCount(B)).toBe(0);
  expect([...A.errors, ...B.errors, ...V.errors]).toEqual([]);
  await closeAll([A, B, V]);
});

test('a Mermaid block pasted into the AI request box can be drawn without the AI', async ({ browser }) => {
  const room = uniqueRoom('mermaid-ai');
  const A = await openUser(browser, room, 'alice');
  const B = await openUser(browser, room, 'bob');
  if (await A.page.locator('#ai').isHidden()) await A.page.click('#aiBtn');
  await A.page.locator('#aiInput').focus();
  await A.page.evaluate(t => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    document.getElementById('aiInput').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, SUMMARY);
  const offer = A.page.locator('#toasts .toast', { hasText: 'Mermaid の図が 1 つあります' });
  await expect(offer).toBeVisible();
  await offer.getByRole('button', { name: 'AI を使わずに図にする' }).click();
  await expect(A.page.locator('#toasts')).toContainText('Mermaid から図を 1 つ置きました', { timeout: 30_000 });
  await expectConverged([A, B]);
  expect((await labels(B)).some(s => s.includes('ALB'))).toBe(true);
  // no AI request was sent
  await expect(A.page.locator('#aiLog li')).toHaveCount(0);
  expect([...A.errors, ...B.errors]).toEqual([]);
  await closeAll([A, B]);
});
