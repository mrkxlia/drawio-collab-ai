// Compares two AI shape catalogs (server/ai/shapes.json) and lists what changed.
//
//   node scripts/diff-shapes.mjs <old.json> <new.json>
//
// The build date ("built") is ignored. Prints each added, removed and changed
// shape as one JSON line, so a catalog rebuilt on CI can be read from the log.
// Exit code: 0 same, 1 different, 64 usage.
import { readFileSync } from 'node:fs';

const [a, b] = process.argv.slice(2);
if (!a || !b) { console.error('usage: node scripts/diff-shapes.mjs <old.json> <new.json>'); process.exit(64); }
const load = f => JSON.parse(readFileSync(f, 'utf8'));
const before = load(a), after = load(b);
const byName = c => new Map(c.shapes.map(s => [s.name, s]));
const old = byName(before), now = byName(after);
const added = [...now.keys()].filter(n => !old.has(n));
const removed = [...old.keys()].filter(n => !now.has(n));
const changed = [...now.keys()].filter(n => old.has(n) && JSON.stringify(old.get(n)) !== JSON.stringify(now.get(n)));
const head = [];
if (before.drawio !== after.drawio) head.push(`drawio: ${before.drawio} -> ${after.drawio}`);
if (JSON.stringify(before.libs) !== JSON.stringify(after.libs)) head.push(`libs: ${before.libs} -> ${after.libs}`);
const orderOnly = !added.length && !removed.length && !changed.length && !head.length &&
  JSON.stringify(before.shapes) !== JSON.stringify(after.shapes);
console.log(`shapes: ${old.size} -> ${now.size} (added ${added.length}, removed ${removed.length}, changed ${changed.length})`);
for (const h of head) console.log(h);
for (const n of added) console.log('+ ' + JSON.stringify(now.get(n)));
for (const n of removed) console.log('- ' + JSON.stringify(old.get(n)));
for (const n of changed) console.log('~ ' + JSON.stringify(now.get(n)));
if (orderOnly) console.log('the order of the shapes differs');
process.exit(head.length || added.length || removed.length || changed.length || orderOnly ? 1 : 0);
