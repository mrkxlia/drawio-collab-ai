// Where diagrams are persisted. Pick with STORAGE=file (default) or STORAGE=s3 (docs/adr/0006).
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
  // rooms with a saved diagram (their bytes are measured with DATA_DIR, which holds them)
  async usage() {
    let names = [];
    try { names = await fs.readdir(this.dir); } catch { /* nothing saved yet */ }
    return { rooms: names.filter(n => n.endsWith('.drawio')).length, bytes: 0 };
  }
  async save(id, xml) {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file(id)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmp, xml, 'utf8');
    await fs.rename(tmp, this.file(id));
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
  // rooms with a saved diagram, and all bytes under the prefix (diagrams and history)
  async usage() {
    let rooms = 0, bytes = 0, token;
    do {
      const r = await this.client.send(new this.cmd.ListObjectsV2Command({ Bucket: this.bucket,
        Prefix: this.prefix, ContinuationToken: token }));
      for (const o of r.Contents || []) {
        bytes += o.Size || 0;
        if (o.Key.startsWith(this.prefix + 'diagrams/') && o.Key.endsWith('.drawio')) rooms++;
      }
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return { rooms, bytes };
  }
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
  if (env.STORAGE && env.STORAGE !== 'file') throw new Error('STORAGE must be file or s3');
  return new FileStorage(dataDir);
}
