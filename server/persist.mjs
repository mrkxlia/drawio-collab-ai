// Local persistence that is independent of where the diagram itself is saved
// (STORAGE=file or graph): the op log and the version history. Both live in
// DATA_DIR, so a container needs a persistent volume there.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertRoomId } from './storage.mjs';

// ---------- op log ----------
// Every sequenced op is appended to data/oplog/<room>.jsonl before it is
// relayed, so a crash loses nothing that a client saw as confirmed. The first
// line records the seq of the snapshot the log continues from. When a newer
// snapshot is saved, the log is compacted to the ops after it.
//   {"snapshotSeq":120}
//   {"seq":121,"id":"ab12:7","diff":{...},"from":"x1y2"}
export class OpLog {
  constructor(dir) {
    this.dir = path.join(dir, 'oplog');
    this.chains = new Map(); // room -> promise (serializes writes per room)
  }
  file(id) { return path.join(this.dir, assertRoomId(id) + '.jsonl'); }

  // Runs writes of one room one after another.
  queue(id, fn) {
    const prev = this.chains.get(id) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(id, next.catch(() => {}));
    return next;
  }

  async load(id) {
    let text;
    try {
      text = await fs.readFile(this.file(id), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    let snapshotSeq = 0;
    const ops = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { break; } // torn last line after a crash
      if (Number.isInteger(rec.snapshotSeq)) snapshotSeq = rec.snapshotSeq;
      else if (Number.isInteger(rec.seq) && rec.seq > (ops.length ? ops[ops.length - 1].seq : snapshotSeq)) ops.push(rec);
    }
    return { snapshotSeq, ops };
  }

  append(id, op) {
    return this.queue(id, async () => {
      await fs.mkdir(this.dir, { recursive: true });
      try {
        await fs.access(this.file(id));
      } catch {
        await fs.writeFile(this.file(id), JSON.stringify({ snapshotSeq: 0 }) + '\n');
      }
      await fs.appendFile(this.file(id), JSON.stringify(op) + '\n');
    });
  }

  // The snapshot at snapshotSeq is safely stored: keep only later ops.
  compact(id, snapshotSeq, laterOps) {
    return this.queue(id, async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const lines = [JSON.stringify({ snapshotSeq })]
        .concat(laterOps.filter(o => o.seq > snapshotSeq).map(o => JSON.stringify(o)));
      const tmp = this.file(id) + '.tmp';
      await fs.writeFile(tmp, lines.join('\n') + '\n');
      await fs.rename(tmp, this.file(id));
    });
  }
}

// ---------- version history ----------
// data/history/<room>/<time>-<seq>[-<label>].drawio
// Automatic versions are taken at most every HISTORY_INTERVAL_SEC while the
// diagram changes; named versions are kept for good. Automatic versions are
// thinned out: all from the last day, then one per hour for a week, then one
// per day, at most HISTORY_MAX_AUTO in total.
const LABEL_RE = /[^\p{L}\p{N} _.-]/gu;

export class History {
  constructor(dir, env = process.env) {
    this.dir = path.join(dir, 'history');
    this.intervalMs = Number(env.HISTORY_INTERVAL_SEC ?? 300) * 1000;
    this.maxAuto = Number(env.HISTORY_MAX_AUTO || 200);
    this.last = new Map(); // room -> { time, seq } of the last automatic version
  }
  roomDir(id) { return path.join(this.dir, assertRoomId(id)); }

  static cleanLabel(label) {
    return String(label || '').replace(LABEL_RE, '').trim().slice(0, 60);
  }

  // Encodes the label so that file names stay portable.
  static fileName(time, seq, label) {
    const l = label ? '-' + Buffer.from(label).toString('base64url') : '';
    return `${time}-${seq}${l}.drawio`;
  }
  static parse(name) {
    const m = /^(\d+)-(\d+)(?:-([A-Za-z0-9_-]+))?\.drawio$/.exec(name);
    if (!m) return null;
    return { id: name.slice(0, -'.drawio'.length), time: Number(m[1]), seq: Number(m[2]),
      label: m[3] ? Buffer.from(m[3], 'base64url').toString() : null };
  }

  async list(id) {
    let names;
    try { names = await fs.readdir(this.roomDir(id)); } catch { return []; }
    return names.map(History.parse).filter(Boolean).sort((a, b) => b.time - a.time || b.seq - a.seq);
  }

  async get(id, versionId) {
    if (!/^\d+-\d+(?:-[A-Za-z0-9_-]+)?$/.test(versionId)) return null;
    try {
      return await fs.readFile(path.join(this.roomDir(id), versionId + '.drawio'), 'utf8');
    } catch { return null; }
  }

  async save(id, seq, xml, label = null, now = Date.now()) {
    label = label ? History.cleanLabel(label) || 'version' : null;
    const dir = this.roomDir(id);
    await fs.mkdir(dir, { recursive: true });
    const name = History.fileName(now, seq, label);
    await fs.writeFile(path.join(dir, name), xml, 'utf8');
    if (!label) {
      this.last.set(id, { time: now, seq });
      await this.thin(id, now);
    }
    return History.parse(name);
  }

  // Called on every diagram save: keeps an automatic version if the diagram
  // changed since the last one and enough time passed (force: when the room
  // empties or the server stops, the interval does not apply).
  async maybeAuto(id, seq, xml, force = false) {
    const now = Date.now();
    if (!this.last.has(id)) {
      const latest = (await this.list(id)).find(v => !v.label);
      this.last.set(id, latest ? { time: latest.time, seq: latest.seq } : { time: 0, seq: -1 });
    }
    const last = this.last.get(id);
    if (last.seq === seq) return null; // unchanged
    if (!force && now - last.time < this.intervalMs) return null;
    return this.save(id, seq, xml, null, now);
  }

  async thin(id, now) {
    const auto = (await this.list(id)).filter(v => !v.label); // newest first
    const keep = new Set();
    const buckets = new Set();
    for (const v of auto) {
      const age = now - v.time;
      let bucket;
      if (age < 86400e3) bucket = 'all:' + v.id;
      else if (age < 7 * 86400e3) bucket = 'h:' + Math.floor(v.time / 3600e3);
      else bucket = 'd:' + Math.floor(v.time / 86400e3);
      if (!buckets.has(bucket)) { buckets.add(bucket); keep.add(v.id); }
    }
    let kept = 0;
    for (const v of auto) {
      if (keep.has(v.id) && kept < this.maxAuto) { kept++; continue; }
      await fs.rm(path.join(this.roomDir(id), v.id + '.drawio'), { force: true });
    }
  }
}
