// Moves the project to another draw.io version and checks it:
//
//   npm run upgrade-drawio -- v32.8.0            upgrade; keep it when every test passes
//   npm run upgrade-drawio -- v32.8.0 --try      the same, then always go back
//   ... --skip-e2e                               only the unit tests (quick look; not for deploying)
//   npm run upgrade-drawio -- --restore          go back after a run that was cut off
//
// Steps: check the tag exists -> keep a copy of the current draw.io, shape
// catalog and DRAWIO_VERSION -> download the new draw.io -> rebuild the AI
// shape catalog -> unit tests -> E2E tests (00-drawio-api first: it names
// the draw.io internals that changed) -> keep or restore -> summary.
// A log of the run goes to upgrade-logs/ (not in git).
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, renameSync, rmSync, copyFileSync, writeFileSync, readFileSync, mkdirSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import { ROOT, TAG, wantedVersion, compare } from './drawio-version.mjs';

const args = process.argv.slice(2);
const tag = args.find(a => !a.startsWith('--'));
const tryOnly = args.includes('--try');
const skipE2e = args.includes('--skip-e2e');
const P = p => path.join(ROOT, p);
const BACKUP = { webapp: P('.drawio-prev'), shapes: P('.shapes-prev.json'), version: P('.drawio-version-prev') };
if (args.includes('--restore')) {
  if (!existsSync(BACKUP.version)) { console.log('戻すものはありません'); process.exit(0); }
  restore();
  console.log('元の版に戻しました: ' + wantedVersion());
  process.exit(0);
}
if (existsSync(BACKUP.version)) {
  console.error('前回の実行が途中で止まっています。先に npm run upgrade-drawio -- --restore で元に戻してください');
  process.exit(1);
}
if (!tag || !TAG.test(tag)) {
  console.error('usage: npm run upgrade-drawio -- v32.8.0 [--try] [--skip-e2e]');
  process.exit(64);
}
const from = wantedVersion();
mkdirSync(P('upgrade-logs'), { recursive: true });
const logFile = P(`upgrade-logs/${new Date().toISOString().replace(/[:.]/g, '-')}-${from}-to-${tag}.log`);
const logStream = createWriteStream(logFile);
const say = (...a) => { const s = a.join(' '); console.log(s); logStream.write(s + '\n'); };

