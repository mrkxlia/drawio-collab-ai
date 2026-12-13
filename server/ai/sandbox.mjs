// Files from people are parsed in a child process, not in the server's own:
// a crafted file (a small docx or PDF that unpacks to hours of work or to
// gigabytes) would otherwise stop every room. A job gets JOB_MS and MEMORY_MB
// (resident memory of the child, watched from here, which also covers buffers
// and canvases outside the JavaScript heap), then the child is killed. The
// child also asks the kernel to pick it first when memory runs out, and gets
// no environment variables (no API keys). PARALLEL jobs run at a time, the
// others wait.
import { fork } from 'node:child_process';
import v8 from 'node:v8';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AttachmentError, readAttachments as read } from './attachments.mjs';

const JOB_MS = 20_000, HEAP_MB = 512, PARALLEL = 2;
const MEMORY_MB = Number(process.env.SANDBOX_MEMORY_MB || 1024);
// largest answer taken from a child: what comes back lands in the server's memory
const MAX_REPLY = 128 * 1024 * 1024;

if (process.env.COLLAB_SANDBOX_CHILD === '1' && process.send) {
  try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }
  process.once('message', async ({ job, args }) => {
    let reply;
    try {
      reply = { value: job === 'readAttachments' ? read(...args) : await (await import('./pdf.mjs'))[job](...args) };
    } catch (e) {
      reply = { error: String(e && e.message), code: e instanceof AttachmentError ? e.code : null, file: e && e.file };
    }
    try {
      if (v8.serialize(reply).length > MAX_REPLY) reply = { error: 'too_large', code: 'too_large' };
    } catch { reply = { error: 'not serializable' }; }
    process.send(reply, () => process.exit(0));
  });
}

// resident memory of a process in MB, or null where /proc is not available
function residentMb(pid) {
  try { return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096 / 1048576; } catch { return null; }
}

let running = 0;
const waiting = [];

export async function runJob(job, args, { ms = JOB_MS, memoryMb = MEMORY_MB } = {}) {
  if (running >= PARALLEL) await new Promise(r => waiting.push(r)); // the one that ends hands its place over
  else running++;
  let child, timer, watch;
  try {
    return await new Promise((resolve, reject) => {
      child = fork(fileURLToPath(import.meta.url), [], {
        env: { COLLAB_SANDBOX_CHILD: '1', ...(process.env.PATH ? { PATH: process.env.PATH } : {}) },
        execArgv: [`--max-old-space-size=${HEAP_MB}`],
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const tooMuch = () => reject(new AttachmentError('too_complex'));
      timer = setTimeout(tooMuch, ms);
      watch = setInterval(() => { const mb = residentMb(child.pid); if (mb != null && mb > memoryMb) tooMuch(); }, 20);
      child.on('message', m => (m.code ? reject(new AttachmentError(m.code, m.file)) : m.error != null ? reject(new Error(m.error)) : resolve(m.value)));
      child.on('error', tooMuch);
      child.on('exit', tooMuch); // killed, out of memory (after an answer this changes nothing)
      child.send({ job, args });
    });
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    if (child && child.exitCode === null) child.kill('SIGKILL');
    if (waiting.length) waiting.shift()(); else running--;
  }
}

// nothing attached: no process to start (it takes a moment)
export const readAttachments = (list, opts) => (Array.isArray(list) && list.length
  ? runJob('readAttachments', [list, opts]) : Promise.resolve().then(() => read(list, opts)));
export const pdfText = bytes => runJob('pdfText', [bytes]);
export const pdfPageImages = (bytes, pages) => runJob('pdfPageImages', [bytes, pages]);
