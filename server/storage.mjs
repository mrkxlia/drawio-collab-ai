// Where diagrams are persisted. Pick with STORAGE=file (default) or STORAGE=graph.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function assertRoomId(id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) throw new Error('invalid room id');
  return id;
}

// Local files: data/<room>.drawio
export class FileStorage {
  constructor(dir) {
    this.dir = dir;
  }
  file(id) {
    return path.join(this.dir, assertRoomId(id) + '.drawio');
  }
  async load(id) {
    try {
      return await fs.readFile(this.file(id), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async save(id, xml) {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = this.file(id) + '.tmp';
    await fs.writeFile(tmp, xml, 'utf8');
    await fs.rename(tmp, this.file(id));
  }
}

// SharePoint Online / OneDrive via Microsoft Graph (app-only, client credentials).
// UNTESTED in this PoC: written against the documented Graph endpoints.
//   GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET
//   GRAPH_DRIVE_ID   drive of the SharePoint document library
//   GRAPH_FOLDER     folder path inside the drive, e.g. "Diagrams"
//   GRAPH_SAVE_INTERVAL_SEC  minimum time between saves of one diagram (default 60)
// Permissions: the PUT /content docs list Files.ReadWrite.All as the least
// privileged application permission. Sites.Selected / Files.SelectedOperations.Selected
// need an explicit grant on the site/library and must be verified in a PoC.
// Limits: simple upload up to 250 MB; replacing a file protected with a
// sensitivity label is not supported with app-only authentication.
// Every save creates a new file version in SharePoint (default limit 500
// versions per file), hence the long save interval.
export class GraphStorage {
  constructor(env = process.env) {
    for (const k of ['GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET', 'GRAPH_DRIVE_ID']) {
      if (!env[k]) throw new Error(k + ' is required for STORAGE=graph');
    }
    this.env = env;
    this.folder = (env.GRAPH_FOLDER || 'Diagrams').replace(/^\/+|\/+$/g, '');
    this.token = null;
    this.tokenExp = 0;
    this.saveDelayMs = Number(env.GRAPH_SAVE_INTERVAL_SEC || 60) * 1000;
  }

  // Graph throttling: on 429/503 wait for Retry-After and try again.
  async request(url, init, attempt = 0) {
    const res = await fetch(url, init);
    if ((res.status === 429 || res.status === 503) && attempt < 5) {
      const wait = Number(res.headers.get('retry-after')) || 2 ** attempt * 2;
      await new Promise(r => setTimeout(r, wait * 1000));
      return this.request(url, init, attempt + 1);
    }
    return res;
  }
  async accessToken() {
    if (this.token && Date.now() < this.tokenExp - 60000) return this.token;
    const body = new URLSearchParams({
      client_id: this.env.GRAPH_CLIENT_ID,
      client_secret: this.env.GRAPH_CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    const res = await fetch(
      `https://login.microsoftonline.com/${this.env.GRAPH_TENANT_ID}/oauth2/v2.0/token`,
      { method: 'POST', body });
    if (!res.ok) throw new Error('token ' + res.status);
    const json = await res.json();
    this.token = json.access_token;
    this.tokenExp = Date.now() + json.expires_in * 1000;
    return this.token;
  }
  url(id) {
    const p = encodeURIComponent(`${this.folder}/${assertRoomId(id)}.drawio`).replace(/%2F/g, '/');
    return `https://graph.microsoft.com/v1.0/drives/${this.env.GRAPH_DRIVE_ID}/root:/${p}:/content`;
  }
  async load(id) {
    const res = await this.request(this.url(id), {
      headers: { Authorization: 'Bearer ' + await this.accessToken() } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('graph load ' + res.status);
    return await res.text();
  }
  async save(id, xml) {
    // Small-file upload (< 250 MB). The sync server is the only writer,
    // so no eTag check here; add If-Match if people also edit the files directly.
    const res = await this.request(this.url(id), {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + await this.accessToken(),
        'Content-Type': 'application/xml' },
      body: xml });
    if (!res.ok) throw new Error('graph save ' + res.status);
  }
}

export function createStorage(env = process.env, dataDir) {
  return env.STORAGE === 'graph' ? new GraphStorage(env) : new FileStorage(dataDir);
}
