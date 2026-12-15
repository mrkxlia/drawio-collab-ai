// Single process: serves the draw.io web app, the room pages and the /rt WebSocket.
import http from 'node:http';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, totals, evictIdle } from './rooms.mjs';
import { createStorage, assertRoomId } from './storage.mjs';
import { OpLog, History } from './persist.mjs';
import { createAccess } from './access.mjs';
import { validateMessage, RateLimiter } from './validate.mjs';
import { createAi } from './ai/index.mjs';
import { clientAddress, addressKey, Limits } from './ai/limits.mjs';
import { StorageQuota, dirBytes } from './quota.mjs';
import { verifyAlbJwt, albKeyFetcher } from './alb.mjs';
import { catalogVersion } from './ai/shapes.mjs';
import { setMockScript, mockLog } from './ai/mock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DRAWIO_DIR = path.resolve(ROOT, process.env.DRAWIO_DIR || 'drawio-webapp');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const TEST_HOOKS = process.env.COLLAB_TEST_HOOKS === '1';
const TRUST_ALB = process.env.TRUST_ALB_HEADERS === '1';
// Reverse proxies in front that add to X-Forwarded-For (Caddy, nginx: 1). The
// address is only used to tell people apart for the AI limits.
const TRUST_PROXY = Math.max(0, Math.floor(Number(process.env.TRUST_PROXY || (TRUST_ALB ? 1 : 0))) || 0);
const MAX_MSG = 8 * 1024 * 1024;
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS_PER_ROOM || 50);
// connections to one room from one person (address or login; 0: no limit, as
// many people behind one NAT address share it), and slots of a room that only
// editors can take (a view link cannot lock the editors out)
const MAX_PER_USER = Number(process.env.MAX_CLIENTS_PER_USER || 0);
const EDITOR_SLOTS = Number(process.env.EDITOR_SLOTS || 10);
// rooms in memory (rooms nobody is in make way for new ones)
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
// Origins allowed to open the WebSocket. Empty = same host as the request.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
// Extra image sources allowed by the CSP, e.g. "https://intranet.example.com"
const CSP_IMG_EXTRA = process.env.CSP_IMG_SRC || '';

// Wire protocol of collab-client.js <-> this server. Bump on incompatible changes.
export const COLLAB_PROTOCOL = 4;
// Version of the draw.io build being served. Clients running another build
// (e.g. a tab opened before an upgrade) are refused: patch semantics change
// between draw.io releases and mixed clients can corrupt the shared state
// (draw.io's own realtime does the same with DrawioFileSync.PROTOCOL).
const DRAWIO_VERSION = (() => {
  try {
    const m = /EditorUi\.VERSION="([^"]+)"/.exec(readFileSync(path.join(DRAWIO_DIR, 'js/app.min.js'), 'latin1'));
    return m ? m[1] : null;
  } catch { return null; }
})();

const log = (...a) => console.log(new Date().toISOString(), ...a);
const storage = await createStorage(process.env, DATA_DIR);
const oplog = new OpLog(DATA_DIR);
// versions next to the diagrams (S3 when STORAGE=s3, else DATA_DIR/history)
const history = new History(DATA_DIR, process.env, storage.history || null);
// link generations (revoked links) are kept next to the versions
const access = await createAccess(process.env, DATA_DIR, history.blobs);
// new rooms stop when the stored rooms or bytes reach their limit (docs/adr/0006)
const quota = new StorageQuota({ log, measure: async () => {
  const s = await storage.usage();
  return { rooms: s.rooms, bytes: s.bytes + await dirBytes(DATA_DIR) };
} });
await quota.start();
const rooms = new Map();
// AI chat (off unless AI_PROVIDER or ANTHROPIC_API_KEY is set, see docs/AI.md)
const ai = await createAi(process.env, { dataDir: DATA_DIR, log, testHooks: TEST_HOOKS,
  broadcast: (roomId, msg) => { const r = rooms.get(roomId); if (r) r.broadcast(msg); } });
