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
const MAX_WAITING_BYTES = Number(process.env.MAX_UNSAVED_PER_ROOM_MB || 100) * 1024 * 1024;
// ... and all rooms of the process together, and what one person (address or
// login) has sent in all rooms: one person alone cannot fill the process's
// share and block the edits of everybody else. Counted as the memory the
// stored text takes (memSize), not as the bytes received.
const MB = 1024 * 1024;
const MAX_ALL_WAITING = Number(process.env.MAX_UNSAVED_MB || 512) * MB;
const MAX_USER_WAITING = Number(process.env.MAX_UNSAVED_PER_USER_MB || 128) * MB;
// A client that does not read its socket: data queued for it beyond this ends
// the connection. When all queues together are full, a large welcome first
// cuts off the sockets with the most queued (clients that do not read).
// Diagram size: a snapshot larger than one message is sent in parts
// (snapshot-part) and put together here, up to this size.
export const MAX_DIAGRAM = Number(process.env.MAX_DIAGRAM_MB || 64) * MB;
const PART_TIMEOUT_MS = 60 * 1000;   // a snapshot in parts that stops coming is dropped
// (plus the welcome it got: that holds the whole diagram, which can be larger)
const MAX_BUFFERED = 32 * MB;
const MAX_QUEUED_ALL = Number(process.env.MAX_QUEUED_MB || 512) * MB;
// Snapshots of all rooms in memory (up to MAX_DIAGRAM each, a copy for
// joins, and snapshots being put together from parts)
const MAX_SNAPSHOTS = Number(process.env.MAX_SNAPSHOTS_MB || 1024) * MB;
const RECENT_IDS = 2000;      // op ids remembered for de-duplication
const CURSOR_BATCH_MS = 50;   // cursor positions are sent in batches
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4',
  '#008080', '#9a6324', '#800000', '#808000', '#000075'];

export const EMPTY_XML =
  '<mxfile><diagram id="page-1" name="Page-1"><mxGraphModel><root>' +
  '<mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

// hash of a stored diagram (op log: which snapshot was being saved)
export const digest = xml => crypto.createHash('sha256').update(xml).digest('base64url');

// Memory a string takes in V8: one byte per character, two when any character
// is above U+00FF (the whole string is then stored with two bytes each).
export const memSize = s => s.length * (/[^\x00-\xff]/.test(s) ? 2 : 1);

// Process-wide budgets. waiting: unsaved edits of all rooms (byWho: per
// person), snapshots: snapshot text of all rooms; sockets: all open sockets
// (set by server.mjs), evict(bytes): drops rooms nobody is in (server.mjs).
export const totals = { waiting: 0, byWho: new Map(), snapshots: 0, sockets: () => [], evict: () => {} };

// what is queued on all open sockets
export function queued() {
  let n = 0;
  for (const ws of totals.sockets()) if (ws.readyState === 1) n += ws.bufferedAmount;
  return n;
}

// Makes room for `need` more queued bytes: the sockets with the most queued
// (more than 1 MB: clients that do not read) are cut off, largest first.
// -> whether it fits now
export function shed(need) {
  let total = queued();
  if (total + need <= MAX_QUEUED_ALL) return true;
  const big = [...totals.sockets()].filter(ws => ws.readyState === 1 && ws.bufferedAmount > MB)
    .sort((a, b) => b.bufferedAmount - a.bufferedAmount);
  for (const ws of big) {
    if (total + need <= MAX_QUEUED_ALL) break;
    total -= ws.bufferedAmount;
    ws.terminate();
  }
  return total + need <= MAX_QUEUED_ALL;
}

// Drops rooms that nobody is in and whose state is saved, oldest first, until
// `bytes` of snapshots are freed or `count` rooms are dropped. rooms: id -> Room
export function evictIdle(rooms, { bytes = 0, count = 0 } = {}) {
  let freed = 0, dropped = 0;
  for (const [id, r] of rooms) {
    if (freed >= bytes && dropped >= count) break;
    if (!r.idle()) continue;
    freed += r.snapBytes;
    dropped++;
    r.dispose();
    rooms.delete(id);
  }
  return { freed, dropped };
}

function addWho(who, bytes) {
  const n = (totals.byWho.get(who) || 0) + bytes;
  if (n > 0) totals.byWho.set(who, n); else totals.byWho.delete(who);
}

