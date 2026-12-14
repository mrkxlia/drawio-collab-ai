// Who may open a room, and with which role.
//
// ACCESS_MODE=open (default)  anyone who knows the room name can edit;
//                             "?view=1" opens it read-only (not enforced).
// ACCESS_MODE=link            capability links: a room is opened with a key
//                             in the URL ("?k=..."). The key is an HMAC of the
//                             room name and the role, so the server needs no
//                             database: the edit key lets you edit, the view
//                             key only lets you look, and nothing else gets in.
//                             The role is enforced by the server.
//
// A key can also carry an expiry and the room's link generation
// ("<expiry>.<generation>.<hmac>", docs/adr/0007 addendum 2026-12-14):
// "revoke links" raises the generation, which ends every link of the room
// handed out so far. The generation is kept next to the room's versions
// (DATA_DIR/history or S3), so a restart does not bring revoked links back.
// A plain key (no expiry, generation 0) stays valid until the first revoke.
//
// ROOM_SECRET    key for the HMAC. If unset, a random one is created in
//                DATA_DIR/.room-secret on first start. Changing it revokes
//                every link that was handed out.
// LINK_DAYS      days a new link is valid by default (0: no expiry)
// LINK_MAX_DAYS  the longest a link may be valid (0: no limit)
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const ROLES = ['edit', 'view'];
const DAY = 86400;
const GEN_FILE = 'links.json'; // per room, next to the versions (History ignores it)
const MAX_CACHED = 10000;

export async function createAccess(env, dataDir, blobs = null) {
  const mode = env.ACCESS_MODE === 'link' ? 'link' : 'open';
  let secret = env.ROOM_SECRET || null;
  if (mode === 'link' && !secret) {
    const file = path.join(dataDir, '.room-secret');
    try {
      secret = (await fs.readFile(file, 'utf8')).trim();
    } catch {
      secret = crypto.randomBytes(32).toString('base64url');
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(file, secret + '\n', { mode: 0o600 });
    }
  }
  return new Access(mode, secret, { blobs, days: Number(env.LINK_DAYS || 0), maxDays: Number(env.LINK_MAX_DAYS || 0) });
}

export class Access {
  constructor(mode, secret, { blobs = null, days = 0, maxDays = 0, now = () => Date.now() } = {}) {
    this.mode = mode;
    this.secret = secret;
    this.blobs = blobs;     // where the generations are kept (History's blobs)
    this.days = days;
    this.maxDays = maxDays;
    this.now = now;
    this.gens = new Map();  // room -> link generation (cache)
  }

  mac(room, role, exp, gen) {
    const data = exp || gen ? `${room}\n${role}\n${exp}\n${gen}` : room + '\n' + role;
    return crypto.createHmac('sha256', this.secret).update(data).digest('base64url').slice(0, 32);
  }

  // the key of a link: plain (no expiry, generation 0) or "<expiry>.<gen>.<hmac>"
  key(room, role, exp = 0, gen = 0) {
    const m = this.mac(room, role, exp, gen);
    return exp || gen ? `${exp.toString(36)}.${gen}.${m}` : m;
  }

  // the room's link generation (0 until links were revoked)
  async generation(room) {
    if (this.gens.has(room)) return this.gens.get(room);
    let gen = 0;
    if (this.blobs) {
      const text = await this.blobs.get(room, GEN_FILE);
      if (text) { try { gen = Number(JSON.parse(text).gen) || 0; } catch { /* unreadable: 0 */ } }
    }
    this.remember(room, gen);
    return gen;
  }
  remember(room, gen) {
    this.gens.delete(room);
    this.gens.set(room, gen);
    if (this.gens.size > MAX_CACHED) this.gens.delete(this.gens.keys().next().value);
  }

  // Ends every link of the room handed out so far. Returns the new generation.
  async revoke(room) {
    const gen = (await this.generation(room)) + 1;
    if (this.blobs) await this.blobs.put(room, GEN_FILE, JSON.stringify({ gen, at: new Date(this.now()).toISOString() }));
    this.remember(room, gen);
    return gen;
  }

  // What the request may do: { role, exp } (exp: expiry in seconds, 0 none),
  // or { error } when it may not ('invalid', 'expired', 'revoked').
  async grant(room, params) {
    if (this.mode === 'open') return { role: params.get('view') === '1' ? 'view' : 'edit', exp: 0 };
    const k = params.get('k') || '';
    const parts = k.split('.');
    let exp = 0, gen = 0, given = k;
    if (parts.length === 3) {
      if (!/^[0-9a-z]{1,10}$/.test(parts[0]) || !/^\d{1,9}$/.test(parts[1])) return { error: 'invalid' };
      exp = parseInt(parts[0], 36);
      gen = Number(parts[1]);
      given = parts[2];
    } else if (parts.length !== 1) return { error: 'invalid' };
    let role = null;
    for (const r of ROLES) {
      const expected = Buffer.from(this.mac(room, r, exp, gen));
      const g = Buffer.from(given);
      if (g.length === expected.length && crypto.timingSafeEqual(g, expected)) role = r;
    }
    if (!role) return { error: 'invalid' };
    if (gen !== await this.generation(room)) return { error: 'revoked' };
    if (exp && this.now() / 1000 > exp) return { error: 'expired' };
    return { role, exp };
  }

  // Role granted by the request: 'edit', 'view' or null (no access).
  async role(room, params) {
    return (await this.grant(room, params)).role || null;
  }

  // Expiry (seconds) of a new link valid for `days` (0: the default), never
  // later than `limit` (the expiry of the link it is made from) or than
  // LINK_MAX_DAYS allows.
  expiry(days = 0, limit = 0) {
    const d = Math.max(0, Math.min(Number(days) || this.days, 3650));
    let exp = d ? Math.floor(this.now() / 1000) + Math.round(d * DAY) : 0;
    if (this.maxDays) {
      const max = Math.floor(this.now() / 1000) + Math.round(this.maxDays * DAY);
      exp = exp ? Math.min(exp, max) : max;
    }
    if (limit) exp = exp ? Math.min(exp, limit) : limit;
    return exp;
  }

  // Links a member with the given role may hand out (generation: as last
  // read by grant() or revoke()). exp: their expiry in seconds (0: none).
  links(room, role, exp = 0) {
    const base = '/r/' + room;
    if (this.mode === 'open') {
      return role === 'edit' ? { edit: base, view: base + '?view=1' } : { view: base + '?view=1' };
    }
    const gen = this.gens.get(room) || 0;
    const view = base + '?k=' + this.key(room, 'view', exp, gen);
    const out = role === 'edit' ? { edit: base + '?k=' + this.key(room, 'edit', exp, gen), view } : { view };
    if (exp) out.expires = new Date(exp * 1000).toISOString();
    return out;
  }
}