// the AI's shape catalog is built from draw.io's sidebar: after a draw.io
// update it must be rebuilt (npm run build-shapes), or the AI uses old styles
if (ai.enabled && DRAWIO_VERSION && catalogVersion() && catalogVersion().replace(/^v/, '') !== DRAWIO_VERSION) {
  log(`WARNING: the AI shape catalog is from draw.io ${catalogVersion()}, draw.io is ${DRAWIO_VERSION}: run npm run build-shapes`);
}
let refuseUntil = 0; // test hook: simulate an outage
let denyUntil = 0;   // test hook: simulate an expired login session
let denyRedirect = false; // (answered with a redirect to the sign-in page, as by the ALB)

// a dropped room's unsaved edits leave the process-wide total
function dropRoom(id, room) {
  if (rooms.get(id) !== room) return;
  room.dispose();
  rooms.delete(id);
}
function dropAllRooms() {
  for (const r of rooms.values()) r.dispose();
  rooms.clear();
}

// null: too many rooms in memory and none can be dropped
function getRoom(id) {
  let r = rooms.get(id);
  if (!r) {
    if (rooms.size >= MAX_ROOMS && !evictIdle(rooms, { count: rooms.size - MAX_ROOMS + 1 }).dropped) return null;
    r = new Room(id, { storage, oplog, history, access, log, maxMessage: MAX_MSG,
      maxClients: MAX_CLIENTS, maxPerUser: MAX_PER_USER, editorSlots: EDITOR_SLOTS });
    rooms.set(id, r);
  }
  return r;
}
totals.evict = bytes => evictIdle(rooms, { bytes });
// a room that nobody joined after all is dropped after a while (not at once:
// another connection may be loading it)
const JOIN_DROP_MS = Number(process.env.JOIN_DROP_MS || 60_000);
function dropLater(id, room) {
  setTimeout(() => { if (room.clients.size === 0) dropRoom(id, room); }, JOIN_DROP_MS).unref();
}
// the client's value for the log: on one line, short
const forLog = v => JSON.stringify(String(v ?? '').slice(0, 100));

// ---------- identity ----------
// Behind an AWS ALB with an "authenticate-cognito" (or OIDC) rule: the signed
// x-amzn-oidc-data header (server/alb.mjs).
const albKeyOf = albKeyFetcher(process.env.AWS_REGION);
const albIdentity = req => verifyAlbJwt(req.headers['x-amzn-oidc-data'], { arn: process.env.ALB_ARN, keyOf: albKeyOf });

async function identify(req, url) {
  if (Date.now() < denyUntil) return null;
  if (TRUST_ALB) {
    return await albIdentity(req).catch(() => null); // null = reject
  }
  // PoC fallback: self-declared name (no authentication)
  const name = (url.searchParams.get('name') || '').replace(/\p{C}/gu, '').slice(0, 40) || 'guest'; // (no line breaks in the log)
  return { name };
}

if (TRUST_ALB && (!process.env.ALB_ARN || !process.env.AWS_REGION)) {
  console.error('TRUST_ALB_HEADERS=1 needs ALB_ARN and AWS_REGION');
  process.exit(1);
}

// Cross-Site WebSocket Hijacking: browsers send cookies (e.g. the ALB session
// cookie, SameSite=None) with a WebSocket opened by any site, so the Origin
// must be checked. A missing Origin (non-browser client) is refused too.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (ALLOWED_ORIGINS.length) return ALLOWED_ORIGINS.includes(origin);
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.gif': 'image/gif', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.xml', '.txt']);
const gzip = promisify(zlib.gzip);
const gzCache = new Map(); // file -> { key, buf }

// Content-Security-Policy for every HTML page. draw.io's own production policy
// (Devel.js) without the cloud integrations: scripts only from this origin,
// no external connections, images only from here unless CSP_IMG_SRC adds hosts.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${CSP_IMG_EXTRA}`.trim(),
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "worker-src 'self' blob:",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