// An op as kept in memory and in the op log: the JSON text sent to clients
// (parsed objects take many times the memory of their text).
export function storedOp(o, text) {
  const raw = o.t === 'op' && typeof text === 'string' ? text
    : JSON.stringify({ t: 'op', seq: o.seq, id: o.id, diff: o.diff, from: o.from, ...(o.sb ? { sb: o.sb } : {}) });
  return { seq: o.seq, id: o.id, from: o.from, raw };
}

export class Room {
  constructor(id, { storage, oplog = null, history = null, access = null, log = () => {}, maxMessage = 8 * 1024 * 1024,
    maxClients = 50, maxPerUser = 0, editorSlots = 10, maxDiagram = MAX_DIAGRAM } = {}) {
    this.id = id;
    this.maxMessage = maxMessage; // largest message a client may send (told in the welcome)
    this.maxDiagram = maxDiagram; // largest snapshot, sent in parts (told in the welcome)
    this.parts = null;          // a snapshot coming in parts: { sid, seq, label, chunks, bytes, at }
    // Too many unsaved edits (the diagram cannot be saved): edits are refused
    // until a snapshot is saved, the clients show the room as read-only.
    this.full = false;
    this.maxWaiting = MAX_WAITING_BYTES;
    // connections: in all, from one person, and kept free for editors (a view
    // link must not be able to lock the editors out)
    this.limits = { clients: maxClients, perUser: maxPerUser, editorSlots: Math.min(editorSlots, maxClients) };
    this.storage = storage;
    this.oplog = oplog;
    this.history = history;
    this.access = access;
    this.log = log;
    this.clients = new Map();   // sid -> { ws, name, color, viewer, who }
    this.seq = 0;
    this.snapshot = { xml: EMPTY_XML, seq: 0 };
    this.snapBytes = 0;         // memory of the snapshot (and its copy for joins), in totals.snapshots
    this.ops = [];              // { seq, id, from, raw } (storedOp)
    this.sizes = new Map();     // seq -> { bytes, who } of the op
    this.opBytes = 0;           // all of this.ops
    this.tailBytes = 0;         // ... of them those already in the snapshot (kept for catch-up)
    this.tailOf = 0;            // the snapshot seq tailBytes was counted for
    this.recentIds = new Map(); // op id -> seq
    this.checks = new Map();    // seq -> { h, sid } reported first
    this.colorIdx = 0;
    this.saveTimer = null;
    this.joining = 0;           // connections waiting for the room to load (server.mjs)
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
    if (xml) this.setSnapshot({ xml, seq: 0 });
    // nothing stored yet: opening it makes a new room (server.mjs: StorageQuota)
    this.isNew = !xml;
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
        for (const o of saved.ops) { this.recentIds.set(o.id, o.seq); this.count(o.seq, memSize(o.raw), ''); }
        if (saved.ops.length) this.isNew = false;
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

  // the room's edits and snapshot leave the totals (the room is dropped)
  dispose() {
    for (const { bytes, who } of this.sizes.values()) addWho(who, -bytes);
    this.sizes.clear();
    totals.waiting -= this.opBytes;
    this.opBytes = 0;
    totals.snapshots -= this.snapBytes;
    this.snapBytes = 0;
    this.snapshotJson = null;
    this.dropParts();
  }

  // nobody is in the room or on the way in, and everything is saved: it can
  // be dropped (a connection still loading it would otherwise join a room
  // that is gone while the next one gets a second room of the same name)
  idle() {
    return this.clients.size === 0 && this.joining === 0 && !this.saveTimer && !this.oplogBroken &&
      (this.snapshot.seq === 0 || this.snapshot === this.savedSnapshot);
  }

  // the snapshot and the memory it takes (with the copy for joins)
  setSnapshot(snap) {
    this.snapshot = snap;
    this.snapshotJson = null;
    this.resizeSnapshot();
  }
  resizeSnapshot() {
    const n = memSize(this.snapshot.xml) + (this.snapshotJson ? memSize(this.snapshotJson.text) : 0);
    totals.snapshots += n - this.snapBytes;
    this.snapBytes = n;
  }

  // Why a new connection may not join (null: it may). who: the person
  // (address or login) behind it.
  admit(viewer, who) {
    let same = 0, viewers = 0;
    for (const c of this.clients.values()) { if (c.who === who) same++; if (c.viewer) viewers++; }
    if (this.clients.size >= this.limits.clients) return 'room full';
    if (viewer && viewers >= this.limits.clients - this.limits.editorSlots) return 'room full';
    if (this.limits.perUser > 0 && same >= this.limits.perUser) return 'too many connections';
    return null;
  }

  peers() {
    return [...this.clients].map(([sid, c]) => ({ sid, name: c.name, color: c.color, viewer: c.viewer }));
  }

  join(sid, ws, name, since, viewer = false, who = '') {
    const color = COLORS[this.colorIdx++ % COLORS.length];
    this.clients.set(sid, { ws, name, color, viewer, who });
    const role = viewer ? 'view' : 'edit';
    const common = { t: 'welcome', sid, color, seq: this.seq, role, limit: this.maxMessage,
      diagramLimit: this.maxDiagram, ...(this.full ? { full: true } : {}),
      // links it may hand out: valid no longer than its own
      links: this.access ? this.access.links(this.id, role, this.access.expiry(0, ws.exp || 0)) : null, peers: this.peers() };

    // Catch-up path: the client only missed a few ops.
    const first = this.ops.length ? this.ops[0].seq : this.seq + 1;
    let head, after;
    if (Number.isInteger(since) && since >= first - 1 && since <= this.seq) {
      head = JSON.stringify({ ...common, mode: 'catchup' });
      after = since;
    } else {
      // the snapshot (up to 8 MB) is escaped once, not for every join
      if (this.snapshotJson?.of !== this.snapshot) {
        this.snapshotJson = { of: this.snapshot, text: JSON.stringify(this.snapshot) };
        this.resizeSnapshot();
      }
      head = JSON.stringify({ ...common, mode: 'full' }).slice(0, -1) + ',"snapshot":' + this.snapshotJson.text + '}';
      after = this.snapshot.seq;
    }
    // the stored ops are already JSON: joined as text, not serialized again
    const welcome = head.slice(0, -1) + ',"ops":[' + this.ops.filter(o => o.seq > after).map(o => o.raw).join(',') + ']}';
    if (welcome.length > MB && !shed(welcome.length)) {
      this.clients.delete(sid);
      this.log('busy: welcome refused', this.id, sid);
      ws.close(1013, 'server busy');
      return false;
    }
    ws.allowance = welcome.length > MB ? Buffer.byteLength(welcome) : welcome.length;
    sendText(ws, welcome);
    this.broadcast({ t: 'peers', peers: this.peers() }, sid);
    return true;
  }

  leave(sid) {
    if (!this.clients.delete(sid)) return;
    if (this.cursorQueue) this.cursorQueue.delete(sid);
    if (this.parts?.sid === sid) this.dropParts();
    // the copy for joins is made again by the next one
    if (!this.clients.size && this.snapshotJson) { this.snapshotJson = null; this.resizeSnapshot(); }
    this.broadcast({ t: 'leave', sid });
    this.broadcast({ t: 'peers', peers: this.peers() });
  }

  count(seq, bytes, who) {
    this.sizes.set(seq, { bytes, who });
    this.opBytes += bytes;
    totals.waiting += bytes;
    addWho(who, bytes);
  }

  op(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || c.viewer || typeof msg.id !== 'string' || !msg.diff) return;

    // A resent op (after reconnect) that was already sequenced.
    if (this.recentIds.has(msg.id)) {
      this.send(c.ws, { t: 'ack', id: msg.id, seq: this.recentIds.get(msg.id) });
      return;
    }
    // serialized before it is stored: an op that cannot be sent never enters the room
    const seq = this.seq + 1;
    const op = storedOp({ seq, id: msg.id, diff: msg.diff, from: sid, ...(msg.sb ? { sb: msg.sb } : {}) });
    // what it takes in memory (the stored text can be longer than what was
    // received: numbers like 1e20 are written out)
    const bytes = memSize(op.raw);
    // The room is full: the edit is refused, the connection stays (and so do
    // the edits it already has in flight: refused until it says it has
    // dropped them). Everybody is told the room is read-only for now.
    if (c.blocked || this.full || this.opBytes - this.tailBytes + bytes > this.maxWaiting) {
      const wasBlocked = c.blocked;
      c.blocked = true;
      this.send(c.ws, { t: 'refused', id: msg.id });
      if (!this.full && !wasBlocked) {
        this.full = true;
        this.log('room full: edits refused until saved', this.id, sid);
        this.broadcast({ t: 'full', on: true });
      }
      return;
    }
    if (totals.waiting + bytes > MAX_ALL_WAITING ||
        (totals.byWho.get(c.who) || 0) + bytes > MAX_USER_WAITING) {
      this.log('too many unsaved edits', this.id, sid);
      c.ws.close(1008, 'too many unsaved edits');
      return;
    }
    this.seq = seq;
    this.ops.push(op);
    this.count(seq, bytes, c.who);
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
    if (memSize(msg.xml) > this.maxDiagram) {
      this.log('snapshot refused: diagram too large', this.id, sid);
      return;
    }
    // all snapshots together are limited: rooms nobody is in make way first
    const grow = memSize(msg.xml) - this.snapBytes;
    if (grow > 0 && totals.snapshots + grow > MAX_SNAPSHOTS) {
      totals.evict(totals.snapshots + grow - MAX_SNAPSHOTS);
      if (totals.snapshots + grow > MAX_SNAPSHOTS) {
        this.log('snapshot refused: memory full', this.id, sid);
        return;
      }
    }
    this.setSnapshot({ xml: msg.xml, seq: msg.seq });
    this.trim();
    this.scheduleSave();
  }

