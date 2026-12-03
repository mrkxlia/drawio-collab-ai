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
// ROOM_SECRET  key for the HMAC. If unset, a random one is created in
//              DATA_DIR/.room-secret on first start. Changing it revokes
//              every link that was handed out.
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const ROLES = ['edit', 'view'];

export async function createAccess(env, dataDir) {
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
  return new Access(mode, secret);
}

export class Access {
  constructor(mode, secret) {
    this.mode = mode;
    this.secret = secret;
  }

  key(room, role) {
    return crypto.createHmac('sha256', this.secret).update(room + '\n' + role).digest('base64url').slice(0, 32);
  }

  // Role granted by the request: 'edit', 'view' or null (no access).
  role(room, params) {
    if (this.mode === 'open') return params.get('view') === '1' ? 'view' : 'edit';
    const k = params.get('k') || '';
    for (const role of ROLES) {
      const expected = Buffer.from(this.key(room, role));
      const given = Buffer.from(k);
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return role;
    }
    return null;
  }

  // Links a member with the given role may hand out.
  links(room, role) {
    const base = '/r/' + room;
    if (this.mode === 'open') {
      return role === 'edit' ? { edit: base, view: base + '?view=1' } : { view: base + '?view=1' };
    }
    const view = base + '?k=' + this.key(room, 'view');
    return role === 'edit' ? { edit: base + '?k=' + this.key(room, 'edit'), view } : { view };
  }
}
