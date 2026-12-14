// Daily limits on what the AI may cost (ADR 0027).
//
//   AI_LIMIT_USD_DAY       everybody together, USD per day (default 10, 0 = no limit)
//   AI_LIMIT_USD_DAY_USER  one person, USD per day (default 3, 0 = no limit)
//
// A person is the login id (TRUST_ALB_HEADERS) or else the network address:
// the name is self-declared. The day is the UTC day, as in the audit log.
// The amounts are the same estimates as shown in the chat (list prices).
//
// The most a model call can cost (its longest answer) is held while it runs:
// requests sent at the same moment from many rooms count at once. A call whose
// usage never arrives (the browser went away) is charged by how long it ran.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { costOf } from './pricing.mjs';

// Models without a known price (set AI_PRICE): limited as if they cost this
// much, so that a paid model is never unlimited by accident.
export const ASSUMED_PRICE = [3, 15, 3.75, 0.3];

function amount(env, key, def) {
  if (env[key] == null || env[key] === '') return def;
  const n = Number(env[key]);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a number of USD (0 = no limit)`);
  return n;
}

// The address that stands for one person: IPv6 networks hand out a /64 each.
export function addressKey(ip) {
  let a = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  if (isIP(a) !== 6) return isIP(a) ? a : 'unknown';
  const [head, tail] = a.toLowerCase().split('::');
  const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

// The client's address. proxies = number of reverse proxies in front that add
// to X-Forwarded-For (TRUST_PROXY): what the client wrote there itself stands
// further left and is never used.
export function clientAddress(req, proxies = 0) {
  const direct = req.socket && req.socket.remoteAddress;
  if (!proxies) return direct;
  const list = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  const ip = list[list.length - proxies];
  return ip && isIP(ip) ? ip : direct;
}

export class Limits {
  constructor(env, { dataDir, price, maxOutput = 32000, log = () => {}, now = Date.now }) {
    this.all = amount(env, 'AI_LIMIT_USD_DAY', 10);
    this.user = amount(env, 'AI_LIMIT_USD_DAY_USER', 3);
    this.price = price || ASSUMED_PRICE;
    this.maxOutput = maxOutput;
    this.file = path.join(dataDir, 'ai', 'spent-today.json');
    this.log = log;
    this.now = now;
    this.held = { all: 0, users: new Map() };
    this.writing = Promise.resolve();
    this.told = new Set();
    this.day = null;
  }

  async load() {
    let saved = null;
    try { saved = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') this.log('AI limits: today\'s amounts could not be read', e.message);
    }
    this.roll();
    if (saved && saved.day === this.day && Number.isFinite(saved.all)) {
      this.spent = { all: saved.all, users: new Map(Object.entries(saved.users || {}).filter(e => Number.isFinite(e[1]))) };
    }
    return this;
  }

  roll() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day === this.day) return;
    this.day = day;
    this.spent = { all: 0, users: new Map() };
    this.told.clear();
  }

  static key(user) { return user && user.sub ? 'id:' + user.sub : 'ip:' + addressKey(user && user.ip); }

  // null, or why `key` may not make a model call now
  reached(key, own = 0) {
    this.roll();
    const over = (limit, spent, held) => limit > 0 && spent + held - own >= limit;
    const resetAt = Date.parse(this.day + 'T00:00:00Z') + 86_400_000;
    if (over(this.all, this.spent.all, this.held.all)) return { error: 'limit_all', limit: this.all, resetAt };
    if (over(this.user, this.spent.users.get(key) || 0, this.held.users.get(key) || 0)) return { error: 'limit_user', limit: this.user, resetAt };
    return null;
  }

  // true the first time today (for the log: a flood of refusals is one line)
  firstRefusal(key, error) {
    const k = error === 'limit_all' ? error : key;
    if (this.told.has(k)) return false;
    this.told.add(k);
    return true;
  }

  // Before a model call: holds the most it can cost. -> { refused } or { done(usage), guess(partial) }
  // done(usage) charges the real usage, done(null) a guess from the time it ran (100 tokens/s, at least 2000), done(false) nothing.
  // guess(partial): that guess as usage (the input as far as known: partial, else the estimate).
  hold(key, tokens) {
    const refused = this.reached(key);
    if (refused) return { refused };
    const cost = output => (tokens * this.price[2] + output * this.price[1]) / 1e6;
    const usd = cost(this.maxOutput), start = this.now();
    this.move(key, usd);
    let open = true;
    const guessOut = () => Math.round(Math.min(this.maxOutput, Math.max(2000, (this.now() - start) / 10)));
    return { usd, guess: partial => ({
      input: partial && partial.input ? partial.input : tokens, output: Math.max(guessOut(), (partial && partial.output) || 0),
      cacheRead: (partial && partial.cacheRead) || 0, cacheWrite: (partial && partial.cacheWrite) || 0,
    }), done: usage => { // -> whether this call was still open (charged now)
      if (!open) return false;
      open = false;
      this.move(key, -usd);
      if (usage !== false) this.add(key, usage ? costOf(usage, this.price)
        : cost(Math.min(this.maxOutput, Math.max(2000, (this.now() - start) / 10))));
      return true;
    } };
  }
  move(key, usd) {
    this.held.all += usd;
    const u = (this.held.users.get(key) || 0) + usd;
    if (u > 1e-9) this.held.users.set(key, u); else this.held.users.delete(key);
  }

  add(key, usd) {
    if (!(usd > 0)) return;
    this.roll();
    this.spent.all += usd;
    this.spent.users.set(key, (this.spent.users.get(key) || 0) + usd);
    this.save();
  }

  // Survives a restart. Only today's amounts are kept (addresses are not collected).
  save() {
    this.dirty = true;
    this.writing = this.writing.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const data = JSON.stringify({ day: this.day, all: this.spent.all, users: Object.fromEntries(this.spent.users) });
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file + '.tmp', data, { mode: 0o600 });
      await fs.rename(this.file + '.tmp', this.file);
    }).catch(e => this.log('AI limits: saving failed', e.message));
    return this.writing;
  }
}
