// What needs updating: draw.io (new releases and security advisories that
// concern the version in use), npm packages (outdated, npm audit), the Node.js
// line of the Docker image, and whether the AI shape catalog matches draw.io.
//
//   npm run check-updates            a report
//   npm run check-updates -- --json  the same as JSON (for a scheduled job)
//
// Exit code: 0 nothing to do, 1 updates available, 2 a security issue
// concerns the versions in use, 3 something could not be checked.
// It only reads public data (GitHub's API for jgraph/drawio, the npm registry
// through npm, nodejs.org). GITHUB_TOKEN raises GitHub's limit of 60 calls an hour.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, wantedVersion, installedVersion, catalogVersion, compare, inRange, norm } from './drawio-version.mjs';

const json = process.argv.includes('--json');
const UA = { 'User-Agent': 'drawio-collab-check-updates', Accept: 'application/vnd.github+json',
  ...(process.env.GITHUB_TOKEN ? { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN } : {}) };
const report = { drawio: {}, npm: {}, node: {}, problems: [] };
let level = 0; // 0 ok, 1 updates, 2 security
const raise = l => { level = Math.max(level, l); };
const problem = msg => { report.problems.push(msg); };

async function getJson(url, headers = UA) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

// ---------- draw.io ----------
const current = wantedVersion();
report.drawio = { current, installed: installedVersion(), catalog: catalogVersion() };
if (report.drawio.installed && report.drawio.installed !== current) {
  problem(`drawio-webapp is ${report.drawio.installed}, DRAWIO_VERSION is ${current}: npm run fetch-drawio`);
}
if (report.drawio.catalog !== current) {
  problem(`the AI shape catalog is from ${report.drawio.catalog}, DRAWIO_VERSION is ${current}: npm run build-shapes`);
}
try {
  const releases = await getJson('https://api.github.com/repos/jgraph/drawio/releases?per_page=50');
  const tags = releases.filter(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name));
  const newer = tags.filter(r => compare(r.tag_name, current) > 0).sort((a, b) => compare(b.tag_name, a.tag_name));
  report.drawio.latest = tags.length ? tags.map(r => r.tag_name).sort((a, b) => compare(b, a))[0] : null;
  report.drawio.newer = newer.map(r => ({ tag: r.tag_name, date: r.published_at.slice(0, 10), url: r.html_url }));
  if (newer.length) raise(1);
} catch (e) { problem('draw.io releases: ' + e.message); }
try {
  const adv = await getJson('https://api.github.com/repos/jgraph/drawio/security-advisories?per_page=100&state=published');
  report.drawio.advisories = [];
  for (const a of adv) {
    for (const v of a.vulnerabilities || []) {
      const hit = inRange(current, v.vulnerable_version_range);
      if (hit === false) continue;
      report.drawio.advisories.push({ id: a.ghsa_id, cve: a.cve_id, severity: a.severity, summary: a.summary,
        range: v.vulnerable_version_range, patched: v.patched_versions, package: v.package && v.package.name,
        certain: hit === true, url: a.html_url });
      raise(hit === true ? 2 : 1);
    }
  }
} catch (e) { problem('draw.io advisories: ' + e.message); }

