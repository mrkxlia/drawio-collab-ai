// Room = one diagram being edited together.
//
// The server never parses diagrams (draw.io's diff/patch code needs a DOM).
// It only orders operations: every op from a client gets the next sequence
// number and is relayed to everyone else. Clients apply ops in sequence
// order and rebase their own unacknowledged ops on top, which gives
// last-writer-wins per attribute in server order, so all clients converge.
//
// State kept per room:
//   snapshot  full XML at some seq (uploaded by clients, persisted to storage)
//   ops       ops after the snapshot (plus a tail kept for reconnect catch-up),
//             also appended to the op log so that a crash loses nothing
import crypto from 'node:crypto';

const OP_TAIL = 500;          // ops kept for reconnect catch-up
const TAIL_BYTES = 16 * 1024 * 1024; // ... and at most this much of them
// Edits waiting for a snapshot. Clients send one every few edits; a connection
// that only piles up edits is closed before it fills the memory and the disk.
const MAX_WAITING_BYTES = 100 * 1024 * 1024;
// ... and all rooms of the process together (ops are kept as the text that was
// received, so this is close to the memory they use)
const MAX_ALL_WAITING = Number(process.env.MAX_UNSAVED_MB || 512) * 1024 * 1024;
// A client that does not read its socket: data queued for it beyond this ends
// the connection, and a welcome is refused while all queues together are full.
const MAX_BUFFERED = 32 * 1024 * 1024;
const MAX_QUEUED_ALL = Number(process.env.MAX_QUEUED_MB || 512) * 1024 * 1024;
const RECENT_IDS = 2000;      // op ids remembered for de-duplication
const CURSOR_BATCH_MS = 50;   // cursor positions are sent in batches
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4',
  '#008080', '#9a6324', '#800000', '#808000', '#000075'];

export const EMPTY_XML =
  '<mxfile><diagram id="page-1" name="Page-1"><mxGraphModel><root>' +
  '<mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

// hash of a stored diagram (op log: which snapshot was being saved)
export const digest = xml => crypto.createHash('sha256').update(xml).digest('base64url');

// bytes of unsaved edits of all rooms, and of what is queued on all sockets
export const totals = { waiting: 0, queued: () => 0 };

// An op as kept in memory and in the op log: the JSON text sent to clients
// (parsed objects take many times the memory of their text).
export function storedOp(o, text) {
  const raw = o.t === 'op' && typeof text === 'string' ? text
    : JSON.stringify({ t: 'op', seq: o.seq, id: o.id, diff: o.diff, from: o.from, ...(o.sb ? { sb: o.sb } : {}) });
  return { seq: o.seq, id: o.id, from: o.from, raw };
}

export class Room {
  constructor(id, { storage, oplog = null, history = null, access = null, log = () => {}, maxMessage = 8 * 1024 * 1024 }) {
    this.id = id;
    this.maxMessage = maxMessage; // largest message a client may send (told in the welcome)
    this.storage = storage;
    this.oplog = oplog;
    this.history = history;
    this.access = access;
    this.log = log;
    this.clients = new Map();   // sid -> { ws, name, color, viewer }
    this.seq = 0;
    this.snapshot = { xml: EMPTY_XML, seq: 0 };
    this.ops = [];              // { seq, id, from, raw } (storedOp)
    this.sizes = new Map();     // seq -> bytes of the op
    this.opBytes = 0;           // all of this.ops
    this.recentIds = new Map(); // op id -> seq
    this.checks = new Map();    // seq -> { h, sid } reported first
    this.colorIdx = 0;
    this.saveTimer = null;
    this.noSnapshots = false;   // test hook
    this.ready = this.load();
    this.ready.catch(() => {}); // handled by whoever awaits it
  }

