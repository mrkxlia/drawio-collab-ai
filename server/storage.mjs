// Where diagrams are persisted. Pick with STORAGE=file (default), STORAGE=s3
// or STORAGE=graph (SharePoint, untested and not the chosen way, docs/adr/0006).
// The version history goes to the same place (file: DATA_DIR/history, s3: the
// bucket); the op log, the AI chat and the audit log stay in DATA_DIR.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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
    const tmp = `${this.file(id)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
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

// ---------- blobs: the version history's files, locally or in S3 ----------
// keys look like "<room>/<name>"; list() returns the names under "<room>/"
export class LocalBlobs {
  constructor(dir) { this.dir = dir; }
  async list(room) {
    try { return await fs.readdir(path.join(this.dir, assertRoomId(room))); } catch { return []; }
  }
  async get(room, name) {
    try { return await fs.readFile(path.join(this.dir, assertRoomId(room), name), 'utf8'); } catch { return null; }
  }
  async put(room, name, body) {
    const d = path.join(this.dir, assertRoomId(room));
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, name), body, 'utf8');
  }
  async del(room, name) {
    await fs.rm(path.join(this.dir, assertRoomId(room), name), { force: true });
  }
}

// Amazon S3 (or an S3-compatible store with S3_ENDPOINT):
//   S3_BUCKET            the bucket (required)
//   S3_PREFIX            key prefix, e.g. "drawio/" (default none)
//   AWS_REGION           the bucket's region; credentials: the AWS default chain (IAM task role, profile, env)
//   S3_ENDPOINT / S3_FORCE_PATH_STYLE=1   another S3-compatible service (MinIO, ...)
//   S3_SAVE_INTERVAL_SEC  minimum time between saves of one diagram (default 5)
// Keys: <prefix>diagrams/<room>.drawio and <prefix>history/<room>/<version>.drawio
// Turn on bucket versioning and default encryption on the bucket itself.
export class S3Storage {
  constructor(client, cmd, env) {
    if (!env.S3_BUCKET) throw new Error('S3_BUCKET is required for STORAGE=s3');
    this.client = client;
    this.cmd = cmd;
    this.bucket = env.S3_BUCKET;
    this.prefix = env.S3_PREFIX || '';
    this.saveDelayMs = Number(env.S3_SAVE_INTERVAL_SEC ?? 5) * 1000;
    this.history = new S3Blobs(this, this.prefix + 'history/');
  }
  key(id) { return `${this.prefix}diagrams/${assertRoomId(id)}.drawio`; }
  async getText(Key) {
    try {
      const r = await this.client.send(new this.cmd.GetObjectCommand({ Bucket: this.bucket, Key }));
      return await r.Body.transformToString('utf-8');
    } catch (e) {
      if (e && (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404)) return null;
      throw e;
    }
  }
  async putText(Key, body) {
    await this.client.send(new this.cmd.PutObjectCommand({ Bucket: this.bucket, Key, Body: body,
      ContentType: 'application/vnd.jgraph.mxfile; charset=utf-8' }));
  }
  load(id) { return this.getText(this.key(id)); }
  save(id, xml) { return this.putText(this.key(id), xml); }
}

class S3Blobs {
  constructor(s3, prefix) { this.s3 = s3; this.prefix = prefix; }
  dir(room) { return `${this.prefix}${assertRoomId(room)}/`; }
  async list(room) {
    const names = [];
    let token;
    do {
      const r = await this.s3.client.send(new this.s3.cmd.ListObjectsV2Command({ Bucket: this.s3.bucket,
        Prefix: this.dir(room), ContinuationToken: token }));
      for (const o of r.Contents || []) names.push(o.Key.slice(this.dir(room).length));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return names;
  }
  get(room, name) { return this.s3.getText(this.dir(room) + name); }
  put(room, name, body) { return this.s3.putText(this.dir(room) + name, body); }
  async del(room, name) {
    await this.s3.client.send(new this.s3.cmd.DeleteObjectCommand({ Bucket: this.s3.bucket, Key: this.dir(room) + name }));
  }
}

export async function createS3Storage(env, { client } = {}) {
  let mod;
  try { mod = await import('@aws-sdk/client-s3'); } catch {
    throw new Error('STORAGE=s3 needs the optional package @aws-sdk/client-s3');
  }
  const c = client || new mod.S3Client({
    region: env.AI_AWS_REGION && !env.AWS_REGION ? env.AI_AWS_REGION : env.AWS_REGION,
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT } : {}),
    ...(env.S3_FORCE_PATH_STYLE === '1' ? { forcePathStyle: true } : {}),
    maxAttempts: 3,
  });
  return new S3Storage(c, mod, env);
}

export async function createStorage(env = process.env, dataDir) {
  if (env.STORAGE === 's3') return createS3Storage(env);
  if (env.STORAGE === 'graph') return new GraphStorage(env);
  if (env.STORAGE && env.STORAGE !== 'file') throw new Error('STORAGE must be file, s3 or graph');
  return new FileStorage(dataDir);
}
