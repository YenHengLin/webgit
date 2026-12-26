// 一次跑全部測試(npm test),最後印出總表。Windows / Linux / macOS 都能用。
// 需要:git、Python(serve.py)、Node 與 Python 的 Playwright;
// 遠端相關測試在 Windows 用 WSL(WEBGIT_WSL=發行版名稱),ssh_password_test 另需 WSL 的 openssh-server。
// 只跑部分:node tests/all.mjs run local_sync
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const py = process.platform === 'win32' ? 'python' : 'python3';
const TESTS = [
  ['run', 'node', 'run.mjs'],
  ['undo_test', 'node', 'undo_test.mjs'],
  ['switch_test', 'node', 'switch_test.mjs'],
  ['init_test', 'node', 'init_test.mjs'],
  ['linerev_test', 'node', 'linerev_test.mjs'],
  ['remote_git', 'node', 'remote_git.mjs'],
  ['remote_sync', 'node', 'remote_sync.mjs'],
  ['local_sync', 'node', 'local_sync.mjs'],
  ['ui_sync_test', 'node', 'ui_sync_test.mjs'],
  ['ui_localsync_test', 'node', 'ui_localsync_test.mjs'],
  ['ui_publish_test', 'node', 'ui_publish_test.mjs'],
  ['ui_linerev_test', 'node', 'ui_linerev_test.mjs'],
  ['ui_filetree_test', 'node', 'ui_filetree_test.mjs'],
  ['ui_logmore_test', 'node', 'ui_logmore_test.mjs'],
  ['ui_recent_test', 'node', 'ui_recent_test.mjs'],
  ['ui_search_test', 'node', 'ui_search_test.mjs'],
  ['ui_ux_test', 'node', 'ui_ux_test.mjs'],
  ['ui_design_test', 'node', 'ui_design_test.mjs'],
  ['ui_bigrepo_test', 'node', 'ui_bigrepo_test.mjs'],
  ['run_timeout', py, 'run_timeout.py'],
  ['ui_test', py, 'ui_test.py'],
  ['ui_ssh_test', py, 'ui_ssh_test.py'],
  ['ssh_password_test', py, 'ssh_password_test.py'],
];
const only = process.argv.slice(2);
const results = [];
for (const [name, cmd, file] of TESTS) {
  if (only.length && !only.includes(name)) continue;
  console.log(`\n━━ ${name}`);
  const t0 = Date.now();
  const args = cmd === py ? ['-u', path.join(here, file)] : [path.join(here, file)]; // python -u:輸出不緩衝
  const r = spawnSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, timeout: 600_000,
  });
  process.stdout.write(r.stdout || '');
  const last = (r.stdout || '').trim().split('\n').pop() || '';
  const skipped = /^略過/.test(last);
  results.push({ name, ok: r.status === 0 && !skipped, skipped, sec: ((Date.now() - t0) / 1000).toFixed(0), last });
}
console.log('\n══ 總表');
for (const x of results) console.log(`${x.ok ? '✓' : x.skipped ? '–' : '✗'} ${x.name.padEnd(18)} ${x.sec.padStart(4)}s  ${x.last}`);
const bad = results.filter((x) => !x.ok);
console.log(bad.length ? `\n${bad.length} 個沒通過(含略過):${bad.map((x) => x.name).join(', ')}` : `\n全部 ${results.length} 個測試通過`);
process.exit(bad.length ? 1 : 0);
