// Downloads the draw.io web app (static files only) at a pinned tag into ./drawio-webapp.
// Usage: npm run fetch-drawio                 (the tag in the file DRAWIO_VERSION)
//        DRAWIO_VERSION=v32.8.0 npm run fetch-drawio   (another tag, e.g. to try it)
//        DRAWIO_COMMIT=<sha> ...              (refuse the download unless the tag is that commit)
// To move to another version use `npm run upgrade-drawio -- <tag>` (docs/UPGRADE.md).
import { execFileSync } from 'node:child_process';
import { rmSync, renameSync, existsSync, writeFileSync } from 'node:fs';
import { wantedVersion, TAG as TAG_FORMAT } from './drawio-version.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = process.env.DRAWIO_VERSION || wantedVersion();
if (!TAG_FORMAT.test(TAG)) throw new Error('not a draw.io tag: ' + TAG);
const tmp = path.join(ROOT, '.drawio-src');
const dest = path.join(ROOT, 'drawio-webapp');

const git = (...args) => execFileSync('git', args, { stdio: 'inherit', cwd: ROOT });

rmSync(tmp, { recursive: true, force: true });
git('clone', '--depth', '1', '--branch', TAG, '--filter=blob:none', '--sparse',
  'https://github.com/jgraph/drawio.git', tmp);
execFileSync('git', ['sparse-checkout', 'set', 'src/main/webapp'], { stdio: 'inherit', cwd: tmp });
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim();
if (process.env.DRAWIO_COMMIT && process.env.DRAWIO_COMMIT !== commit) {
  rmSync(tmp, { recursive: true, force: true });
  throw new Error(`tag ${TAG} is commit ${commit}, expected DRAWIO_COMMIT=${process.env.DRAWIO_COMMIT}`);
}

if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
renameSync(path.join(tmp, 'src/main/webapp'), dest);
rmSync(tmp, { recursive: true, force: true });
writeFileSync(path.join(dest, 'DRAWIO_VERSION.txt'), TAG + '\n');
writeFileSync(path.join(dest, 'DRAWIO_COMMIT.txt'), commit + '\n');
console.log('draw.io ' + TAG + ' (' + commit + ') -> ' + dest);