async function sendFile(req, res, file, { cache = 'no-cache', headers = {} } = {}) {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error('not file');
    const ext = path.extname(file).toLowerCase();
    // draw.io keeps the same bundle file names across releases: browsers must
    // revalidate, or users keep running an old build after an upgrade.
    const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    const h = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cache,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      // COOP: a page of another site that opened this one loses its handle
      // to it (draw.io's embed messages answer whoever opened the window)
      ...(ext === '.html' ? { 'Content-Security-Policy': CSP, 'Cross-Origin-Opener-Policy': 'same-origin' } : {}),
      ...headers,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, h);
      return res.end();
    }
    if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      // one compressed copy per file, shared by all responses (requests at
      // the same time wait for the same compression)
      let c = gzCache.get(file);
      if (!c || c.key !== etag) {
        c = { key: etag, buf: fs.readFile(file).then(b => gzip(b, { level: 6 })) };
        gzCache.set(file, c);
        c.buf.catch(() => { if (gzCache.get(file) === c) gzCache.delete(file); });
      }
      const body = await c.buf;
      h['Content-Encoding'] = 'gzip';
      h.Vary = 'Accept-Encoding';
      h['Content-Length'] = body.length;
      res.writeHead(200, h);
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    // streamed: a client that does not read holds a small buffer, not the file
    h['Content-Length'] = st.size;
    res.writeHead(200, h);
    if (req.method === 'HEAD') return res.end();
    await pipeline(createReadStream(file), res).catch(() => {});
  } catch {
    if (res.headersSent) return res.destroy();
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  }
}

function safeJoin(base, rel) {
  const p = path.normalize(path.join(base, rel));
  return p.startsWith(base + path.sep) || p === base ? p : null;
}

const OVERRIDES = {
  '/drawio/js/PreConfig.js': 'PreConfig.js',
  '/drawio/js/PostConfig.js': 'PostConfig.js',
};

const server = http.createServer(async (req, res) => {
  try { await route(req, res); } catch (e) {
    log('request failed', req.url.split('?')[0], e.message); // without the link key
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }

  if (TEST_HOOKS && p.startsWith('/__test/')) return testHook(p, url, res, req);

  if (p === '/') return sendFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
  if (/^\/r\/[A-Za-z0-9_-]{1,64}$/.test(p)) return sendFile(req, res, path.join(PUBLIC_DIR, 'room.html'));
  if (p === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (p.startsWith('/api/')) return api(req, res, p, url);
  if (p.startsWith('/collab/')) {
    const f = safeJoin(PUBLIC_DIR, p.slice('/collab/'.length));
    return sendFile(req, res, f || '');
  }
  if (OVERRIDES[p]) return sendFile(req, res, path.join(PUBLIC_DIR, OVERRIDES[p]));
  if (p.startsWith('/drawio/')) {
    const f = safeJoin(DRAWIO_DIR, p.slice('/drawio/'.length) || 'index.html');
    return sendFile(req, res, f || '');
  }
  res.writeHead(404); res.end('not found');
}

// ---------- HTTP API ----------
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

// Same-origin check for requests that change something (CSRF): browsers send
// Origin on POST; a missing or foreign Origin is refused.
const sameOrigin = req => originAllowed(req);

// Bytes of request bodies being received, per person and in all: a client
// that sends slowly holds little, one that sends a lot is limited.
const RECEIVING = { person: 96 * 1024 * 1024, all: 384 * 1024 * 1024 };
const receiving = new Map(); // who -> bytes
let receivingAll = 0;
const BODY_MS = Number(process.env.BODY_TIMEOUT_MS || 120_000); // the whole body, at most

// JSON request body, at most `limit` bytes (null when too large, too slow,
// over the receiving budget or invalid). who: the person, for the budget.
function readJson(req, limit, who = '') {
  return new Promise(resolve => {
    let size = 0, done = false;
    const chunks = [];
    const finish = v => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      receivingAll -= size;
      const left = (receiving.get(who) || 0) - size;
      if (left > 0) receiving.set(who, left); else receiving.delete(who);
      resolve(v);
    };
    const timer = setTimeout(() => { finish(null); req.destroy(); }, BODY_MS);
    req.on('data', c => {
      if (done) return;
      const mine = (receiving.get(who) || 0) + c.length;
      if (size + c.length > limit || mine > RECEIVING.person || receivingAll + c.length > RECEIVING.all) {
        finish(null); req.destroy(); return;
      }
      size += c.length;
      receivingAll += c.length;
      receiving.set(who, mine);
      chunks.push(c);
    });
    req.on('end', () => {
      let v = null;
      try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
      finish(v);
    });
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
  });
}

// Requests with files that are being read (after they were received): so
// many per person and in all, or a few clients could fill the memory.
const UPLOADS = { person: 6, all: 24 };
const uploads = new Map(); // who -> count
let uploadsAll = 0;
function uploadSlot(who) {
  const n = uploads.get(who) || 0;
  if (n >= UPLOADS.person || uploadsAll >= UPLOADS.all) return null;
  uploads.set(who, n + 1);
  uploadsAll++;
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    uploadsAll--;
    const left = uploads.get(who) - 1;
    if (left) uploads.set(who, left); else uploads.delete(who);
  };
}