  // A storage error rejects (the room is not opened): starting from an empty
  // diagram would overwrite the real one with the first save. "No diagram yet"
  // is null, not an error.
  async load() {
    let xml;
    try {
      xml = await this.storage.load(this.id);
    } catch (e) {
      this.log('load failed', this.id, e.message);
      this.failed = true;
      throw e;
    }
    if (xml) this.snapshot = { xml, seq: 0 };
    // Ops that were confirmed after the last saved snapshot (crash recovery).
    try {
      const saved = this.oplog && await this.oplog.load(this.id);
      if (saved) {
        // the stored diagram already holds the ops up to "saving" (the server
        // stopped before the op log was compacted)
        let base = saved.snapshotSeq;
        if (saved.saving && xml && digest(xml) === saved.saving.sha) base = saved.saving.seq;
        // ops follow each other without a gap; one after a gap would be
        // applied to a state it was not made for
        let n = 0;
        while (n < saved.ops.length && saved.ops[n].seq <= base) n++;
        const ops = [];
        for (let i = n; i < saved.ops.length && saved.ops[i].seq === base + ops.length + 1; i++) ops.push(saved.ops[i]);
        if (n + ops.length < saved.ops.length) this.log('op log gap', this.id, 'after seq ' + (base + ops.length) + ', ' + (saved.ops.length - n - ops.length) + ' ops dropped');
        saved.snapshotSeq = base;
        saved.ops = ops;
        this.snapshot.seq = saved.snapshotSeq;
        this.ops = saved.ops;
        this.seq = saved.ops.length ? saved.ops[saved.ops.length - 1].seq : saved.snapshotSeq;
        for (const o of saved.ops) { this.recentIds.set(o.id, o.seq); this.count(o.seq, o.raw.length); }
        if (saved.ops.length) this.log('recovered', this.id, saved.ops.length + ' ops after seq ' + saved.snapshotSeq);
      }
    } catch (e) {
      this.log('op log load failed', this.id, e.message);
    }
  }

  send(ws, msg) {
    sendText(ws, JSON.stringify(msg));
  }

  broadcast(msg, exceptSid) {
    const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
    for (const [sid, c] of this.clients) {
      if (sid !== exceptSid) sendText(c.ws, data);
    }
  }

  // the room's edits leave the totals (the room is dropped)
  dispose() {
    totals.waiting -= this.opBytes;
    this.opBytes = 0;
  }

  peers() {
    return [...this.clients].map(([sid, c]) => ({ sid, name: c.name, color: c.color, viewer: c.viewer }));
  }

  join(sid, ws, name, since, viewer = false) {
    const color = COLORS[this.colorIdx++ % COLORS.length];
    this.clients.set(sid, { ws, name, color, viewer });
    const role = viewer ? 'view' : 'edit';
    const common = { t: 'welcome', sid, color, seq: this.seq, role, limit: this.maxMessage,
      links: this.access ? this.access.links(this.id, role) : null, peers: this.peers() };

    // Catch-up path: the client only missed a few ops.
    const first = this.ops.length ? this.ops[0].seq : this.seq + 1;
    let head, after;
    if (Number.isInteger(since) && since >= first - 1 && since <= this.seq) {
      head = JSON.stringify({ ...common, mode: 'catchup' });
      after = since;
    } else {
      // the snapshot (up to 8 MB) is escaped once, not for every join
      if (this.snapshotJson?.of !== this.snapshot) this.snapshotJson = { of: this.snapshot, text: JSON.stringify(this.snapshot) };
      head = JSON.stringify({ ...common, mode: 'full' }).slice(0, -1) + ',"snapshot":' + this.snapshotJson.text + '}';
      after = this.snapshot.seq;
    }
    // the stored ops are already JSON: joined as text, not serialized again
    const welcome = head.slice(0, -1) + ',"ops":[' + this.ops.filter(o => o.seq > after).map(o => o.raw).join(',') + ']}';
    if (welcome.length > 1024 * 1024 && totals.queued() + welcome.length > MAX_QUEUED_ALL) {
      this.clients.delete(sid);
      this.log('busy: welcome refused', this.id, sid);
      ws.close(1013, 'server busy');
      return false;
    }
    sendText(ws, welcome);
    this.broadcast({ t: 'peers', peers: this.peers() }, sid);
    return true;
  }

  leave(sid) {
    if (!this.clients.delete(sid)) return;
    if (this.cursorQueue) this.cursorQueue.delete(sid);
    this.broadcast({ t: 'leave', sid });
    this.broadcast({ t: 'peers', peers: this.peers() });
  }

  count(seq, bytes) {
    this.sizes.set(seq, bytes);
    this.opBytes += bytes;
    totals.waiting += bytes;
  }

