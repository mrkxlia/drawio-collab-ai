// How an attached PDF reaches the model (docs/DOC-INGEST.md, docs/adr/0021).
//
//   reading "auto" (default): the text of every page, and the view_pages tool
//     to look at pages whose pictures or layout matter. A PDF without text
//     (a scan) goes as images of its first pages. Works with any model that
//     reads images (Claude, GPT, Gemini, ...).
//   reading "images": Claude gets the PDF as it is (text and an image of
//     every page); other models the text and images of the first pages.
//
// The text costs about a tenth of the PDF as it is (51 slides: 7k vs 93k tokens).
import { pdfSupport, PDF_LIMITS } from './pdf.mjs';
import { pdfText, pdfPageImages } from './sandbox.mjs';
import { AttachmentError } from './attachments.mjs';

// Office blocks (readAttachments with office: true) -> PDF blocks through the
// converter. An Office file whose text was read already gets its pages as
// images on request only; an old format gets the PDF's text too. When the
// converter fails: the text read already stays (new formats), or the file is refused.
export async function convertOffice(blocks, converter, { canReadPdf = true } = {}) {
  const out = [];
  for (const b of blocks) {
    if (b.type !== 'office') { out.push(b); continue; }
    const { index, name, ext, data, structured } = b._office;
    let pdf = null;
    if (converter) { try { pdf = await converter.toPdf(Buffer.from(data, 'base64'), ext); } catch { pdf = null; } }
    if (!pdf) {
      if (!structured) throw new AttachmentError('office_convert_failed', name);
      continue;
    }
    if (!structured) out.push({ type: 'text', text: `<attachment index="${index}" name="${attr(name)}" type="${ext} (converted to PDF)"></attachment>` });
    out.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') }, title: name,
      _pdf: { index, name, native: canReadPdf, skipText: structured } });
  }
  return out;
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = s => esc(s).replace(/"/g, '&quot;');
const IMAGES_FIRST_PAGES = 20;     // "images" reading for models that cannot read a PDF
const SCANNED_CHARS_PER_PAGE = 20; // less text than this per page: a scan

// blocks: the content blocks of readAttachments (PDFs marked with _pdf).
// -> { blocks, docs: [{ index, name, bytes, pages }], meta: [{ index, reading, pages, images }] }
export async function preparePdfs(blocks, { reading = 'auto', canReadPdf = true, canSeeImages = true } = {}) {
  const out = [], docs = [], meta = [];
  const lib = await pdfSupport();
  // page images only for a model that reads images (gpt-oss, ...: text only)
  const support = { text: lib.text, images: lib.images && canSeeImages };
  for (const b of blocks) {
    if (!(b.type === 'document' && b._pdf)) { out.push(b); continue; }
    const { index, name } = b._pdf;
    const native = canReadPdf && b._pdf.native !== false;
    const bytes = Buffer.from(b.source.data, 'base64');
    if (native && reading === 'images' && b._pdf.skipText) {
      // an Office file read "with images" by Claude: its PDF as it is, after its text
      const { _pdf, ...doc } = b;
      out.push(doc);
      meta.push({ index, reading: 'text+native' });
      continue;
    }
    if (native && (reading === 'images' || !support.text)) {
      // as it is: Claude reads the text and an image of every page
      const { _pdf, ...doc } = b;
      out.push(doc);
      meta.push({ index, reading: 'native' });
      continue;
    }
    if (!support.text) throw new AttachmentError('pdf_unsupported', name);
    let text;
    try { text = await pdfText(bytes); } catch (e) { throw new AttachmentError(e.code === 'too_complex' ? e.code : 'broken_file', name); }
    const chars = text.pages.reduce((n, p) => n + p.length, 0);
    const scanned = chars / Math.max(1, text.pages.length) < SCANNED_CHARS_PER_PAGE;
    // pages sent as images right away
    let first = [];
    if (support.images && (scanned || reading === 'images')) {
      const n = Math.min(text.total, scanned ? PDF_LIMITS.scannedPages : IMAGES_FIRST_PAGES);
      first = await pdfPageImages(bytes, Array.from({ length: n }, (_, i) => i + 1)).catch(() => []);
    }
    if (scanned && !first.length && !b._pdf.skipText) throw new AttachmentError(canSeeImages ? 'pdf_no_text' : 'image_unsupported', name);
    const head = `<attachment_pages of="${index}" name="${attr(name)}" pages="${text.total}" reading="${scanned ? 'images (no text layer)' : first.length ? 'text and images of the first pages' : 'text'}">`;
    let body = '';
    if (b._pdf.skipText) {
      body = '[The text of this file is in its attachment above; these are its pages (slides) as a PDF.]';
    } else if (!scanned) {
      body = text.pages.map((p, i) => `--- page ${i + 1} ---\n${esc(p)}`).join('\n');
      if (text.total > text.pages.length) body += `\n[pages ${text.pages.length + 1}-${text.total} not read]`;
    }
    const hint = support.images
      ? `\n[${first.length ? `Pages 1-${first.length} follow as images. ` : ''}Call view_pages with attachment ${index} to look at other pages where pictures, diagrams or layout matter.]`
      : '';
    out.push({ type: 'text', text: `${head}\n${body}${hint}\n</attachment_pages>` });
    for (const im of first) {
      out.push({ type: 'text', text: `<page_image of="${index}" page="${im.page}"/>` });
      out.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: im.data } });
    }
    if (support.images) docs.push({ index, name, bytes, pages: text.total });
    meta.push({ index, reading: b._pdf.skipText ? 'text+pages' : scanned ? 'scanned' : first.length ? 'text+images' : 'text', pages: text.total, images: first.length });
  }
  return { blocks: out, docs, meta };
}

