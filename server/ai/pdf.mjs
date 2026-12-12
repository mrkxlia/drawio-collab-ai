// PDFs for any model: the text of every page (cheap), and page images drawn
// on request (the view_pages tool). Claude can also read a PDF as it is
// (AI_DOC_MODE=native: each page as text and an image, many more tokens);
// other models (GPT, Gemini, ...) cannot, so this is how they read PDFs.
//
// Measured on a 51-page slide deck (docs/DOC-INGEST.md): as a PDF about 93k
// tokens; its text about 7k tokens; one page image at 1280 px about 1.2k.
//
// Uses pdfjs-dist (Apache-2.0) with eval off, and @napi-rs/canvas (MIT) to
// draw pages. Both are optional: without them PDFs go as they are (Claude)
// or are refused (models that cannot read PDFs).
import { createRequire } from 'node:module';
import path from 'node:path';

export const PDF_LIMITS = {
  pages: 300,          // pages read for text
  imageEdge: 1280,     // long edge of a page image (about 1.2k tokens)
  viewPerCall: 4,      // pages one view_pages call may draw
  viewPerRun: 12,      // pages one request may draw in all
  scannedPages: 12,    // a PDF without text: its first pages go as images
};

let lib = null; // { pdfjs, dir, canvas } | false
async function load() {
  if (lib !== null) return lib;
  try {
    const require = createRequire(import.meta.url);
    const dir = path.dirname(require.resolve('pdfjs-dist/package.json'));
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let canvas = null;
    try { canvas = await import('@napi-rs/canvas'); } catch { /* text only */ }
    lib = { pdfjs, dir, canvas };
  } catch {
    lib = false;
  }
  return lib;
}

export async function pdfSupport() {
  const l = await load();
  return { text: !!l, images: !!(l && l.canvas) };
}

async function open(bytes) {
  const l = await load();
  if (!l) throw new Error('pdf support is not installed');
  const task = l.pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: path.join(l.dir, 'cmaps') + path.sep, cMapPacked: true,          // Japanese and other CJK fonts
    standardFontDataUrl: path.join(l.dir, 'standard_fonts') + path.sep,
    isEvalSupported: false,      // no font code compiled with eval (CVE-2024-4367)
    disableFontFace: true, useSystemFonts: false, verbosity: 0,
    // a tiny PDF can hold a huge image: larger ones are not drawn (pixels),
    // and no canvas is made larger than this (bytes)
    maxImageSize: 16_000_000, canvasMaxAreaInBytes: 64 * 1024 * 1024,
  });
  const doc = await task.promise;
  doc.close = () => task.destroy(); // releases the document and its worker
  return doc;
}

// -> { pages: [text of page 1, ...], total }
export async function pdfText(bytes) {
  const doc = await open(bytes);
  try {
    const n = Math.min(doc.numPages, PDF_LIMITS.pages);
    const pages = [];
    for (let i = 1; i <= n; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(tc.items.map(it => (it.str || '') + (it.hasEOL ? '\n' : '')).join('').replace(/[ \t]+\n/g, '\n').trim());
      page.cleanup();
    }
    return { pages, total: doc.numPages };
  } finally {
    await doc.close();
  }
}

// -> [{ page, data (base64 JPEG), width, height }]
export async function pdfPageImages(bytes, pageNumbers) {
  const l = await load();
  if (!l || !l.canvas) throw new Error('drawing PDF pages is not installed');
  const doc = await open(bytes);
  try {
    const out = [];
    for (const n of pageNumbers) {
      if (!Number.isInteger(n) || n < 1 || n > doc.numPages) continue;
      const page = await doc.getPage(n);
      const v1 = page.getViewport({ scale: 1 });
      const scale = Math.min(4, PDF_LIMITS.imageEdge / Math.max(v1.width, v1.height));
      const vp = page.getViewport({ scale });
      const c = l.canvas.createCanvas(Math.max(1, Math.round(vp.width)), Math.max(1, Math.round(vp.height)));
      const g = c.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: g, viewport: vp, canvas: c }).promise;
      out.push({ page: n, data: (await c.encode('jpeg', 85)).toString('base64'), width: c.width, height: c.height });
      page.cleanup();
    }
    return out;
  } finally {
    await doc.close();
  }
}
