// Files that only grow: the shared AI chat of each room and the daily audit
// logs (REVIEW.md, minor items 2026-12-14).
import fs from 'node:fs/promises';
import path from 'node:path';

// Chat of a room: one JSON line per entry, appended. Only the last entries are
// ever read back, so when a file passes `maxBytes` it is written anew with the
// entries kept in memory. Writes of one room run one after another (a rewrite
// must not lose an append in flight).
export class ChatFiles {
  constructor(dir, { maxBytes = 1024 * 1024, log = () => {} } = {}) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.log = log;
    this.queues = new Map(); // room -> promise of the last write
  }
  file(room) { return path.join(this.dir, room + '.jsonl'); }
  // entry: the new line; kept(): the entries to keep if the file is rewritten
  // (in order, the same objects as entry)
  append(room, entry, kept) {
    const prev = this.queues.get(room) || Promise.resolve();
    const next = prev.then(async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const f = this.file(room);
      await fs.appendFile(f, JSON.stringify(entry) + '\n');
      const { size } = await fs.stat(f);
      if (size <= this.maxBytes) return;
      const tmp = f + '.tmp';
      // up to this entry: the newer ones are still waiting to be appended
      const list = kept(), at = list.indexOf(entry);
      await fs.writeFile(tmp, list.slice(0, at + 1).map(e => JSON.stringify(e) + '\n').join(''));
      await fs.rename(tmp, f);
    }).catch(err => this.log('chat save failed', room, err.message));
    this.queues.set(room, next);
    next.then(() => { if (this.queues.get(room) === next) this.queues.delete(room); });
    return next;
  }
}

// Audit files ai-YYYYMMDD.jsonl older than `keepDays` days are deleted
// (0: kept for ever). -> the names deleted
export async function pruneAudit(dir, keepDays, now = Date.now()) {
  if (!(keepDays > 0)) return [];
  const cut = new Date(now - keepDays * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
  let names = [];
  try { names = await fs.readdir(dir); } catch { return []; }
  const gone = [];
  for (const n of names) {
    const m = /^ai-(\d{8})\.jsonl$/.exec(n);
    if (!m || m[1] >= cut) continue;
    try { await fs.unlink(path.join(dir, n)); gone.push(n); } catch { /* next time */ }
  }
  return gone;
}
