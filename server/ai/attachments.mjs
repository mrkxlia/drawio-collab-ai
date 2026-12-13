// Files attached to an AI request, turned into content blocks for the model.
// Images and PDFs go to the model as they are (Claude reads both); Office
// files (docx, pptx, xlsx) are read here: their text, the position of every
// shape and connector on a slide, the cells of a sheet, and the pictures
// inside them. Plain text files go as text. Nothing is stored: the files live
// only as long as the request.
//
// The browser sends { name, data } with data in base64; the kind is decided
// from the bytes (and the extension for text), never from what the browser says.
import crypto from 'node:crypto';
import { unzipSync, strFromU8 } from 'fflate';

export const LIMITS = {
  files: 5,
  totalBytes: 20 * 1024 * 1024,      // all files together (decoded)
  imageBytes: 3.75 * 1024 * 1024,    // per image (Bedrock's limit; the API allows 5 MB)
  pdfBytes: 20 * 1024 * 1024,
  textChars: 100_000,                // per file, after extraction
  totalTextChars: 200_000,
  officeImages: 8,                   // pictures taken from one Office file
  imagesBytes: 20 * 1024 * 1024,     // all pictures of a request together (decoded; Office pictures unpack)
  unzipBytes: 150 * 1024 * 1024,     // declared size of the parts read from a zip
  zipEntries: 3000,                  // parts read from a zip (slides, sheets, pictures)
  sheetRows: 2000,
  sheetCols: 60,
};

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|ya?ml|tf|hcl|ini|toml|log|drawio|puml|mmd|sql|sh)$/i;
const IMAGE_TYPES = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export class AttachmentError extends Error {
  constructor(code, file) { super(code); this.code = code; this.file = file; }
}

const bodyEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlEsc = s => bodyEsc(s).replace(/"/g, '&quot;');
const cleanName = s => String(s || 'file').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || 'file';

function sniff(buf) {
  const h = buf.subarray(0, 12);
  if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return 'png';
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'jpeg';
  if (h.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (h.toString('latin1', 0, 5) === '%PDF-') return 'pdf';
  if (h[0] === 0x50 && h[1] === 0x4b && h[2] === 0x03 && h[3] === 0x04) return 'zip';
  if (h[0] === 0xd0 && h[1] === 0xcf && h[2] === 0x11 && h[3] === 0xe0) return 'ole'; // .doc .xls .ppt
  return null;
}

// Checks the request's attachments (array of { name, data }) without decoding.
export function checkAttachmentList(list) {
  if (list == null) return null;
  if (!Array.isArray(list)) return 'bad attachments';
  if (list.length > LIMITS.files) return 'too_many_files';
  let total = 0;
  for (const a of list) {
    if (!a || typeof a !== 'object' || typeof a.name !== 'string' || typeof a.data !== 'string') return 'bad attachments';
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(a.data)) return 'bad attachments';
    total += Math.floor(a.data.length * 3 / 4);
  }
  if (total > LIMITS.totalBytes) return 'too_large';
  return null;
}

// -> { blocks: [content blocks], meta: [{ name, kind, bytes, sha256, ... }] }
// Throws AttachmentError for files that cannot be used.
// office: an Office-to-PDF converter is there (old formats are then read too,
// and Office files are also marked for conversion: _office blocks, office.mjs)
export function readAttachments(list, { pdf = true, image = true, office = false } = {}) {
  const blocks = [], meta = [];
  let textBudget = LIMITS.totalTextChars;
  const images = { left: LIMITS.imagesBytes };
  (list || []).forEach((a, i) => {
    const name = cleanName(a.name);
    const buf = Buffer.from(a.data, 'base64');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const kind = sniff(buf);
    const label = (k, extra = '') => `<attachment index="${i + 1}" name="${xmlEsc(name)}" type="${k}"${extra}>`;
    if (kind && IMAGE_TYPES[kind]) {
      if (!image) throw new AttachmentError('image_unsupported', name);
      if (buf.length > LIMITS.imageBytes) throw new AttachmentError('image_too_large', name);
      blocks.push({ type: 'text', text: label('image') + '</attachment>' });
      blocks.push({ type: 'image', source: { type: 'base64', media_type: IMAGE_TYPES[kind], data: a.data } });
      meta.push({ name, kind: 'image', bytes: buf.length, sha256 });
    } else if (kind === 'pdf') {
      if (buf.length > LIMITS.pdfBytes) throw new AttachmentError('too_large', name);
      // as it is for now; documents.mjs turns it into page text and page
      // images (any model) unless the PDF goes as it is (Claude, "images" reading).
      // pdf: false = the model cannot read a PDF as it is (then documents.mjs must convert it)
      blocks.push({ type: 'text', text: label('pdf') + '</attachment>' });
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.data }, title: name,
        _pdf: { index: i + 1, name, native: pdf } });
      meta.push({ name, kind: 'pdf', bytes: buf.length, sha256 });
    } else if (kind === 'zip') {
      const doc = readOffice(buf, name, { images: image, budget: images });
      const text = cut(doc.text, Math.min(LIMITS.textChars, textBudget));
      textBudget -= text.length;
      // escaped like the text files, so that a document cannot close the tag
      blocks.push({ type: 'text', text: `${label(doc.kind, doc.info ? ` ${doc.info}` : '')}\n${bodyEsc(text)}\n</attachment>` });
      for (const img of doc.images) {
        blocks.push({ type: 'text', text: `<attachment_image of="${i + 1}" part="${xmlEsc(img.part)}"/>` });
        blocks.push({ type: 'image', source: { type: 'base64', media_type: IMAGE_TYPES[img.kind], data: img.data } });
      }
      meta.push({ name, kind: doc.kind, bytes: buf.length, sha256, chars: text.length, images: doc.images.length });
      // also to PDF, to look at slides and pages as images (the text is above)
      if (office) blocks.push({ type: 'office', _office: { index: i + 1, name, ext: doc.kind, data: a.data, structured: true } });
    } else if (kind === 'ole') {
      const ext = (/\.(doc|xls|ppt)$/i.exec(name) || [])[1];
      if (!office || !ext) throw new AttachmentError('old_office', name);
      // an old format: only through the converter (text and images of its PDF)
      blocks.push({ type: 'office', _office: { index: i + 1, name, ext: ext.toLowerCase(), data: a.data, structured: false } });
      meta.push({ name, kind: ext.toLowerCase(), bytes: buf.length, sha256 });
    } else if (!kind && TEXT_EXT.test(name)) {
      let s;
      try { s = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw new AttachmentError('unsupported_type', name); }
      if (s.includes('\u0000')) throw new AttachmentError('unsupported_type', name);
      const text = cut(s.replace(/^\uFEFF/, ''), Math.min(LIMITS.textChars, textBudget));
      textBudget -= text.length;
      blocks.push({ type: 'text', text: `${label('text')}\n${bodyEsc(text)}\n</attachment>` });
      meta.push({ name, kind: 'text', bytes: buf.length, sha256, chars: text.length });
    } else {
      throw new AttachmentError('unsupported_type', name);
    }
  });
  return { blocks, meta };
}

function cut(s, n) {
  n = Math.max(0, n);
  return s.length <= n ? s : s.slice(0, n) + `\n[... cut: ${s.length - n} more characters not shown]`;
}