async function api(req, res, p, url) {
  const id = await identify(req, url);
  if (!id && denyRedirect && Date.now() < denyUntil) {
    // test hook: like ALB + Cognito, an expired login is sent to the sign-in page
    res.writeHead(302, { Location: 'https://signin.invalid/login' }); return res.end();
  }
  if (p === '/api/me') return id ? json(res, 200, { name: id.name }) : json(res, 401, {});
  if (!id) return json(res, 401, { error: 'unauthorized' });
  if (p === '/api/config') return json(res, 200, { access: access.mode, ai: ai.config() });

  // /api/rooms/<room>/ai[/chat | /<run>]: AI chat of the room
  const mai = /^\/api\/rooms\/([A-Za-z0-9_-]{1,64})\/ai(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(p);
  if (mai) {
    if (!ai.enabled) return json(res, 404, { error: 'AI is not enabled' });
    const role = await access.role(mai[1], url.searchParams);
    if (!role) return json(res, 403, { error: 'forbidden' });
    // anyone in the room may read the chat
    if (mai[2] === 'chat' && req.method === 'GET') return json(res, 200, { entries: await ai.chat(mai[1]), session: await ai.session(mai[1]),
      instructions: await ai.instructions(mai[1]), adminInstructions: ai.adminInstructions });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden' });
    // viewers (view links) cannot use the AI
    if (role !== 'edit' || url.searchParams.get('view') === '1') return json(res, 403, { error: 'read only' });
    // a request may carry attached files (20 MB, base64) next to the diagram
    const user = { ...id, ip: clientAddress(req, TRUST_PROXY) };
    if (!mai[2] || mai[2] === 'estimate') {
      // the slot is taken once the body is here: a client that sends slowly
      // holds no slot (only its share of the receiving budget)
      const body = await readJson(req, 32 * 1024 * 1024, Limits.key(user));
      if (!body) return json(res, 413, { error: 'body too large or not JSON' });
      const filesRead = uploadSlot(Limits.key(user));
      if (!filesRead) return json(res, 429, { error: 'files_busy' });
      try {
        if (!mai[2]) return await ai.run(req, res, { room: mai[1], user, body, filesRead });
        return await ai.estimate(req, res, { room: mai[1], body });
      } finally { filesRead(); }
    }
    const body = await readJson(req, 256 * 1024, Limits.key(user));
    if (!body) return json(res, 413, { error: 'body too large or not JSON' });
    // the room's instructions and meeting notes are kept per room: only for a
    // room somebody is in (not for any name a script makes up)
    if ((mai[2] === 'session' || mai[2] === 'instructions') && !rooms.get(mai[1])?.clients.size) {
      return json(res, 409, { error: 'room not open' });
    }
    if (mai[2] === 'session') return ai.sessionAction(req, res, { room: mai[1], user: id, body });
    if (mai[2] === 'instructions') return ai.setInstructions(req, res, { room: mai[1], user: id, body });
    return ai.report(req, res, { room: mai[1], runId: mai[2], user: id, body });
  }

  // POST /api/rooms -> a new room with a random name and its links
  if (p === '/api/rooms' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden' });
    const room = crypto.randomBytes(9).toString('base64url');
    return json(res, 200, { room, links: access.links(room, 'edit', access.expiry()) });
  }

  // /api/rooms/<room>/access -> the role of this link and the links it may share
  const ma = /^\/api\/rooms\/([A-Za-z0-9_-]{1,64})\/access$/.exec(p);
  if (ma) {
    const g = await access.grant(ma[1], url.searchParams);
    if (!g.role) return json(res, 403, { error: g.error === 'invalid' ? 'forbidden' : g.error, access: access.mode });
    // days: links valid that long (never longer than the link they come from)
    const exp = access.expiry(Number(url.searchParams.get('days')) || 0, g.exp);
    return json(res, 200, { role: g.role, access: access.mode, links: access.links(ma[1], g.role, exp),
      ...(g.exp ? { expires: new Date(g.exp * 1000).toISOString() } : {}), maxDays: access.maxDays, days: access.days });
  }

  // POST /api/rooms/<room>/revoke -> every link of the room handed out so far
  // stops working (edit links only); everybody in the room is disconnected.
  // Answers with the new links.
  const mr = /^\/api\/rooms\/([A-Za-z0-9_-]{1,64})\/revoke$/.exec(p);
  if (mr && req.method === 'POST') {
    if (access.mode !== 'link') return json(res, 404, { error: 'not found' });
    if (!sameOrigin(req)) return json(res, 403, { error: 'forbidden' });
    const g = await access.grant(mr[1], url.searchParams);
    if (g.role !== 'edit') return json(res, 403, { error: 'forbidden' });
    await access.revoke(mr[1]);
    log('links revoked', mr[1]);
    const r = rooms.get(mr[1]);
    if (r) for (const c of r.clients.values()) deny(c.ws, 'link revoked');
    // (a time-limited link must not turn into one without a limit)
    return json(res, 200, { links: access.links(mr[1], 'edit', access.expiry(0, g.exp)) });
  }

  // /api/rooms/<room>/history[/<version>]  (any member of the room)
  const m = /^\/api\/rooms\/([A-Za-z0-9_-]{1,64})\/history(?:\/([A-Za-z0-9_-]{1,200}))?$/.exec(p);
  if (m && req.method === 'GET') {
    const role = await access.role(m[1], url.searchParams);
    if (!role) return json(res, 403, { error: 'forbidden' });
    if (!m[2]) return json(res, 200, { versions: await history.list(m[1]) });
    const xml = await history.get(m[1], m[2]);
    if (xml == null) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${m[1]}-${m[2].split('-')[0]}.drawio"` });
    return res.end(xml);
  }
  json(res, 404, { error: 'not found' });
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
// all open sockets (what is queued on them is limited, see rooms.mjs)
totals.sockets = () => wss.clients;

// New connections per address (a join can send a large diagram): a burst for
// tabs and reconnects, then one per second.
const CONNECT_BURST = Number(process.env.CONNECT_BURST || 60);
const connects = new Map(); // address -> { tokens, last }
function connectAllowed(addr) {
  const now = Date.now();
  const b = connects.get(addr) || { tokens: CONNECT_BURST, last: now };
  b.tokens = Math.min(CONNECT_BURST, b.tokens + (now - b.last) / 1000);
  b.last = now;
  if (b.tokens < 1) { connects.set(addr, b); return false; }
  b.tokens -= 1;
  connects.set(addr, b);
  return true;
}
setInterval(() => { // forget addresses whose bucket is full again
  const now = Date.now();
  for (const [a, b] of connects) if (b.tokens + (now - b.last) / 1000 >= CONNECT_BURST) connects.delete(a);
}, 60_000).unref();

// tells the client why it may not stay (it does not reconnect), then closes
function deny(ws, reason) {
  if (ws.readyState !== 1) return;
  ws.send(JSON.stringify({ t: 'denied', reason }));
  ws.close(4003, reason);
}

function reject(socket, status, text) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

server.on('upgrade', (req, socket, head) => {
  // A broken request (bad URL, a socket reset during the handshake) must never
  // take the process down: this runs before any authentication.
  socket.on('error', () => {});
  upgrade(req, socket, head).catch(e => {
    log('upgrade failed', e.message);
    if (!socket.destroyed) reject(socket, 400, 'Bad Request');
  });
});

async function upgrade(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return reject(socket, 400, 'Bad Request'); }
  if (url.pathname !== '/rt' || Date.now() < refuseUntil) return reject(socket, 503, 'Service Unavailable');
  if (!originAllowed(req)) {
    log('reject /rt origin=' + (req.headers.origin || '-'));
    return reject(socket, 403, 'Forbidden');
  }
  // per address (IPv6: per /64, where one client has many addresses)
  if (!connectAllowed(addressKey(clientAddress(req, TRUST_PROXY)))) return reject(socket, 429, 'Too Many Requests');
  let roomId;
  try { roomId = assertRoomId(url.searchParams.get('room') || ''); } catch { return reject(socket, 400, 'Bad Request'); }
  const id = await identify(req, url);
  if (!id) return reject(socket, 401, 'Unauthorized');
  // ACCESS_MODE=link: the key in the URL decides the role (edit / view).
  const grant = await access.grant(roomId, url.searchParams);
  const role = grant.role;
  if (!role) return reject(socket, 403, 'Forbidden');
  if (socket.destroyed) return;
  // the person behind the connection (for the limits per person)
  const who = Limits.key({ ...id, ip: clientAddress(req, TRUST_PROXY) });
  wss.handleUpgrade(req, socket, head, ws => onConnection(Object.assign(ws, { exp: grant.exp }), roomId, id, url, role, who).catch(e => {
    log('connection failed', roomId, e.message);
    try { ws.close(1011, 'server error'); } catch {}
  }));
}

async function onConnection(ws, roomId, id, url, role, who) {
  // Oversized or malformed frames make the ws library emit 'error' (and close
  // the socket with 1009 / 1002); without a listener that would crash the server.
  ws.on('error', e => log('ws error', roomId, e.code || e.message));
  // A tab still running another draw.io build or client protocol must reload.
  const dv = url.searchParams.get('dv');
  const pv = Number(url.searchParams.get('pv'));
  if (pv !== COLLAB_PROTOCOL || (DRAWIO_VERSION && dv !== DRAWIO_VERSION)) {
    ws.send(JSON.stringify({ t: 'outdated', drawio: DRAWIO_VERSION, protocol: COLLAB_PROTOCOL }));
    ws.close(4001, 'outdated client');
    log('reject outdated client', roomId, 'dv=' + forLog(dv), 'pv=' + forLog(url.searchParams.get('pv')));
    return;
  }
  // Listen right away: messages arriving while the room loads from storage
  // would otherwise be dropped by the ws library. They are handled after join.
  const early = [];
  let handle = null;
  ws.on('message', data => (handle ? handle(data) : early.push(data)));
  const room = getRoom(roomId);
  if (!room) {
    log('busy: too many rooms', roomId);
    ws.close(1013, 'server busy');
    return;
  }
  room.joining++;
  try {
    await room.ready;
  } catch {
    // Storage could not be read: refuse (the client retries) and forget the
    // room so that the next connection loads it again.
    room.joining--;
    dropRoom(roomId, room);
    ws.close(1013, 'room unavailable');
    return;
  }
  room.joining--;
  // Read-only connection: the server ignores its edits. With ACCESS_MODE=link
  // the role comes from the key, otherwise from "view=1" (not enforced then).
  const viewer = role === 'view';
  const refused = ws.readyState !== 1 ? 'closed while loading' : room.admit(viewer, who);
  if (refused) {
    if (ws.readyState === 1) ws.close(1013, refused);
    if (room.clients.size === 0) dropLater(roomId, room);
    return;
  }
  // a room nothing is stored for yet: one more room on the disk
  if (room.isNew && !room.opened) {
    const why = quota.check(who);
    if (why) {
      deny(ws, why);
      log('new room refused', roomId, why);
      if (room.clients.size === 0) dropLater(roomId, room);
      return;
    }
    room.opened = true;
    quota.opened(who);
  }
  const sid = crypto.randomUUID().slice(0, 8);
  const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : null;
  if (room.join(sid, ws, id.name, since, viewer, who) === false) { // server busy
    if (room.clients.size === 0) dropLater(roomId, room);
    return;
  }
  log('join', roomId, sid, id.name, 'clients=' + room.clients.size);

  const limiter = new RateLimiter();
  ws.isAlive = true;
  // only the answer to the last ping counts (a client cannot keep itself
  // alive with pongs while it reads nothing)
  ws.on('pong', data => { if (ws.pingToken && data.equals(ws.pingToken)) ws.isAlive = true; });
  handle = data => {
    if (!limiter.take()) {
      log('rate limit', roomId, sid);
      ws.close(1008, 'rate limit');
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!validateMessage(msg)) {
      room.invalid = (room.invalid || 0) + 1;
      return;
    }
    try {
      dispatch(msg, data);
    } catch (e) {
      // one connection's message must never end the process that serves every room
      log('message failed', roomId, sid, e.message);
      ws.close(1011, 'server error');
    }
  };
  const dispatch = (msg, data) => {
    switch (msg.t) {
      case 'op': room.op(sid, msg); break;
      case 'snapshot': room.snapshotFrom(sid, msg); break;
      case 'snapshot-part': room.snapshotPart(sid, msg); break;
      case 'resume': room.resume(sid); break;
      case 'check': room.check(sid, msg); break;
      case 'cursor':
        room.cursor(sid, msg.hide ? { hide: true } : { page: msg.page, x: msg.x, y: msg.y });
        break;
      case 'sel':
        room.relay(sid, { t: 'sel', page: msg.page, ids: msg.ids });
        break;
      case 'view':
        room.relay(sid, { t: 'view', page: msg.page, x: msg.x, y: msg.y, w: msg.w, h: msg.h });
        break;
    }
  };
  early.splice(0).forEach(handle);
  ws.on('close', () => {
    room.leave(sid);
    ai.onLeave(roomId, sid);
    log('leave', roomId, sid, 'clients=' + room.clients.size);
    if (room.clients.size === 0) {
      room.flush({ final: true });
      // keep the room (and its op tail) for a while for reconnects
      // (only this Room object: after a reset the map may hold a newer one);
      // it makes way earlier when memory or the number of rooms is short
      setTimeout(() => {
        if (room.clients.size === 0) dropRoom(roomId, room);
      }, 10 * 60 * 1000).unref();
    }
  });
}

// Drops dead connections so presence stays accurate. 15 s is well under the
// 60 s default idle timeout of an AWS ALB.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    // the link it was opened with has expired
    if (ws.exp && Date.now() / 1000 > ws.exp) { deny(ws, 'link expired'); continue; }
    // more than 1 MB queued and nothing of it read since the last round
    const queuedNow = ws.bufferedAmount;
    if (queuedNow > 1024 * 1024 && ws.lastQueued !== undefined && queuedNow >= ws.lastQueued) { ws.terminate(); continue; }
    ws.lastQueued = queuedNow;
    ws.isAlive = false;
    ws.pingToken = crypto.randomBytes(8);
    ws.ping(ws.pingToken);
  }
}, 15000).unref();