// ---------- npm ----------
function npm(args) {
  // npm outdated / audit exit with 1 when they find something
  try { return execFileSync('npm', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return e.stdout || ''; }
}
try {
  const outdated = JSON.parse(npm(['outdated', '--json']) || '{}');
  report.npm.outdated = Object.entries(outdated).map(([name, v]) => ({ name, current: v.current, wanted: v.wanted, latest: v.latest, type: v.type }));
  if (report.npm.outdated.length) raise(1);
} catch (e) { problem('npm outdated: ' + e.message); }
try {
  const audit = JSON.parse(npm(['audit', '--json']) || '{}');
  report.npm.audit = Object.values(audit.vulnerabilities || {}).map(v => ({ name: v.name, severity: v.severity,
    fix: v.fixAvailable === true ? 'npm audit fix' : v.fixAvailable && v.fixAvailable.name ? `${v.fixAvailable.name}@${v.fixAvailable.version}` : 'none',
    via: (v.via || []).map(x => typeof x === 'string' ? x : x.title).slice(0, 3) }));
  if (report.npm.audit.length) raise(2);
} catch (e) { problem('npm audit: ' + e.message); }

// ---------- Node.js (Docker image and this machine) ----------
try {
  const from = /^FROM\s+node:(\d+)/m.exec(readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8'));
  const dist = await getJson('https://nodejs.org/dist/index.json', { 'User-Agent': UA['User-Agent'] });
  const major = from ? Number(from[1]) : null;
  const latestOf = m => dist.find(d => d.version.startsWith(`v${m}.`));
  const lts = dist.find(d => d.lts);
  report.node = { docker: major, dockerLatest: major && latestOf(major) ? latestOf(major).version : null,
    latestLts: lts ? lts.version : null, local: process.version };
  // an LTS line newer than the image's is worth planning for (not urgent)
  if (major && lts && Number(norm(lts.version).split('.')[0]) > major) report.node.newerLts = true;
} catch (e) { problem('Node.js releases: ' + e.message); }

// ---------- report ----------
if (report.problems.length && level < 2) level = Math.max(level, report.problems.some(p => /: HTTP|fetch|timeout|ENOTFOUND/i.test(p)) ? 3 : 1);
report.result = ['ok', 'updates', 'security', 'unchecked'][level];
if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const L = [];
  const d = report.drawio;
  L.push('■ draw.io');
  L.push(`  使用中 ${d.current}（drawio-webapp: ${d.installed || 'なし'}、AI 図形カタログ: ${d.catalog || 'なし'}）`);
  if (d.newer) L.push(d.newer.length ? `  新しい版 ${d.newer.length} 件: ${d.newer.map(r => `${r.tag}（${r.date}）`).join(', ')}\n  → npm run upgrade-drawio -- ${d.newer[0].tag}  （まず試すだけなら末尾に --try）` : `  最新です（${d.latest}）`);
  if (d.advisories) {
    if (!d.advisories.length) L.push('  使用中の版に該当するセキュリティ勧告: なし');
    for (const a of d.advisories) {
      L.push(`  ${a.certain ? '[該当]' : '[要確認：範囲を判定できない]'} ${a.id}${a.cve ? ' ' + a.cve : ''} ${a.severity}: ${a.summary}`);
      L.push(`      影響: ${a.range || '?'}  修正: ${a.patched || '?'}  ${a.url}`);
    }
  }
  L.push('■ npm パッケージ');
  if (report.npm.outdated) {
    if (!report.npm.outdated.length) L.push('  更新: なし');
    for (const o of report.npm.outdated) L.push(`  更新: ${o.name} ${o.current} → ${o.wanted}（最新 ${o.latest}）${o.wanted !== o.latest ? '  ※最新は package.json の指定の範囲外（指定を書き換えて上げる。変更点を確認）' : ''}`);
  }
  if (report.npm.audit) {
    if (!report.npm.audit.length) L.push('  脆弱性: なし');
    for (const a of report.npm.audit) L.push(`  脆弱性: ${a.name} ${a.severity}（${a.via.join(' / ')}）修正: ${a.fix}`);
  }
  if (report.node.docker != null) {
    const n = report.node;
    L.push('■ Node.js');
    L.push(`  Docker イメージ node:${n.docker}（その系列の最新 ${n.dockerLatest}。イメージを作り直すと入る）／最新 LTS ${n.latestLts}／この PC ${n.local}`);
    if (n.newerLts) L.push(`  → 新しい LTS 系列があります。Dockerfile の FROM を上げる計画を（docs/UPGRADE.md）`);
  }
  if (report.problems.length) {
    L.push('■ 確認できなかったこと・ずれ');
    for (const p of report.problems) L.push('  ' + p);
  }
  L.push(`結果: ${{ ok: '対応不要', updates: '更新あり', security: 'セキュリティ対応が必要', unchecked: '一部を確認できず' }[report.result]}`);
  console.log(L.join('\n'));
}
process.exitCode = level;