// ---------- Office (Open XML) ----------
function readOffice(buf, name, { images: withImages = true, budget = { left: LIMITS.imagesBytes } } = {}) {
  let entries;
  const wanted = p => /^(word\/document\.xml|ppt\/presentation\.xml|ppt\/_rels\/presentation\.xml\.rels|ppt\/slides\/slide\d+\.xml|ppt\/slides\/_rels\/slide\d+\.xml\.rels|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/sharedStrings\.xml|xl\/worksheets\/sheet\d+\.xml|(word|ppt|xl)\/media\/[^/]+)$/.test(p);
  try {
    // Each entry is counted by the larger of its two sizes: for a stored entry
    // the unzipper copies "size" bytes whatever "originalSize" says, and several
    // entries may point at the same data, so the count of entries is limited too.
    let declared = 0, count = 0;
    const names = new Set();
    entries = unzipSync(new Uint8Array(buf.buffer, buf.byteOffset, buf.length), {
      filter: f => {
        if (!wanted(f.name)) return false;
        if (++count > LIMITS.zipEntries || names.has(f.name)) throw new AttachmentError('broken_file', name);
        names.add(f.name);
        if (f.compression === 0 && f.size !== f.originalSize) throw new AttachmentError('broken_file', name);
        declared += Math.max(f.size, f.originalSize);
        if (declared > LIMITS.unzipBytes) throw new AttachmentError('too_large', name);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof AttachmentError) throw e;
    throw new AttachmentError('broken_file', name);
  }
  const xml = p => (entries[p] ? strFromU8(entries[p]) : null);
  let out;
  if (entries['word/document.xml']) out = { kind: 'docx', text: docxText(xml('word/document.xml')), prefix: 'word/' };
  else if (entries['ppt/presentation.xml']) out = { kind: 'pptx', ...pptxText(xml, entries), prefix: 'ppt/' };
  else if (entries['xl/workbook.xml']) out = { kind: 'xlsx', text: xlsxText(xml, entries), prefix: 'xl/' };
  else throw new AttachmentError('unsupported_type', name);

  // pictures inside the file (diagrams pasted as images are common)
  const images = [], skipped = [];
  for (const p of Object.keys(entries).filter(k => k.startsWith(out.prefix + 'media/')).sort(natural)) {
    const b = Buffer.from(entries[p]);
    const k = sniff(b);
    if (k && IMAGE_TYPES[k] && b.length < 2048) continue; // icons, bullets
    if (!withImages) skipped.push(`${p} (this model reads no images)`);
    else if (!k || !IMAGE_TYPES[k]) skipped.push(`${p} (format)`);
    else if (b.length > LIMITS.imageBytes) skipped.push(`${p} (too large)`);
    else if (images.length >= LIMITS.officeImages || b.length > budget.left) skipped.push(`${p} (limit)`);
    else { budget.left -= b.length; images.push({ part: p, kind: k, data: b.toString('base64') }); }
  }
  let text = out.text;
  if (skipped.length) text += `\n[pictures not shown: ${skipped.join(', ')}]`;
  return { kind: out.kind, text, images, info: out.info };
}

const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function decodeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return ''; }
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
  });
}

// Tokens of an XML document: [kind, tagName, attrs] with kind 'open' | 'close' | 'empty' | 'text'.
// A hand-written scanner in linear time: a regular expression for tags with
// quoted attributes takes quadratic time on a part full of unclosed "<a "
// (a 270-byte docx blocked the server for 15 s). Anything unclosed ends the
// document (real Office XML never has that).
const NAME = /[A-Za-z_][\w:.-]*/y;
function* tokens(xml) {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    if (xml[i] !== '<') {
      let j = xml.indexOf('<', i);
      if (j < 0) j = n;
      yield ['text', null, decodeXml(xml.slice(i, j))];
      i = j;
      continue;
    }
    if (xml.startsWith('<!--', i)) {
      const j = xml.indexOf('-->', i + 4);
      if (j < 0) return;
      i = j + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const j = xml.indexOf(']]>', i + 9);
      if (j < 0) return;
      yield ['text', null, xml.slice(i + 9, j)];
      i = j + 3;
      continue;
    }
    if (xml[i + 1] === '?' || xml[i + 1] === '!') {
      const j = xml.indexOf('>', i + 2);
      if (j < 0) return;
      i = j + 1;
      continue;
    }
    const close = xml[i + 1] === '/';
    NAME.lastIndex = i + (close ? 2 : 1);
    const m = NAME.exec(xml);
    if (!m) { i++; continue; } // a stray "<": skip it
    // attributes up to the first ">" outside quotes
    let k = NAME.lastIndex;
    while (k < n && xml[k] !== '>') {
      if (xml[k] === '"' || xml[k] === "'") {
        const q = xml.indexOf(xml[k], k + 1);
        if (q < 0) return;
        k = q + 1;
      } else k++;
    }
    if (k >= n) return;
    let attrs = xml.slice(NAME.lastIndex, k);
    const empty = attrs.endsWith('/');
    if (empty) attrs = attrs.slice(0, -1);
    yield [close ? 'close' : empty ? 'empty' : 'open', m[0], attrs];
    i = k + 1;
  }
}
function attr(attrs, name) {
  const m = new RegExp('(?:^|\\s)' + name.replace(/[.:]/g, '\\$&') + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')').exec(attrs);
  return m ? decodeXml(m[2] != null ? m[2] : m[3]) : null;
}