  op(sid, msg, bytes = JSON.stringify(msg).length) {
    const c = this.clients.get(sid);
    if (!c || c.viewer || typeof msg.id !== 'string' || !msg.diff) return;

    // A resent op (after reconnect) that was already sequenced.
    if (this.recentIds.has(msg.id)) {
      this.send(c.ws, { t: 'ack', id: msg.id, seq: this.recentIds.get(msg.id) });
      return;
    }
    if (this.opBytes + bytes > MAX_WAITING_BYTES || totals.waiting + bytes > MAX_ALL_WAITING) {
      this.log('too many unsaved edits', this.id, sid);
      c.ws.close(1008, 'too many unsaved edits');
      return;
    }
    // serialized before it is stored: an op that cannot be sent never enters the room
    const seq = this.seq + 1;
    const op = storedOp({ seq, id: msg.id, diff: msg.diff, from: sid, ...(msg.sb ? { sb: msg.sb } : {}) });
    this.seq = seq;
    this.ops.push(op);
    this.count(seq, bytes);
    this.recentIds.set(msg.id, seq);
    if (this.recentIds.size > RECENT_IDS) {
      this.recentIds.delete(this.recentIds.keys().next().value);
    }
    // Write-behind (appends of a room are serialized): relaying does not wait
    // for the disk, a crash can only lose the last few milliseconds.
    // after a failed write the log has a gap: later ops are not appended
    // (a load would drop them anyway) until it is written anew from memory
    if (this.oplog && !this.oplogBroken) {
      this.oplog.append(this.id, op).catch(e => {
        this.log('op log append failed', this.id, e.message);
        this.oplogBroken = true;
        this.scheduleSave();
      });
    }
    this.trim();
    this.send(c.ws, { t: 'ack', id: msg.id, seq });
    this.broadcast(op.raw, sid);
  }

