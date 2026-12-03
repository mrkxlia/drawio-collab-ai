// Downloads the draw.io web app (static files only) at a pinned tag into ./drawio-webapp.
// Usage: DRAWIO_VERSION=v32.7.7 npm run fetch-drawio
// Upgrade procedure: change the tag, run this, then `npm test`. Only deploy if the E2E tests pass.
import { execFileSync } from 'node:child_process';
import { rmSync, renameSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = process.env.DRAWIO_VERSION || 'v32.7.7';
const tmp = path.join(ROOT, '.drawio-src');
const dest = path.join(ROOT, 'drawio-webapp');

const git = (...args) => execFileSync('git', args, { stdio: 'inherit', cwd: ROOT });

rmSync(tmp, { recursive: true, force: true });
git('clone', '--depth', '1', '--branch', TAG, '--filter=blob:none', '--sparse',
  'https://github.com/jgraph/drawio.git', tmp);
execFileSync('git', ['sparse-checkout', 'set', 'src/main/webapp'], { stdio: 'inherit', cwd: tmp });

if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
renameSync(path.join(tmp, 'src/main/webapp'), dest);
rmSync(tmp, { recursive: true, force: true });
writeFileSync(path.join(dest, 'DRAWIO_VERSION.txt'), TAG + '\n');
console.log('draw.io ' + TAG + ' -> ' + dest);