// runs a command, shows and logs its output; resolves to its exit code
function run(cmd, cmdArgs, env = {}) {
  say(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
  return new Promise(resolve => {
    const p = spawn(cmd, cmdArgs, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [p.stdout, p.stderr]) s.on('data', d => { process.stdout.write(d); logStream.write(d); });
    p.on('close', code => resolve(code ?? 1));
  });
}

function backup() {
  for (const p of Object.values(BACKUP)) rmSync(p, { recursive: true, force: true });
  if (existsSync(P('drawio-webapp'))) renameSync(P('drawio-webapp'), BACKUP.webapp);
  copyFileSync(P('server/ai/shapes.json'), BACKUP.shapes);
  copyFileSync(P('DRAWIO_VERSION'), BACKUP.version);
}
function restore() {
  rmSync(P('drawio-webapp'), { recursive: true, force: true });
  if (existsSync(BACKUP.webapp)) renameSync(BACKUP.webapp, P('drawio-webapp'));
  copyFileSync(BACKUP.shapes, P('server/ai/shapes.json'));
  copyFileSync(BACKUP.version, P('DRAWIO_VERSION'));
  dropBackup();
}
function dropBackup() {
  for (const p of Object.values(BACKUP)) rmSync(p, { recursive: true, force: true });
}
const shapeNames = file => new Set(JSON.parse(readFileSync(file, 'utf8')).shapes.map(s => s.name));

const result = { from, to: tag, steps: [] };
const step = (name, ok, note = '') => { result.steps.push({ name, ok, note }); say(`\n[${ok ? 'OK' : 'NG'}] ${name}${note ? ' — ' + note : ''}`); return ok; };

say(`draw.io ${from} → ${tag}${tryOnly ? '（試すだけ。最後に元へ戻します）' : ''}`);
if (compare(tag, from) === 0 && !tryOnly) say('（同じ版です。取り直してテストします）');
if (compare(tag, from) < 0) say('（古い版に戻します）');

// 1. the tag exists
try {
  const out = execFileSync('git', ['ls-remote', '--tags', 'https://github.com/jgraph/drawio.git', `refs/tags/${tag}`], { encoding: 'utf8' });
  if (!out.trim()) { step('タグの確認', false, `${tag} は jgraph/drawio にありません`); process.exit(1); }
  step('タグの確認', true, out.split(/\s/)[0]);
} catch (e) {
  step('タグの確認', false, e.message);
  process.exit(1);
}

backup();
// Ctrl+C: go back to the old version
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { say(`\n中断しました。元の ${from} に戻します`); try { restore(); } catch (e) { say('戻せませんでした: ' + e.message + '（npm run upgrade-drawio -- --restore）'); } process.exit(130); });
}
let ok = true;
try {
  // 2. download, 3. catalog
  ok = step('draw.io の取得', (await run(process.execPath, ['scripts/fetch-drawio.mjs'], { DRAWIO_VERSION: tag })) === 0);
  if (ok) {
    writeFileSync(P('DRAWIO_VERSION'), tag + '\n');
    ok = step('AI 図形カタログの作り直し', (await run(process.execPath, ['scripts/build-shapes.mjs'])) === 0);
  }
  if (ok) {
    const before = shapeNames(BACKUP.shapes), after = shapeNames(P('server/ai/shapes.json'));
    const added = [...after].filter(n => !before.has(n)), removed = [...before].filter(n => !after.has(n));
    result.shapes = { before: before.size, after: after.size, added: added.length, removed: removed.length };
    say(`図形カタログ: ${before.size} → ${after.size}（追加 ${added.length}、なくなった ${removed.length}）`);
    if (removed.length) say('  なくなった図形（先頭 30）: ' + removed.slice(0, 30).join(', '));
  }
  // 4. unit tests, 5. E2E (the API check first, so that its message comes early)
  if (ok) ok = step('単体テスト', (await run('npm', ['run', 'test:unit'])) === 0);
  if (ok && !skipE2e) {
    ok = step('draw.io 内部 API の確認（00-drawio-api）', (await run('npx', ['playwright', 'test', '00-drawio-api'])) === 0);
    if (ok) ok = step('E2E テスト（全部）', (await run('npx', ['playwright', 'test'])) === 0);
  }
} catch (e) {
  ok = step('実行', false, e.message);
}

// 6. keep or restore
const keep = ok && !tryOnly && !skipE2e;
if (keep) dropBackup();
else restore();
say('\n========== まとめ ==========');
say(`draw.io ${from} → ${tag}: ${ok ? (skipE2e ? '単体テストまで合格（E2E は省略）' : '全テスト合格') : '失敗'}`);
for (const s of result.steps) say(`  ${s.ok ? '✓' : '✗'} ${s.name}${s.note ? '（' + s.note + '）' : ''}`);
if (result.shapes) say(`  図形カタログ ${result.shapes.before} → ${result.shapes.after}（追加 ${result.shapes.added}、なくなった ${result.shapes.removed}）`);
if (keep) {
  say(`\n${tag} にしました（DRAWIO_VERSION、drawio-webapp、server/ai/shapes.json）。次は:`);
  say('  1. リリースノートを確認: https://github.com/jgraph/drawio/releases/tag/' + tag);
  say('  2. git diff で DRAWIO_VERSION と shapes.json の差を見てコミット');
  say('  3. Docker イメージを作り直して配備（docker compose build）。開いたままのタブには再読み込みの案内が出ます');
} else {
  say(`\n元の ${from} に戻しました${tryOnly && ok ? '（試すだけのため）。上げるなら --try を外して実行' : skipE2e && ok ? '（E2E を省略したため。上げるなら --skip-e2e を外して実行）' : '。失敗した内容はログを見てください'}`);
}
say('ログ: ' + path.relative(ROOT, logFile));
logStream.end();
process.exitCode = ok ? 0 : 1;
