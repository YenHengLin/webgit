// 本機資料夾模式的 Fetch / Pull / Push(經 serve.py 的 local: 目標)測試:
// WASM 引擎(git.js)開資料夾,同步動作交給 localsync.js(serve.py 在同一資料夾跑 git),再用 git CLI 驗證。
// 用法: node tests/local_sync.mjs   (Windows 需要 Git for Windows 的 sh;Linux / macOS 直接跑)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { openLocalSyncer } from '../web/localsync.js';
import { nodeFs } from './nodefs.mjs';
import { startServe } from './remote_helper.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const sh = (cmd) => execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const G = (d, a) => sh(`cd '${d}' && ${ENV} git ${a}`);
const commit = (d, f, t, m) => { sh(`printf '${t}\\n' > '${d}/${f}'`); G(d, `add '${f}'`); G(d, `commit -qm '${m}'`); };

// 暫存資料夾由 Node 建立:Windows 上 Git Bash 的 /tmp 和 Node 看到的 /tmp(D:\tmp)不是同一個地方,
// 改用 C:/Users/.../Temp/... 這種兩邊都看得懂的路徑
const root = (await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-lsync-'))).replace(/\\/g, '/');
const bare = `${root}/server.git`, me = `${root}/me`, peer = `${root}/peer`, other = `${root}/other`;
sh(`git init -q --bare -b main '${bare}' && git clone -q '${bare}' '${peer}' 2>/dev/null`);
G(peer, 'config user.name P'); G(peer, 'config user.email p@x');
commit(peer, 'a.txt', 'a', 'base'); G(peer, 'push -q -u origin main');
sh(`git clone -q '${bare}' '${me}' 2>/dev/null && git clone -q '${bare}' '${other}' 2>/dev/null`);
G(me, 'config user.name M'); G(me, 'config user.email m@x');

const serve = await startServe({ ssh: 'local' });
try {
  const wasm = await Repo.open(nodeFs(me), core);
  const head = () => wasm.head();

  console.log('== 路徑確認');
  let msg = '';
  try { await openLocalSyncer(other, await head()); } catch (e) { msg = e.message; }
  check('不是同一個 repo(HEAD 一樣但不同資料夾 → 允許;不同 commit 才擋)', msg === '', msg);
  commit(other, 'x.txt', 'x', 'other only');
  msg = '';
  try { await openLocalSyncer(other, await head()); } catch (e) { msg = e.message; }
  check('路徑指到別的專案(commit 不同)被擋並說明', /不是同一個/.test(msg), msg);
  msg = '';
  try { await openLocalSyncer(`${root}/nope`, await head()); } catch (e) { msg = e.message; }
  check('路徑不存在:有中文錯誤', msg !== '', msg);
  msg = '';
  try { await openLocalSyncer('  ', await head()); } catch (e) { msg = e.message; }
  check('空路徑:提示填完整路徑', /完整路徑/.test(msg), msg);

  const sync = await openLocalSyncer(me, await head());
  let info = await sync.syncInfo();
  check('syncInfo:origin/main ↑0 ↓0', info.upstream === 'origin/main' && !info.ahead && !info.behind, JSON.stringify(info));

  console.log('== push(WASM 引擎 commit → 本機 git push)');
  await fs.writeFile(`${me}/w.txt`, 'w\n');
  await wasm.stage(['w.txt']);
  await wasm.commit('wasm commit');
  info = await sync.syncInfo();
  check('WASM commit 後 ahead 1', info.ahead === 1, JSON.stringify(info));
  const r = await sync.push();
  check('push 成功,遠端與本機一致', r.type === 'pushed' && G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'), JSON.stringify(r));
  check('git fsck 通過', /^$/.test(G(bare, 'fsck 2>&1 | grep -v "^Checking\\|dangling" || true')));

  console.log('== fetch / pull(ff)後 WASM 引擎讀得到');
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p1.txt', 'p1', 'peer 1'); G(peer, 'push -q');
  await sync.fetch();
  check('fetch 後 behind 1', (await sync.syncInfo()).behind === 1);
  const p = await sync.pull();
  check('pull 快轉', p.type === 'ff', JSON.stringify(p));
  const w = await wasm.head();
  check('WASM 引擎看到新的 HEAD', w.oid === G(me, 'rev-parse HEAD'));
  const st = await wasm.status();
  check('WASM 狀態乾淨(index 讀得懂 git 寫的)', !st.staged.length && !st.unstaged.length && !st.untracked.length, JSON.stringify(st));
  check('工作目錄有新檔案', (await fs.readFile(`${me}/p1.txt`, 'utf8')) === 'p1\n');

  console.log('== 有多個 remote:Fetch 只抓目前分支的 upstream 所在的 remote');
  // 例如 Gitea 上把別的專案 / 別人的 fork 加成 remote:按 Fetch 不該把它們的分支都抓進來(= 不帶參數的 git fetch)
  const lib = `${root}/lib.git`, libw = `${root}/libw`;
  sh(`git init -q --bare -b main '${lib}' && git init -q -b main '${libw}'`);
  commit(libw, 'l.txt', 'l', 'lib'); G(libw, 'branch lib-feature');
  G(libw, `push -q '${lib}' main lib-feature`);
  G(me, `remote add lib '${lib}'`);
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p2.txt', 'p2', 'peer 2'); G(peer, 'push -q');
  await sync.fetch();
  const refs = G(me, 'for-each-ref --format="%(refname)" refs/remotes');
  check('沒有抓別的 remote 的分支', !/refs\/remotes\/lib\//.test(refs), refs);
  check('upstream 的 remote 有抓到新 commit', (await sync.syncInfo()).behind === 1);
  G(me, 'checkout -qb nou'); // 沒有 upstream 的分支:抓 origin(和 push 預設的對象一樣)
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p3.txt', 'p3', 'peer 3'); G(peer, 'push -q');
  await sync.fetch();
  check('沒有 upstream:抓 origin、不抓別的', G(me, 'rev-parse origin/main') === G(bare, 'rev-parse main') && !/refs\/remotes\/lib\//.test(G(me, 'for-each-ref --format="%(refname)" refs/remotes')));
  G(me, 'checkout -q main'); G(me, 'branch -qD nou');
  G(me, 'fetch -q lib'); G(me, 'branch -q --set-upstream-to=lib/main'); G(me, 'update-ref -d refs/remotes/lib/lib-feature');
  G(libw, 'branch lib-2'); G(libw, `push -q '${lib}' lib-2`);
  await sync.fetch();
  check('upstream 在別的 remote:抓那個 remote', /refs\/remotes\/lib\/lib-2/.test(G(me, 'for-each-ref --format="%(refname)" refs/remotes')));
  G(me, 'branch -q --set-upstream-to=origin/main'); G(me, 'remote remove lib');
  await sync.pull();

  console.log('== 路徑含空白與中文、單引號');
  const odd = `${root}/我的 專案's dir`;
  sh(`git clone -q '${bare}' "${odd}" 2>/dev/null`);
  const wasmOdd = await Repo.open(nodeFs(odd), core);
  const syncOdd = await openLocalSyncer(odd, await wasmOdd.head());
  check('特殊路徑 syncInfo 可用', (await syncOdd.syncInfo()).upstream === 'origin/main');
  await syncOdd.fetch();
  check('特殊路徑 fetch 成功', true);

  console.log('== 衝突:pull(merge)停下來,WASM 引擎看得到衝突');
  G(peer, 'pull -q --no-rebase'); commit(peer, 'a.txt', 'peer-a', 'peer edits a'); G(peer, 'push -q');
  await fs.writeFile(`${me}/a.txt`, 'mine-a\n'); await wasm.stage(['a.txt']); await wasm.commit('mine edits a');
  let conflicted = null;
  try { conflicted = await sync.pull({ mode: 'merge' }); } catch (e) { conflicted = { err: e.message }; }
  check('pull 回報衝突', conflicted?.type === 'conflict' || conflicted?.paths?.length > 0, JSON.stringify(conflicted));
  const st2 = await wasm.status();
  check('WASM 引擎偵測到合併進行中與衝突檔', (await wasm.opState())?.kind === 'merge' && st2.conflicts.includes('a.txt'), JSON.stringify(st2));
  G(me, 'merge --abort');
  check('abort 後乾淨', G(me, 'status --porcelain') === '');
} finally {
  serve.stop();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
