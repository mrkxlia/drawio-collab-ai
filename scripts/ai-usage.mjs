// AI use and its estimated cost, from the audit log (DATA_DIR/audit/ai-YYYYMMDD.jsonl).
//
//   npm run ai-usage                         this month, by day
//   npm run ai-usage -- --month 202612 --by user     by user | room | model | day
//   npm run ai-usage -- --data /data --json
//
// The cost is what the server estimated for each run (list prices, see
// server/ai/pricing.mjs and AI_PRICE); runs without a price count tokens only.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const dataDir = opt('data', process.env.DATA_DIR || 'data');
const month = opt('month', new Date().toISOString().slice(0, 7).replace('-', ''));
const by = opt('by', 'day');
const json = args.includes('--json');
if (!/^\d{6}$/.test(month)) { console.error('--month must be YYYYMM'); process.exit(64); }
if (!['day', 'user', 'room', 'model'].includes(by)) { console.error('--by must be day, user, room or model'); process.exit(64); }

const dir = path.join(dataDir, 'audit');
let files = [];
try { files = readdirSync(dir).filter(f => f.startsWith(`ai-${month}`) && f.endsWith('.jsonl')).sort(); } catch { /* none */ }
const groups = new Map();
const total = { runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0, applied: 0 };
const decisions = new Map();
for (const f of files) {
  for (const line of readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.kind === 'decision' && r.decision === 'applied') decisions.set(r.run, true);
    if (r.kind !== 'run') continue;
    const key = by === 'day' ? r.ts.slice(0, 10) : by === 'user' ? (r.user && (r.user.sub || r.user.name)) || '?' : by === 'room' ? r.room : `${r.provider}:${r.model}`;
    const g = groups.get(key) || { key, runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0, runIds: [] };
    g.runs++; total.runs++;
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) { const v = (r.usage && r.usage[k]) || 0; g[k] += v; total[k] += v; }
    if (typeof r.usd === 'number') { g.usd += r.usd; total.usd += r.usd; } else { g.unpriced++; total.unpriced++; }
    g.runIds.push(r.run);
    groups.set(key, g);
  }
}
const rows = [...groups.values()].sort((a, b) => (by === 'day' ? a.key.localeCompare(b.key) : b.usd - a.usd || b.runs - a.runs));
for (const g of rows) { g.applied = g.runIds.filter(id => decisions.has(id)).length; total.applied += g.applied; delete g.runIds; }

if (json) {
  console.log(JSON.stringify({ month, by, dataDir, rows, total }, null, 2));
} else {
  const k = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
  const usd = n => '$' + n.toFixed(n < 1 ? 3 : 2);
  console.log(`AI の利用（${month.slice(0, 4)}-${month.slice(4)}、${dataDir}/audit、${{ day: '日', user: '人', room: '部屋', model: 'モデル' }[by]}ごと）`);
  if (!rows.length) console.log('  記録がありません');
  for (const g of rows) {
    console.log(`  ${g.key.padEnd(by === 'day' ? 10 : 24)}  ${String(g.runs).padStart(4)} 回（適用 ${g.applied}）  入力 ${k(g.input)} / 出力 ${k(g.output)} / キャッシュ ${k(g.cacheRead + g.cacheWrite)}  ${g.unpriced === g.runs ? '料金不明' : usd(g.usd) + (g.unpriced ? `（料金不明 ${g.unpriced} 回を除く）` : '')}`);
  }
  console.log(`  合計 ${total.runs} 回（適用 ${total.applied}）  入力 ${k(total.input)} / 出力 ${k(total.output)} / キャッシュ ${k(total.cacheRead + total.cacheWrite)}  ${total.unpriced === total.runs ? '料金不明' : '約 ' + usd(total.usd) + (total.unpriced ? `（料金不明 ${total.unpriced} 回を除く）` : '')}`);
  console.log('  ※料金は定価での見積もりです（割引・リージョン加算・段階料金は含まない）');
}
