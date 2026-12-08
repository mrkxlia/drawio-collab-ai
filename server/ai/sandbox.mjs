// Files from people are parsed in a worker thread, not in the server's own:
// a crafted file (a small docx or PDF that unpacks to hours of work) would
// stop every room. A job gets JOB_MS and HEAP_MB, then its thread is ended;
// PARALLEL jobs run at a time, the others wait.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { AttachmentError, readAttachments as read } from './attachments.mjs';

const JOB_MS = 20_000, HEAP_MB = 512, PARALLEL = 2;

if (!isMainThread && workerData && workerData.sandboxJob) {
  const { sandboxJob: job, args } = workerData;
  try {
    const value = job === 'readAttachments' ? read(...args) : await (await import('./pdf.mjs'))[job](...args);
    parentPort.postMessage({ value });
  } catch (e) {
    parentPort.postMessage({ error: String(e && e.message), code: e instanceof AttachmentError ? e.code : null, file: e && e.file });
  }
}

let running = 0;
const waiting = [];

export async function runJob(sandboxJob, args, { ms = JOB_MS } = {}) {
  if (running >= PARALLEL) await new Promise(r => waiting.push(r)); // the one that ends hands its place over
  else running++;
  let worker, timer;
  try {
    return await new Promise((resolve, reject) => {
      worker = new Worker(new URL(import.meta.url), { workerData: { sandboxJob, args }, resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } });
      const tooMuch = () => reject(new AttachmentError('too_complex'));
      timer = setTimeout(tooMuch, ms);
      worker.on('message', m => (m.code ? reject(new AttachmentError(m.code, m.file)) : m.error != null ? reject(new Error(m.error)) : resolve(m.value)));
      worker.on('error', tooMuch); // out of memory
      worker.on('exit', tooMuch);  // (after an answer this changes nothing)
    });
  } finally {
    clearTimeout(timer);
    if (worker) await worker.terminate();
    if (waiting.length) waiting.shift()(); else running--;
  }
}

export const readAttachments = (list, opts) => runJob('readAttachments', [list, opts]);
export const pdfText = bytes => runJob('pdfText', [bytes]);
export const pdfPageImages = (bytes, pages) => runJob('pdfPageImages', [bytes, pages]);