  snapshotFrom(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || c.viewer || typeof msg.xml !== 'string') return;
    if (!Number.isInteger(msg.seq) || msg.seq > this.seq || msg.seq < 0) return;
    if (msg.label != null) return this.saveVersion(c, msg);
    if (this.noSnapshots || msg.seq <= this.snapshot.seq) return;
    this.snapshot = { xml: msg.xml, seq: msg.seq };
    this.trim();
    this.scheduleSave();
  }

  // Named version ("save version as..."): kept in the history for good.
  async saveVersion(c, msg) {
    if (!this.history) return;
    try {
      const v = await this.history.save(this.id, msg.seq, msg.xml, msg.label || 'version');
      this.send(c.ws, { t: 'version', ok: true, version: v });
      this.broadcast({ t: 'history' });
    } catch (e) {
      this.log('version save failed', this.id, e.message);
      this.send(c.ws, { t: 'version', ok: false });
    }
  }

  // Every client reports a hash of its confirmed state at some seq. They must
  // all be equal. The first report is the reference; when a second client
  // disagrees, a third report decides who is wrong (majority), and a client
  // that differs from the majority is told to resync.
  check(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || !Number.isInteger(msg.seq) || msg.seq > this.seq || typeof msg.h !== 'string') return;
    let entry = this.checks.get(msg.seq);
    // A viewer is compared with the editors but has no vote: a view link must
    // not be able to make editors reload.
    if (c.viewer) {
      if (entry && entry.votes.size && !entry.votes.has(msg.h)) this.send(c.ws, { t: 'resync' });
      return;
    }
    if (!entry) {
      entry = { votes: new Map(), sids: new Map() };
      this.checks.set(msg.seq, entry);
      if (this.checks.size > 200) this.checks.delete(this.checks.keys().next().value);
    }
    // one vote each: a later report replaces the earlier one
    const before = entry.sids.get(sid);
    if (before === msg.h) return;
    if (before !== undefined) {
      entry.votes.set(before, entry.votes.get(before) - 1);
      if (!entry.votes.get(before)) entry.votes.delete(before);
    }
    entry.votes.set(msg.h, (entry.votes.get(msg.h) || 0) + 1);
    entry.sids.set(sid, msg.h);
    if (entry.votes.size < 2) return;
    // The hash reported most often wins; ties go to the first one reported.
    let best = null;
    for (const [h, n] of entry.votes) if (!best || n > entry.votes.get(best)) best = h;
    for (const [s, h] of entry.sids) {
      if (h !== best) {
        this.log('state mismatch', this.id, 'seq=' + msg.seq, 'client=' + s);
        this.mismatches = (this.mismatches || 0) + 1;
        const bad = this.clients.get(s);
        if (bad) this.send(bad.ws, { t: 'resync' });
        entry.sids.delete(s);
        entry.votes.set(h, entry.votes.get(h) - 1);
        if (!entry.votes.get(h)) entry.votes.delete(h);
      }
    }
  }

  trim() {
    // Keep every op after the snapshot, and before it a tail for catch-up.
    let i = 0;
    while (i < this.ops.length && this.ops[i].seq <= this.snapshot.seq &&
        (this.ops[i].seq <= this.seq - OP_TAIL || this.opBytes > TAIL_BYTES)) {
      const n = this.sizes.get(this.ops[i].seq) || 0;
      this.opBytes -= n;
      totals.waiting -= n;
      this.sizes.delete(this.ops[i].seq);
      i++;
    }
    if (i) this.ops.splice(0, i);
  }

  // Throttled, not debounced: during continuous editing the snapshot is still
  // saved at least every saveDelayMs. Remote storage (S3) uses a long
  // delay because every save creates a file version there.
  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), this.storage.saveDelayMs ?? 1000);
  }

  // Saves run one at a time per room: the save timer, the last person leaving
  // and shutdown can all ask at once, and an older snapshot must never be
  // written after a newer one.
  flush(opts) {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const run = (this.flushing || Promise.resolve()).then(() => this.flushNow(opts));
    this.flushing = run.catch(() => {});
    return run;
  }

  // Writes the op log anew from memory: the ops after seq (the stored diagram).
  async compactLog(seq) {
    const broken = this.oplogBroken;
    this.oplogBroken = false; // appends from now on go after the rewritten log
    try {
      await this.oplog.compact(this.id, seq, this.ops);
    } catch (e) {
      this.oplogBroken = this.oplogBroken || broken;
      throw e;
    }
  }

  async flushNow({ final = false } = {}) {
    if (this.dead || this.failed) return; // test hook: crashed / never loaded
    const snap = this.snapshot;
    if (snap !== this.savedSnapshot && snap.seq !== 0) {
      try {
        if (this.oplog) await this.oplog.markSaving(this.id, snap.seq, snap.xml);
        await this.storage.save(this.id, snap.xml);
        this.savedSnapshot = snap;
        if (this.oplog) await this.compactLog(snap.seq);
      } catch (e) {
        this.log('save failed', this.id, e.message);
        this.scheduleSave(); // retry later
        return;
      }
    }
    // a failed append and no new snapshot to save: the log is repaired here
    // (the stored diagram is at snapshot.seq, the ops after it are all in memory)
    if (this.oplogBroken && this.oplog && (snap === this.savedSnapshot || snap.seq === 0)) {
      try {
        await this.compactLog(snap.seq);
      } catch (e) {
        this.log('op log rewrite failed', this.id, e.message);
        this.scheduleSave();
        return;
      }
    }
    if (this.history && this.savedSnapshot) {
      try {
        if (await this.history.maybeAuto(this.id, this.savedSnapshot.seq, this.savedSnapshot.xml, final)) {
          this.broadcast({ t: 'history' });
        }
      } catch (e) {
        this.log('history save failed', this.id, e.message);
      }
    }
  }

  // Cursors are the bulk of the traffic (every user ~16/s). Only the latest
  // position of each user is kept and everybody gets one batch per
  // CURSOR_BATCH_MS: with 30 people that is 20 messages/s per browser
  // instead of ~300, and far fewer sends for the server.
  cursor(sid, pos) {
    const c = this.clients.get(sid);
    if (!c) return;
    if (!this.cursorQueue) this.cursorQueue = new Map();
    this.cursorQueue.set(sid, { sid, name: c.name, color: c.color, ...pos });
    if (!this.cursorTimer) {
      this.cursorTimer = setTimeout(() => {
        this.cursorTimer = null;
        const list = [...this.cursorQueue.values()];
        this.cursorQueue.clear();
        if (list.length) this.broadcast({ t: 'cursors', list });
      }, CURSOR_BATCH_MS);
    }
  }

  relay(sid, msg) {
    const c = this.clients.get(sid);
    if (!c) return;
    this.broadcast({ ...msg, sid, name: c.name, color: c.color }, sid);
  }
}

// A client that stopped reading is cut off instead of growing the server's memory.
function sendText(ws, data) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; }
  ws.send(data);
}
