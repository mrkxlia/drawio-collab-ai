// The draw.io version is the same everywhere, and the helpers that compare
// versions (used by check-updates and upgrade-drawio) work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT, wantedVersion, installedVersion, catalogVersion, compare, inRange } from './drawio-version.mjs';

test('DRAWIO_VERSION, the installed draw.io and the AI shape catalog agree', () => {
  const want = wantedVersion();
  // after changing DRAWIO_VERSION: npm run fetch-drawio && npm run build-shapes (or npm run upgrade-drawio)
  assert.equal(catalogVersion(), want, 'server/ai/shapes.json was built from another draw.io: run npm run build-shapes');
  if (existsSync(path.join(ROOT, 'drawio-webapp'))) {
    assert.equal(installedVersion(), want, 'drawio-webapp is another draw.io: run npm run fetch-drawio');
  }
  // nothing else pins a version (the Dockerfile and compose files read DRAWIO_VERSION)
  for (const f of ['Dockerfile', 'docker-compose.yml', 'docker-compose.test.yml', 'scripts/fetch-drawio.mjs']) {
    const s = readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter(l => !/^\s*(#|\/\/)/.test(l)).join('\n');
    assert.doesNotMatch(s, /v\d+\.\d+\.\d+/, f + ' pins a draw.io version');
  }
});

test('version compare and advisory ranges', () => {
  assert.equal(compare('v32.7.7', '32.8.0'), -1);
  assert.equal(compare('v32.10.0', 'v32.9.9'), 1);
  assert.equal(compare('32.7', 'v32.7.0'), 0);
  assert.equal(inRange('v32.6.8', '<= 32.6.8'), true);
  assert.equal(inRange('v32.7.7', '<= 32.6.8'), false);
  assert.equal(inRange('v31.4.3', '<31.4.4'), true);
  assert.equal(inRange('v31.5.0', '>= 31.0.0, < 31.4.6'), false);
  assert.equal(inRange('v31.2.0', '>= 31.0.0, < 31.4.6'), true);
  assert.equal(inRange('v32.7.7', ''), null);
  assert.equal(inRange('v32.7.7', 'all versions'), null);
});
