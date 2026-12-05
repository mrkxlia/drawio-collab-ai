// Builds server/ai/shapes.json: the shapes of draw.io's sidebar libraries
// (name, title, style, size) for the AI's search_shapes tool.
//
//   node scripts/build-shapes.mjs
//
// Starts the server on a spare port, opens a room in Chrome (Playwright),
// and calls every sidebar entry with Sidebar.createItem replaced, which
// gives the cells the entry would insert. Run it again after a draw.io
// update (the shapes and their styles change between releases).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'server/ai/shapes.json');
const PORT = 18000 + Math.floor(Math.random() * 1000);
// Sidebar libraries to export (ids of draw.io's palettes, by prefix)
const LIBS = (process.env.SHAPE_LIBS ||
  'general,misc,basic,arrows2,flowchart,aws4,azure2,gcp2,network,cisco19,kubernetes,uml,er,bpmn').split(',');

const data = mkdtempSync(path.join(os.tmpdir(), 'shapes-'));
const server = spawn(process.execPath, ['server/server.mjs'], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: data }, stdio: 'ignore',
});
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/healthz`)).ok) break; } catch { /* starting */ }
    if (i > 100) throw new Error('server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? 'chrome' });
  const page = await browser.newPage();
  await page.goto(`http://localhost:${PORT}/r/shapes?name=build`);
  const frame = await (await page.waitForSelector('#editor')).contentFrame();
  await frame.waitForFunction(() => window.__collab && window.__collab.state === 'online', null, { timeout: 60_000 });
  const shapes = await frame.evaluate(libs => {
    const sb = window.__collab.ui.sidebar;
    const graph = window.__collab.ui.editor.graph;
    const entries = new Set();
    for (const k in sb.taglist) for (const e of sb.taglist[k].entries) entries.add(e);
    let captured = null;
    const createItem = sb.createItem;
    sb.createItem = function (cells, title) { captured = { cells, title }; return null; };
    const out = [];
    try {
      for (const fn of entries) {
        const lib = fn.parentLibraries && fn.parentLibraries[0] ? fn.parentLibraries[0].id : '';
        if (!libs.some(l => lib === l || lib.startsWith(l))) continue;
        captured = null;
        try { fn(); } catch { continue; }
        if (!captured || !captured.cells || captured.cells.length !== 1) continue;
        const c = captured.cells[0];
        // one vertex or edge, no children (containers like AWS groups are fine)
        if (c.children && c.children.length) continue;
        const style = c.style || '';
        // images only from draw.io's own library folder (Azure icons), no data URIs
        const img = /(?:^|;)image=([^;]*)/.exec(style);
        if ((img && !/^img\/lib\/[A-Za-z0-9_/.-]+\.svg$/.test(img[1])) || style.length > 1200) continue;
        // only well-formed "key=value;" styles without quotes or markup (the
        // gateway's style check, server/ai/tools.mjs, must accept every shape)
        if (!style.split(';').filter(Boolean).every(t => /^[A-Za-z][A-Za-z0-9_.]*(=[^<>"'`\\]*)?$/.test(t))) continue;
        const title = captured.title || (typeof c.value === 'string' ? c.value : '') || '';
        if (!title) continue;
        out.push({ lib, title, style, edge: !!c.edge,
          w: c.geometry ? Math.round(c.geometry.width) : 0, h: c.geometry ? Math.round(c.geometry.height) : 0,
          value: typeof c.value === 'string' ? c.value : '' });
      }
    } finally {
      sb.createItem = createItem;
    }
    void graph;
    return out;
  }, LIBS);
  await browser.close();

  // short unique names: "<library>/<title>", e.g. "aws4/ec2" (lowercase, _ for spaces)
  const slug = s => s.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const libName = lib => slug(lib.replace(/^aws4b?/, 'aws4 ').replace(/^azure2/, 'azure ').split(' ')[0] || lib);
  const seen = new Map();
  const byStyle = new Set();
  const list = [];
  for (const s of shapes) {
    if (byStyle.has(s.style + '|' + s.w + '|' + s.h)) continue;
    byStyle.add(s.style + '|' + s.w + '|' + s.h);
    let name = libName(s.lib) + '/' + (slug(s.title) || 'shape');
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    if (n > 1) name += '_' + n;
    const e = { name, title: s.title.replace(/<[^>]*>/g, ''), lib: s.lib, style: s.style, w: s.w, h: s.h };
    if (s.edge) e.edge = true;
    if (s.value && !/[<>]/.test(s.value) && s.value.length <= 60) e.value = s.value;
    list.push(e);
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  let version = null;
  try { version = readFileSync(path.join(ROOT, 'drawio-webapp/DRAWIO_VERSION.txt'), 'utf8').trim(); } catch { /* unknown */ }
  writeFileSync(OUT, JSON.stringify({ drawio: version, built: new Date().toISOString().slice(0, 10),
    libs: LIBS, shapes: list }) + '\n');
  console.log(`${list.length} shapes -> ${path.relative(ROOT, OUT)}`);
} finally {
  server.kill();
  rmSync(data, { recursive: true, force: true });
}