// ---------- test hooks (COLLAB_TEST_HOOKS=1 only) ----------
async function testHook(p, url, res, req) {
  const room = rooms.get(url.searchParams.get('room') || '');
  if (p === '/__test/ai-script') {
    // script for the mock model (AI_PROVIDER=mock), see server/ai/mock.mjs
    setMockScript(url.searchParams.get('name'), await readJson(req, 4 * 1024 * 1024));
  } else if (p === '/__test/ai-last') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(mockLog[mockLog.length - 1] || null));
  }
  if (p === '/__test/ai-limits') {
    // sets today's limits; without parameters: what was spent
    for (const k of ['all', 'user']) if (url.searchParams.has(k)) ai.limits[k] = Number(url.searchParams.get(k));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ all: ai.limits.all, user: ai.limits.user, spent: ai.limits.spent.all, held: ai.limits.held.all }));
  }
  if (p === '/__test/drop') {
    // close every socket of the room and refuse reconnects for ms
    refuseUntil = Date.now() + Number(url.searchParams.get('ms') || 0);
    if (room) for (const c of room.clients.values()) c.ws.terminate();
  } else if (p === '/__test/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(room ? { seq: room.seq, snapshotSeq: room.snapshot.seq,
      ops: room.ops.length, clients: room.clients.size, full: room.full, snapshotLength: room.snapshot.xml.length, mismatches: room.mismatches || 0,
      invalid: room.invalid || 0, drawio: DRAWIO_VERSION } : { drawio: DRAWIO_VERSION }));
  } else if (p === '/__test/rooms') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify([...rooms.keys()]));
  } else if (p === '/__test/nosnap') {
    // ignore snapshot uploads of a room (to test joining before any snapshot)
    getRoom(url.searchParams.get('room')).noSnapshots = url.searchParams.get('on') !== '0';
  } else if (p === '/__test/stall-saves') {
    stallSaves = true;
  } else if (p === '/__test/quota') {
    // measure the storage now; or set a limit (rooms, bytes, perHour)
    for (const k of ['maxRooms', 'maxBytes', 'perHour']) if (url.searchParams.has(k)) quota[k] = Number(url.searchParams.get(k));
    if (url.searchParams.has('reset')) quota.byWho.clear();
    return quota.refresh().then(() => { res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ rooms: quota.rooms, bytes: quota.bytes, made: quota.made })); });
  } else if (p === '/__test/unsaved') {
    // the room's limit of unsaved edits, in bytes (read-only room, R18)
    getRoom(url.searchParams.get('room')).maxWaiting = Number(url.searchParams.get('bytes'));
  } else if (p === '/__test/deny') {
    // authentication fails for ms (an expired login session)
    denyUntil = Date.now() + Number(url.searchParams.get('ms') || 0);
    denyRedirect = url.searchParams.get('redirect') === '1';
  } else if (p === '/__test/kill') {
    // crash: drop all rooms without saving (the op log is kept)
    for (const r of rooms.values()) { r.dead = true; clearTimeout(r.saveTimer); r.saveTimer = null;
      for (const c of r.clients.values()) c.ws.terminate(); r.clients.clear(); }
    dropAllRooms();
  } else if (p === '/__test/flush') {
    return Promise.all([...rooms.values()].map(r => r.flush())).then(() => { res.writeHead(200); res.end('ok'); });
  } else if (p === '/__test/reset') {
    // forget in-memory rooms (simulates a server restart; storage is kept)
    for (const r of rooms.values()) for (const c of r.clients.values()) c.ws.terminate();
    dropAllRooms();
  }
  res.writeHead(200); res.end('ok');
}

// Saves every room, within SHUTDOWN_TIMEOUT_SEC (default 20: ECS gives a task
// 30 s after SIGTERM). A storage that hangs must not keep the process alive.
let stopping = false;
let stallSaves = false; // test hook: saving never ends
async function shutdown() {
  if (stopping) return;
  stopping = true;
  log('shutting down');
  server.close();
  const limit = Number(process.env.SHUTDOWN_TIMEOUT_SEC ?? 20) * 1000;
  let timer;
  // (the timer keeps the process alive: a save that hangs must not end it quietly with 0)
  const timedOut = new Promise(r => { timer = setTimeout(() => r(true), limit); });
  const flushes = stallSaves ? [new Promise(() => {})] : [...rooms.values()].map(r => r.flush({ final: true }));
  const saved = Promise.allSettled(flushes).then(() => false);
  if (await Promise.race([saved, timedOut])) {
    log('shutdown: saving took longer than ' + limit / 1000 + ' s, stopping anyway (unsaved edits are in the op log)');
    process.exit(1);
  }
  clearTimeout(timer);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => log(`listening on http://${HOST}:${PORT}  drawio=${DRAWIO_VERSION} (${DRAWIO_DIR}) storage=${process.env.STORAGE || "file"}`));