// Paragraphs as lines; a table row as one line with " | " between cells.
function docxText(xml) {
  let out = '', inT = false, cells = 0;
  for (const [k, tag, v] of tokens(xml)) {
    if (k === 'text') { if (inT) out += v; continue; }
    if (tag === 'w:t') inT = k === 'open';
    else if (k !== 'close' && tag === 'w:tab') out += '\t';
    else if (k !== 'close' && (tag === 'w:br' || tag === 'w:cr')) out += cells ? ' ' : '\n';
    else if (k === 'open' && tag === 'w:tc') cells++;
    else if (k === 'close' && tag === 'w:p') out += cells ? ' ' : '\n';
    else if (k === 'close' && tag === 'w:tc') { cells--; out = out.replace(/ +$/, '') + ' | '; }
    else if (k === 'close' && tag === 'w:tr') out = out.replace(/ \| $/, '') + '\n';
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function rels(xml) {
  const map = {};
  if (!xml) return map;
  for (const [k, tag, a] of tokens(xml)) {
    if ((k === 'empty' || k === 'open') && tag === 'Relationship') map[attr(a, 'Id')] = attr(a, 'Target');
  }
  return map;
}
// "../media/image1.png" relative to "ppt/slides/" -> "ppt/media/image1.png"
function resolvePart(base, target) {
  if (!target) return null;
  if (target.startsWith('/')) return target.slice(1);
  const parts = base.split('/').filter(Boolean);
  for (const t of target.split('/')) {
    if (t === '..') parts.pop();
    else if (t && t !== '.') parts.push(t);
  }
  return parts.join('/');
}

const EMU = 9525; // per pixel at 96 dpi
const px = v => Math.round(Number(v || 0) / EMU);

function pptxText(xml, entries) {
  const pres = xml('ppt/presentation.xml');
  const presRels = rels(xml('ppt/_rels/presentation.xml.rels'));
  let size = '', order = [];
  for (const [k, tag, a] of tokens(pres)) {
    if ((k === 'empty' || k === 'open') && tag === 'p:sldSz') size = `${px(attr(a, 'cx'))}x${px(attr(a, 'cy'))}`;
    if ((k === 'empty' || k === 'open') && tag === 'p:sldId') {
      const part = resolvePart('ppt', presRels[attr(a, 'r:id')]);
      if (part && entries[part]) order.push(part);
    }
  }
  if (!order.length) order = Object.keys(entries).filter(p => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort(natural);
  const out = [];
  order.forEach((part, n) => {
    const relPart = part.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels');
    out.push(`--- slide ${n + 1} ---`);
    out.push(...slideLines(xml(part), rels(xml(relPart)), part.replace(/[^/]+$/, '')));
  });
  return { text: out.join('\n'), info: `slide_px="${size}" slides="${order.length}"` };
}

// One line per shape: kind, id, position in pixels, connector ends, text.
function slideLines(xml, slideRels, base) {
  const lines = [];
  const groups = [];   // group transforms: { off, ext, chOff, chExt }
  let shape = null, depth = 0, inT = false, xfrmOwner = null, para = '';
  const SHAPES = { 'p:sp': 'shape', 'p:cxnSp': 'connector', 'p:pic': 'picture', 'p:graphicFrame': 'table' };
  const toSlide = (x, y, w, h) => {
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (!g.chExt || !g.chExt.cx || !g.chExt.cy) continue;
      const sx = g.ext.cx / g.chExt.cx, sy = g.ext.cy / g.chExt.cy;
      x = g.off.x + (x - g.chOff.x) * sx; y = g.off.y + (y - g.chOff.y) * sy; w *= sx; h *= sy;
    }
    return [x, y, w, h];
  };
  for (const [k, tag, a] of tokens(xml)) {
    if (k === 'text') { if (inT && shape) para += a; continue; }
    if (tag === 'p:grpSp') {
      if (k === 'open') groups.push({ off: { x: 0, y: 0 }, ext: { cx: 1, cy: 1 }, chOff: { x: 0, y: 0 }, chExt: null, set: false });
      else if (k === 'close') groups.pop();
      continue;
    }
    if (SHAPES[tag]) {
      if (k === 'open' && !shape) { shape = { kind: SHAPES[tag], text: [], off: null, ext: null }; depth = 0; }
      if (k === 'open' && shape) depth++;
      if (k === 'close' && shape && --depth === 0) { lines.push(shapeLine(shape, toSlide)); shape = null; }
      continue;
    }
    if (k === 'close') {
      if (tag === 'a:t') inT = false;
      else if (tag === 'a:p' && shape) { if (para.trim()) shape.text.push(para.trim()); para = ''; }
      else if (tag === 'a:xfrm' || tag === 'p:xfrm') xfrmOwner = null;
      continue;
    }
    // open or empty
    if (tag === 'a:t') { inT = k === 'open'; continue; }
    if (tag === 'a:xfrm' || tag === 'p:xfrm') {
      // a group's own transform comes before its children (in p:grpSpPr)
      const g = groups[groups.length - 1];
      xfrmOwner = shape ? shape : g && !g.set ? g : null;
      if (xfrmOwner === g) g.set = true;
      continue;
    }
    if (xfrmOwner) {
      const isShape = xfrmOwner === shape;
      if (tag === 'a:off') { const v = { x: +attr(a, 'x') || 0, y: +attr(a, 'y') || 0 }; if (isShape) { if (!shape.off) shape.off = v; } else xfrmOwner.off = v; }
      else if (tag === 'a:ext') { const v = { cx: +attr(a, 'cx') || 0, cy: +attr(a, 'cy') || 0 }; if (isShape) { if (!shape.ext) shape.ext = v; } else xfrmOwner.ext = v; }
      else if (tag === 'a:chOff' && !isShape) xfrmOwner.chOff = { x: +attr(a, 'x') || 0, y: +attr(a, 'y') || 0 };
      else if (tag === 'a:chExt' && !isShape) xfrmOwner.chExt = { cx: +attr(a, 'cx') || 0, cy: +attr(a, 'cy') || 0 };
    }
    if (!shape) continue;
    if (tag === 'p:cNvPr' && shape.id == null) { shape.id = attr(a, 'id'); shape.name = attr(a, 'name'); shape.descr = attr(a, 'descr'); }
    else if (tag === 'a:prstGeom' && !shape.geom) shape.geom = attr(a, 'prst');
    else if (tag === 'a:stCxn') shape.from = attr(a, 'id');
    else if (tag === 'a:endCxn') shape.to = attr(a, 'id');
    else if (tag === 'a:blip' && attr(a, 'r:embed')) shape.image = resolvePart(base, slideRels[attr(a, 'r:embed')]);
    else if (tag === 'a:tailEnd' && attr(a, 'type') && attr(a, 'type') !== 'none') shape.arrowEnd = true;
    else if (tag === 'a:headEnd' && attr(a, 'type') && attr(a, 'type') !== 'none') shape.arrowStart = true;
  }
  return lines;
}

function shapeLine(s, toSlide) {
  let pos = '';
  if (s.off && s.ext) {
    const [x, y, w, h] = toSlide(s.off.x, s.off.y, s.ext.cx, s.ext.cy);
    pos = ` x=${px(x)} y=${px(y)} w=${px(w)} h=${px(h)}`;
  }
  let l = `[${s.kind} id=${s.id ?? '?'}${s.geom ? ' ' + s.geom : ''}${pos}`;
  if (s.kind === 'connector') {
    l += `${s.from ? ' from=' + s.from : ''}${s.to ? ' to=' + s.to : ''}`;
    if (s.arrowEnd || s.arrowStart) l += ` arrow=${s.arrowStart && s.arrowEnd ? 'both' : s.arrowEnd ? 'end' : 'start'}`;
  }
  if (s.image) l += ` image=${s.image}`;
  if (s.descr) l += ` alt="${s.descr.replace(/\s+/g, ' ').slice(0, 200)}"`;
  l += ']';
  if (s.text.length) l += ' ' + s.text.join(' / ');
  return l;
}

function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function xlsxText(xml, entries) {
  const shared = [];
  const ss = xml('xl/sharedStrings.xml');
  if (ss) {
    let cur = null, inT = false, inRph = false;
    for (const [k, tag, v] of tokens(ss)) {
      if (k === 'text') { if (inT && !inRph && cur != null) cur += v; continue; }
      if (tag === 'si') { if (k === 'open') cur = ''; else if (k === 'close') { shared.push(cur); cur = null; } else shared.push(''); }
      else if (tag === 'rPh') inRph = k === 'open'; // phonetic guide (furigana)
      else if (tag === 't') inT = k === 'open';
    }
  }
  const wbRels = rels(xml('xl/_rels/workbook.xml.rels'));
  const sheets = [];
  for (const [k, tag, a] of tokens(xml('xl/workbook.xml'))) {
    if ((k === 'empty' || k === 'open') && tag === 'sheet') {
      const part = resolvePart('xl', wbRels[attr(a, 'r:id')]);
      if (part && entries[part]) sheets.push({ name: attr(a, 'name'), part });
    }
  }
  if (!sheets.length) {
    for (const p of Object.keys(entries).filter(p => /^xl\/worksheets\/sheet\d+\.xml$/.test(p)).sort(natural)) sheets.push({ name: p, part: p });
  }
  const out = [];
  for (const sh of sheets) {
    out.push(`--- sheet "${sh.name}" (tab-separated; first column is the row number) ---`);
    let row = null, rowNum = 0, cell = null, inV = false, inT = false, rows = 0, cut = false;
    const flush = () => {
      if (row && row.some(v => v !== '' && v != null)) {
        if (rows < LIMITS.sheetRows) out.push(rowNum + '\t' + row.slice(0, LIMITS.sheetCols).map(v => (v ?? '').replace(/[\t\n\r]+/g, ' ')).join('\t').replace(/\t+$/, ''));
        else cut = true;
        rows++;
      }
      row = null;
    };
    for (const [k, tag, a] of tokens(xml(sh.part))) {
      if (k === 'text') { if (cell && (inV || inT)) cell.v += a; continue; }
      if (tag === 'row') { if (k === 'open') { row = []; rowNum = +attr(a, 'r') || rowNum + 1; } else flush(); }
      else if (tag === 'c' && row) {
        if (k === 'open') cell = { i: colIndex(attr(a, 'r')), t: attr(a, 't'), v: '' };
        else if (k === 'close' && cell) {
          let v = cell.v;
          if (cell.t === 's') v = shared[+v] ?? '';
          else if (cell.t === 'b') v = v === '1' ? 'TRUE' : 'FALSE';
          const i = cell.i >= 0 ? cell.i : row.length;
          if (i < LIMITS.sheetCols) row[i] = v;
          cell = null;
        }
      } else if (tag === 'v') inV = k === 'open';
      else if (tag === 't') inT = k === 'open';
    }
    if (cut) out.push(`[... ${rows - LIMITS.sheetRows} more rows not shown]`);
  }
  return out.join('\n');
}
