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
//   ops       ops after the snapshot (plus a tail kept for reconnect catch-up)

const OP_TAIL = 500;          // ops kept for reconnect catch-up
const RECENT_IDS = 2000;      // op ids remembered for de-duplication
const COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4',
  '#008080', '#9a6324', '#800000', '#808000', '#000075'];

export const EMPTY_XML =
  '<mxfile><diagram id="page-1" name="Page-1"><mxGraphModel><root>' +
  '<mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';

export class Room {
  constructor(id, storage, log = () => {}) {
    this.id = id;
    this.storage = storage;
    this.log = log;
    this.clients = new Map();   // sid -> { ws, name, color }
    this.seq = 0;
    this.snapshot = { xml: EMPTY_XML, seq: 0 };
    this.ops = [];              // { seq, id, diff, from }
    this.recentIds = new Map(); // op id -> seq
    this.checks = new Map();    // seq -> state hash reported first
    this.colorIdx = 0;
    this.saveTimer = null;
    this.ready = this.load();
  }

  async load() {
    try {
      const xml = await this.storage.load(this.id);
      if (xml) this.snapshot = { xml, seq: 0 };
    } catch (e) {
      this.log('load failed', this.id, e.message);
    }
  }

  send(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  broadcast(msg, exceptSid) {
    const data = JSON.stringify(msg);
    for (const [sid, c] of this.clients) {
      if (sid !== exceptSid && c.ws.readyState === 1) c.ws.send(data);
    }
  }

  peers() {
    return [...this.clients].map(([sid, c]) => ({ sid, name: c.name, color: c.color, viewer: c.viewer }));
  }

  join(sid, ws, name, since, viewer = false) {
    const color = COLORS[this.colorIdx++ % COLORS.length];
    this.clients.set(sid, { ws, name, color, viewer });

    // Catch-up path: the client only missed a few ops.
    const first = this.ops.length ? this.ops[0].seq : this.seq + 1;
    let welcome;
    if (Number.isInteger(since) && since >= first - 1 && since <= this.seq) {
      welcome = { t: 'welcome', mode: 'catchup', sid, color, seq: this.seq,
        ops: this.ops.filter(o => o.seq > since), peers: this.peers() };
    } else {
      welcome = { t: 'welcome', mode: 'full', sid, color, seq: this.seq,
        snapshot: this.snapshot,
        ops: this.ops.filter(o => o.seq > this.snapshot.seq), peers: this.peers() };
    }
    this.send(ws, welcome);
    this.broadcast({ t: 'peers', peers: this.peers() }, sid);
  }

  leave(sid) {
    if (!this.clients.delete(sid)) return;
    this.broadcast({ t: 'leave', sid });
    this.broadcast({ t: 'peers', peers: this.peers() });
  }

  op(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || c.viewer || typeof msg.id !== 'string' || !msg.diff) return;

    // A resent op (after reconnect) that was already sequenced.
    if (this.recentIds.has(msg.id)) {
      this.send(c.ws, { t: 'ack', id: msg.id, seq: this.recentIds.get(msg.id) });
      return;
    }
    const seq = ++this.seq;
    this.ops.push({ seq, id: msg.id, diff: msg.diff, from: sid });
    this.recentIds.set(msg.id, seq);
    if (this.recentIds.size > RECENT_IDS) {
      this.recentIds.delete(this.recentIds.keys().next().value);
    }
    this.trim();
    this.send(c.ws, { t: 'ack', id: msg.id, seq });
    this.broadcast({ t: 'op', seq, diff: msg.diff, from: sid }, sid);
  }

  snapshotFrom(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || c.viewer || typeof msg.xml !== 'string') return;
    if (!Number.isInteger(msg.seq) || msg.seq <= this.snapshot.seq || msg.seq > this.seq) return;
    this.snapshot = { xml: msg.xml, seq: msg.seq };
    this.trim();
    this.scheduleSave();
  }

  // Every client reports a hash of its confirmed state at some seq. They must
  // all be equal; a client that differs from the first report is told to resync.
  check(sid, msg) {
    const c = this.clients.get(sid);
    if (!c || !Number.isInteger(msg.seq) || typeof msg.h !== 'string') return;
    const known = this.checks.get(msg.seq);
    if (!known) {
      this.checks.set(msg.seq, msg.h);
      if (this.checks.size > 200) this.checks.delete(this.checks.keys().next().value);
    } else if (known !== msg.h) {
      this.log('state mismatch', this.id, 'seq=' + msg.seq, 'client=' + sid);
      this.mismatches = (this.mismatches || 0) + 1;
      this.send(c.ws, { t: 'resync' });
    }
  }

  trim() {
    // Keep every op after the snapshot, and at least OP_TAIL ops for catch-up.
    const keepFrom = Math.min(this.snapshot.seq + 1, this.seq - OP_TAIL + 1);
    let i = 0;
    while (i < this.ops.length && this.ops[i].seq < keepFrom) i++;
    if (i) this.ops.splice(0, i);
  }

  // Throttled, not debounced: during continuous editing the snapshot is still
  // saved at least every saveDelayMs. Remote storage (SharePoint) uses a long
  // delay because every save creates a file version there.
  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), this.storage.saveDelayMs ?? 1000);
  }

  async flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const snap = this.snapshot;
    if (snap === this.savedSnapshot || snap.seq === 0) return; // nothing new
    try {
      await this.storage.save(this.id, snap.xml);
      this.savedSnapshot = snap;
    } catch (e) {
      this.log('save failed', this.id, e.message);
      this.scheduleSave(); // retry later
    }
  }

  relay(sid, msg) {
    const c = this.clients.get(sid);
    if (!c) return;
    this.broadcast({ ...msg, sid, name: c.name, color: c.color }, sid);
  }
}
