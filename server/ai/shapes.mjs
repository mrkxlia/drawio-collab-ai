// The shape catalog (shapes.json, built by scripts/build-shapes.mjs from
// draw.io's sidebar) and a small keyword search over it.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shapes.json');

let catalog = null;
function load() {
  if (!catalog) {
    let data = { shapes: [] };
    try { data = JSON.parse(readFileSync(FILE, 'utf8')); } catch { /* no catalog: search finds nothing */ }
    const byName = new Map();
    for (const s of data.shapes) {
      s.words = (s.name + ' ' + s.title + ' ' + s.lib).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      byName.set(s.name, s);
    }
    catalog = { list: data.shapes, byName, drawio: data.drawio || null };
  }
  return catalog;
}

export function getShape(name) {
  return load().byName.get(String(name)) || null;
}

// the draw.io version the catalog was built from
export function catalogVersion() {
  return load().drawio;
}

export function shapeCount() {
  return load().list.length;
}

// Ranks shapes by how many query words match their name / title / library.
// An exact word counts more than a prefix; "aws" or "azure" in the query
// narrows to that library.
export function searchShapes(query, limit = 10) {
  const words = String(query || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const libWords = { aws: 'aws4', amazon: 'aws4', azure: 'azure', microsoft: 'azure', gcp: 'gcp2', google: 'gcp2',
    cisco: 'cisco19', k8s: 'kubernetes', kubernetes: 'kubernetes', flowchart: 'flowchart', uml: 'uml', bpmn: 'bpmn2' };
  const lib = words.map(w => libWords[w]).find(Boolean);
  const scored = [];
  for (const s of load().list) {
    if (lib && !s.name.startsWith(lib)) continue;
    let score = 0;
    for (const w of words) {
      if (libWords[w]) continue;
      if (s.words.includes(w)) score += 3;
      else if (s.words.some(x => x.startsWith(w))) score += 1;
    }
    if (!score) continue;
    // prefer short names (the plain "ec2" over "ec2_instance_contents") and resource icons
    score -= s.name.length / 200;
    if (/resIcon=/.test(s.style)) score += 0.5;
    scored.push([score, s]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, Math.max(1, Math.min(25, limit))).map(([, s]) => {
    const r = { name: s.name, title: s.title, w: s.w, h: s.h };
    if (s.edge) r.edge = true;
    return r;
  });
}
