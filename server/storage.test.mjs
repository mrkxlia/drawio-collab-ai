// The S3 storage against a small fake S3 (path-style requests, no signature
// check): diagrams and the version history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStorage, FileStorage } from './storage.mjs';
import { History } from './persist.mjs';

function fakeS3() {
  const objects = new Map(); // "bucket/key" -> body
  const log = [];
  const xmlEsc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const [, bucket, ...rest] = u.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    log.push(req.method + ' ' + u.pathname);
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'PUT') { objects.set(bucket + '/' + key, body); res.writeHead(200, { ETag: '"1"' }); return res.end(); }
      if (req.method === 'DELETE') { objects.delete(bucket + '/' + key); res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') || '';
        const keys = [...objects.keys()].filter(k => k.startsWith(bucket + '/' + prefix)).map(k => k.slice(bucket.length + 1));
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xmlEsc(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${keys.map(k => `<Contents><Key>${xmlEsc(k)}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`);
      }
      if (req.method === 'GET') {
        const v = objects.get(bucket + '/' + key);
        if (v == null) {
          res.writeHead(404, { 'Content-Type': 'application/xml' });
          return res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>no</Message></Error>');
        }
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(v);
      }
      res.writeHead(405); res.end();
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, objects, log,
    close: () => new Promise(c => server.close(c)) })));
}

test('S3 storage: diagrams and versions in the bucket, under the prefix', async () => {
  const s3 = await fakeS3();
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  try {
    const env = { STORAGE: 's3', S3_BUCKET: 'b1', S3_PREFIX: 'drawio/', AWS_REGION: 'ap-northeast-1',
      S3_ENDPOINT: s3.url, S3_FORCE_PATH_STYLE: '1', HISTORY_INTERVAL_SEC: '0' };
    const st = await createStorage(env, '/nonexistent');
    assert.equal(await st.load('room-1'), null);
    await st.save('room-1', '<mxfile>日本語</mxfile>');
    assert.equal(await st.load('room-1'), '<mxfile>日本語</mxfile>');
    assert.ok(s3.objects.has('b1/drawio/diagrams/room-1.drawio'));
    assert.equal(st.saveDelayMs, 5000);
    assert.throws(() => st.key('../x'), /invalid room id/);

    const h = new History('/nonexistent', env, st.history);
    const named = await h.save('room-1', 3, '<v3/>', '設計 レビュー');
    const hourAgo3d = Math.floor((Date.now() - 3 * 86400e3) / 3600e3) * 3600e3;
    await h.save('room-1', 4, '<v4/>', null, hourAgo3d + 60e3);
    await h.save('room-1', 5, '<v5/>', null, hourAgo3d + 120e3);
    // a new automatic version thins the older ones: v4 and v5 are in the same hour, older than a day
    await h.save('room-1', 6, '<v6/>');
    const list = await h.list('room-1');
    assert.ok(list.some(v => v.label === '設計 レビュー'));
    assert.deepEqual(list.filter(v => !v.label).map(v => v.seq), [6, 5], 'automatic versions in the same hour are thinned');
    assert.equal(await h.get('room-1', named.id), '<v3/>');
    assert.equal(await h.get('room-1', '1-2'), null);
    assert.ok([...s3.objects.keys()].every(k => k.startsWith('b1/drawio/')));
    assert.ok(s3.log.some(l => l.startsWith('DELETE /b1/drawio/history/room-1/')));
  } finally {
    await s3.close();
  }
});

test('storage choice: file by default, s3 needs a bucket, unknown values are refused', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'st-'));
  assert.ok((await createStorage({}, dir)) instanceof FileStorage);
  await assert.rejects(createStorage({ STORAGE: 's3', AWS_REGION: 'ap-northeast-1' }, dir), /S3_BUCKET/);
  await assert.rejects(createStorage({ STORAGE: 'box' }, dir), /STORAGE must be/);
  // the local version history works through the same interface
  const h = new History(dir, { HISTORY_INTERVAL_SEC: '0' });
  await h.save('r', 1, '<a/>', 'x');
  const [v] = await h.list('r');
  assert.equal(v.label, 'x');
  assert.equal(await h.get('r', v.id), '<a/>');
});
