// The draw.io version in one place: the file DRAWIO_VERSION at the top of the
// repository (read by fetch-drawio, the Dockerfile, upgrade-drawio,
// check-updates and the tests). Plus what is installed and what the AI's
// shape catalog was built from.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TAG = /^v\d+\.\d+\.\d+$/;

const read = p => { try { return readFileSync(path.join(ROOT, p), 'utf8'); } catch { return null; } };

// the version the repository asks for (DRAWIO_VERSION)
export function wantedVersion() {
  const v = (read('DRAWIO_VERSION') || '').trim();
  if (!TAG.test(v)) throw new Error('DRAWIO_VERSION must hold a tag like v32.7.7, found: ' + JSON.stringify(v));
  return v;
}
// the version in drawio-webapp (written by fetch-drawio), or null
export function installedVersion() {
  const v = read('drawio-webapp/DRAWIO_VERSION.txt');
  return v ? v.trim() : null;
}
// the version server/ai/shapes.json was built from, or null
export function catalogVersion() {
  try { return JSON.parse(read('server/ai/shapes.json')).drawio || null; } catch { return null; }
}

export const norm = v => String(v || '').trim().replace(/^v/, '');
export function compare(a, b) {
  const x = norm(a).split('.').map(Number), y = norm(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
// "<= 32.6.8", "<31.4.4", ">= 1.2, < 2" -> true / false; null when it cannot be read
export function inRange(version, range) {
  const parts = String(range || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) {
    const m = /^(<=|>=|<|>|=|==)?\s*v?(\d+(?:\.\d+){0,2})$/.exec(p);
    if (!m) return null;
    const c = compare(version, m[2]);
    const ok = { '<=': c <= 0, '>=': c >= 0, '<': c < 0, '>': c > 0, '=': c === 0, '==': c === 0 }[m[1] || '='];
    if (!ok) return false;
  }
  return true;
}
