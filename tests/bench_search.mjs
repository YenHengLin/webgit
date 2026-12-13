// 「搜尋整個歷史」計時:fast-import 建 N 個 commit(預設 20,000),量搜到底(找不到 → 每個 commit 都看過)要多久。
// 用法: node tests/bench_search.mjs [N] [--remote]
//   預設量 WASM 引擎(Node);--remote 另外量 SSH 遠端模式(Windows 走 WSL,同 remote_git.mjs)。
// 瀏覽器裡的時間由 ui_search_test.mjs 印出(同樣 20,000 個 commit)。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { nodeFs } from './nodefs.mjs';
import { searchFixture } from './search_fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const N = +(process.argv.find((a) => /^\d+$/.test(a)) || 20000);
const time = async (fn) => { const t = performance.now(); const r = await fn(); return [r, Math.round(performance.now() - t)]; };
const searchToEnd = async (repo, starts, q) => {
  let cursor = null, r, n = 0;
  do { r = await repo.searchLog(starts, q, { limit: 400, cursor }); n += r.commits.length; cursor = r.cursor; } while (!r.done);
  return { found: n, scanned: r.scanned };
};

const input = searchFixture(N);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-bench-'));
execFileSync('git', ['init', '-q', '-b', 'main', dir]);
execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input });
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
console.log(`== WASM 引擎(Node ${process.version}),${N.toLocaleString()} 個 commit`);
for (const q of ['nothing-matches-this', 'fix', 'alice']) {
  const repo = await Repo.open(nodeFs(dir), core); // 每次重開,不吃前一次的快取
  const all = [(await repo.head()).oid, ...(await repo.listRefs()).map((r) => r.oid)];
  const [r, ms] = await time(() => searchToEnd(repo, all, q));
  console.log(`  「${q}」:看過 ${r.scanned} 個,找到 ${r.found} 筆,${ms} ms`);
  repo.close();
}
await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

if (process.argv.includes('--remote')) {
  const { CliRepo } = await import('../web/gitcli.js');
  const { startServe } = await import('./remote_helper.mjs');
  const native = process.platform !== 'win32' && !process.env.WEBGIT_WSL;
  const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
  const sh = (cmd, opts = {}) => (native ? execFileSync('sh', ['-c', cmd], { encoding: 'utf8', ...opts })
    : execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' }, ...opts })).replace(/\n$/, '');
  const rdir = sh('mktemp -d /tmp/webgit-bench-XXXXXX');
  sh(`git init -q -b main '${rdir}' && cd '${rdir}' && git fast-import --quiet`, { input });
  const serve = await startServe({ ssh: native ? 'local' : JSON.stringify(['wsl', '-d', distro, '-e']) });
  try {
    const repo = await CliRepo.open((await serve.open(`${native ? 'local' : 'wsl'}:${rdir}`)).fs);
    const all = [(await repo.head()).oid, ...(await repo.listRefs()).map((r) => r.oid)];
    console.log(`== SSH 遠端模式(${native ? '本機 sh' : 'WSL'}),${N.toLocaleString()} 個 commit`);
    for (const q of ['nothing-matches-this', 'fix', 'alice']) {
      const [r, ms] = await time(() => searchToEnd(repo, all, q));
      console.log(`  「${q}」:共 ${r.scanned} 個,找到 ${r.found} 筆,${ms} ms(含 ${Math.ceil(r.found / 400) || 1} 次「載入更多」)`);
    }
  } finally { serve.stop(); sh(`rm -rf '${rdir}'`); }
}