// view_pages: the tool the model calls for page images
export const VIEW_PAGES_TOOL = {
  name: 'view_pages',
  description: 'Look at pages of an attached PDF as images, when the text of a page is not enough: ' +
    'diagrams, screenshots, pictures, tables or the arrangement on the page. ' +
    `At most ${PDF_LIMITS.viewPerCall} pages per call and ${PDF_LIMITS.viewPerRun} per request; pick the pages that matter.`,
  input_schema: {
    type: 'object',
    properties: {
      attachment: { type: 'integer', description: 'The index of the attachment (the "of" number of its pages)' },
      pages: { type: 'array', items: { type: 'integer' }, description: 'Page numbers, from 1' },
    },
    required: ['attachment', 'pages'],
  },
};

// -> { content (tool_result content), pages: [n...] } or { error }
export async function viewPages(docs, input, alreadyViewed) {
  const doc = docs.find(d => d.index === Number(input && input.attachment));
  if (!doc) return { error: `No PDF attachment ${input && input.attachment}. Attachments with pages: ${docs.map(d => d.index).join(', ') || 'none'}.` };
  const pages = [...new Set((Array.isArray(input.pages) ? input.pages : []).map(Number))]
    .filter(n => Number.isInteger(n) && n >= 1 && n <= doc.pages);
  if (!pages.length) return { error: `Give page numbers from 1 to ${doc.pages}.` };
  if (pages.length > PDF_LIMITS.viewPerCall) return { error: `At most ${PDF_LIMITS.viewPerCall} pages per call.` };
  if (alreadyViewed + pages.length > PDF_LIMITS.viewPerRun) {
    return { error: `This request may look at ${PDF_LIMITS.viewPerRun} pages in all; ${PDF_LIMITS.viewPerRun - alreadyViewed} left. Work with what you have.` };
  }
  const images = await pdfPageImages(doc.bytes, pages);
  const content = [{ type: 'text', text: `Pages ${pages.join(', ')} of "${doc.name}" (attachment ${doc.index}):` }];
  for (const im of images) {
    content.push({ type: 'text', text: `page ${im.page}` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: im.data } });
  }
  return { content, pages };
}