  // A part of a snapshot larger than one message. Parts come in order from
  // one connection; one snapshot per room is put together at a time.
  snapshotPart(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || c.viewer) return;
    const now = Date.now();
    let p = this.parts;
    if (msg.i === 0) {
      if (p && p.sid !== sid && now - p.at < PART_TIMEOUT_MS) return;
      this.dropParts();
      p = this.parts = { sid, seq: msg.seq, label: msg.label, chunks: [], bytes: 0, at: now };
    } else if (!p || p.sid !== sid || p.seq !== msg.seq || p.chunks.length !== msg.i) {
      if (p?.sid === sid) this.dropParts();
      return;
    }
    const bytes = memSize(msg.data);
    if (p.bytes + bytes > this.maxDiagram) {
      this.log('snapshot refused: diagram too large', this.id, sid);
      this.dropParts();
      return;
    }
    if (totals.snapshots + bytes > MAX_SNAPSHOTS) {
      totals.evict(totals.snapshots + bytes - MAX_SNAPSHOTS);
      if (totals.snapshots + bytes > MAX_SNAPSHOTS) {
        this.log('snapshot refused: memory full', this.id, sid);
        this.dropParts();
        return;
      }
    }
    p.chunks.push(msg.data);
    p.bytes += bytes;
    totals.snapshots += bytes;
    p.at = now;
    if (!msg.last) return;
    const xml = p.chunks.join('');
    this.dropParts();
    this.snapshotFrom(sid, { xml, seq: p.seq, ...(p.label != null ? { label: p.label } : {}) });
  }

  dropParts() {
    if (!this.parts) return;
    totals.snapshots -= this.parts.bytes;
    this.parts = null;
  }

  // the client has dropped its refused edits: its next ones are its own again
  resume(sid) {
    const c = this.clients.get(sid);
    if (c) c.blocked = false;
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
      const n = this.sizes.get(this.ops[i].seq);
      if (n) {
        this.opBytes -= n.bytes;
        totals.waiting -= n.bytes;
        addWho(n.who, -n.bytes);
        this.sizes.delete(this.ops[i].seq);
      }
      i++;
    }
    if (i) this.ops.splice(0, i);
    // what of the kept ops is already in the snapshot (at most the tail)
    if (i || this.tailOf !== this.snapshot.seq) {
      this.tailOf = this.snapshot.seq;
      let t = 0;
      for (const o of this.ops) {
        if (o.seq > this.snapshot.seq) break;
        t += this.sizes.get(o.seq)?.bytes || 0;
      }
      this.tailBytes = t;
    }
    // saved: edits are taken again (with room to spare, so that it does not
    // switch back and forth)
    if (this.full && this.opBytes - this.tailBytes < this.maxWaiting * 0.9) {
      this.full = false;
      this.log('room full: edits taken again', this.id);
      this.broadcast({ t: 'full', on: false });
    }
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
  if (ws.bufferedAmount > MAX_BUFFERED + (ws.allowance || 0)) { ws.terminate(); return; }
  ws.send(data);
}
