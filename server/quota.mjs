// How much is stored, and whether one more room may be made (docs/adr/0006,
// addendum 2026-12-14). Without a login (ACCESS_MODE=open) anybody can make
// rooms, and every room takes disk: new rooms are refused once the stored
// rooms or bytes reach their limit, and one person (login, else address) may
// open only so many new rooms an hour. Rooms that already exist always open.
//
//   MAX_STORED_ROOMS     rooms with a saved diagram (default 10000, 0: no limit)
//   MAX_DATA_GB          DATA_DIR plus the S3 prefix (default 10, 0: no limit)
//   NEW_ROOMS_PER_HOUR   new rooms one person may open (default 60, 0: no limit)
//   QUOTA_CHECK_SEC      how often the storage is measured (default 300)
import { promises as fs } from 'node:fs';
import path from 'node:path';

const HOUR = 60 * 60 * 1000;
const MAX_PEOPLE = 10000; // people whose new rooms are remembered (oldest forgotten first)

// files under dir, in bytes (a missing dir is empty)
export async function dirBytes(dir) {
  let n = 0;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += await dirBytes(p);
    else if (e.isFile()) { try { n += (await fs.stat(p)).size; } catch { /* gone meanwhile */ } }
  }
  return n;
}

export class StorageQuota {
  // measure(): { rooms, bytes } stored now
  constructor({ measure, env = process.env, log = () => {}, now = () => Date.now() }) {
    const num = (k, d) => (env[k] === undefined || env[k] === '' ? d : Number(env[k]));
    this.maxRooms = num('MAX_STORED_ROOMS', 10000);
    this.maxBytes = num('MAX_DATA_GB', 10) * 1024 ** 3;
    this.perHour = num('NEW_ROOMS_PER_HOUR', 60);
    this.intervalMs = num('QUOTA_CHECK_SEC', 300) * 1000;
    this.measure = measure;
    this.log = log;
    this.now = now;
    this.rooms = 0;
    this.bytes = 0;
    this.made = 0;            // new rooms since the last measurement
    this.byWho = new Map();   // person -> times of their new rooms in the last hour
  }

  async refresh() {
    try {
      const u = await this.measure();
      this.rooms = u.rooms;
      this.bytes = u.bytes;
      this.made = 0;
    } catch (e) {
      this.log('storage measure failed', e.message);
    }
  }

  start() {
    const first = this.refresh();
    if (this.intervalMs > 0) setInterval(() => this.refresh(), this.intervalMs).unref();
    return first;
  }

  // Why `who` may not make a new room now (null: it may).
  check(who) {
    if (this.maxRooms > 0 && this.rooms + this.made >= this.maxRooms) return 'storage full';
    if (this.maxBytes > 0 && this.bytes >= this.maxBytes) return 'storage full';
    if (this.perHour > 0 && this.recent(who).length >= this.perHour) return 'too many new rooms';
    return null;
  }

  // a new room was opened by `who`
  opened(who) {
    this.made++;
    if (this.perHour <= 0) return;
    const list = this.recent(who);
    list.push(this.now());
    this.byWho.delete(who);
    this.byWho.set(who, list);
    if (this.byWho.size > MAX_PEOPLE) this.byWho.delete(this.byWho.keys().next().value);
  }

  recent(who) {
    const since = this.now() - HOUR;
    const list = (this.byWho.get(who) || []).filter(t => t > since);
    if (list.length) this.byWho.set(who, list); else this.byWho.delete(who);
    return list;
  }
}
