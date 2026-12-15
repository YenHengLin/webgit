// SSH 遠端模式的 fetch / pull / push 測試:用 git init --bare 當「伺服器」,
// 一份 clone 由 WebGit(經 serve.py → sh → git)操作,另一份 clone 模擬同事,結果再用 git CLI 驗證。
// 用法: node tests/remote_sync.mjs   (Windows 用 WEBGIT_WSL=發行版名稱 走 WSL;Linux / macOS 直接用本機 sh)
import { execFileSync } from 'node:child_process';
import { CliRepo } from '../web/gitcli.js';
import { startServe } from './remote_helper.mjs';

const native = process.platform !== 'win32' && !process.env.WEBGIT_WSL;
const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, detail); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function throws(fn, re) {
  try { await fn(); return false; } catch (e) { return re.test(e.message) || (console.log('    錯誤訊息:', e.message), false); }
}
const sh = (cmd) => (native
  ? execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
  : execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' } })).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const root = sh('mktemp -d /tmp/webgit-sync-XXXXXX');
const G = (dir, args) => sh(`cd '${dir}' && ${ENV} git ${args}`);
const commit = (dir, file, text, msg) => { sh(`cd '${dir}' && printf '${text}\\n' > '${file}'`); G(dir, `add '${file}'`); G(dir, `commit -qm '${msg}'`); };

const serve = await startServe({ ssh: native ? 'local' : JSON.stringify(['wsl', '-d', distro, '-e']) });
const open = async (d) => CliRepo.open((await serve.open(`${native ? 'local' : 'wsl'}:${d}`)).fs);

try {
  // 「伺服器」(bare)+ 種子 commit + 兩份 clone
  const bare = `${root}/server.git`, me = `${root}/me`, peer = `${root}/peer`;
  sh(`git init -q --bare -b main '${bare}'`);
  sh(`git clone -q '${bare}' '${peer}' 2>/dev/null`);
  G(peer, 'config user.name P && git config user.email p@x');
  commit(peer, 'a.txt', 'a', 'base'); G(peer, 'push -q -u origin main');
  sh(`git clone -q '${bare}' '${me}'`);
  G(me, 'config user.name M && git config user.email m@x');
  let repo = await open(me);

  console.log('== ahead / behind');
  let info = await repo.syncInfo();
  check('剛 clone:upstream = origin/main、ahead 0 / behind 0', info.upstream === 'origin/main' && info.ahead === 0 && info.behind === 0, JSON.stringify(info));
  commit(me, 'm1.txt', 'm1', 'mine 1');
  check('本機多一個 commit:ahead 1', eq((({ ahead, behind }) => [ahead, behind])(await repo.syncInfo()), [1, 0]));

  console.log('== push');
  let r = await repo.push();
  check('push 成功', r.type === 'pushed' && G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'), JSON.stringify(r));
  check('push 後 ahead 0', (await repo.syncInfo()).ahead === 0);
  check('沒有東西可推:up-to-date', (await repo.push()).type === 'up-to-date');

  console.log('== fetch / behind');
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p1.txt', 'p1', 'peer 1'); G(peer, 'push -q');
  check('fetch 之前還看不到遠端更新(behind 0)', (await repo.syncInfo()).behind === 0);
  await repo.fetch();
  info = await repo.syncInfo();
  check('fetch 後 behind 1、本機分支沒動', info.behind === 1 && G(me, 'rev-parse HEAD') !== G(bare, 'rev-parse main') && G(me, 'rev-parse origin/main') === G(bare, 'rev-parse main'), JSON.stringify(info));
  console.log('== 選分支 fetch(主機上的 git)');
  G(me, `update-ref refs/remotes/origin/nope-x ${G(me, 'rev-parse HEAD')}`);
  const fx = await repo.fetch({ branches: ['main', 'nope-x'] });
  check('勾到遠端沒有的分支:略過並移除本機記錄', fx.gone.includes('nope-x') && fx.branches.join() === 'main' && !G(me, 'for-each-ref refs/remotes/origin/nope-x'), JSON.stringify(fx));
  const rbs = await repo.remoteBranches();
  check('remoteBranches / lsRemoteBranches 可用', rbs.upstream === 'main' && rbs.branches.some((b) => b.name === 'main' && b.local) && (await repo.lsRemoteBranches()).includes('main'), JSON.stringify(rbs));

  console.log('== push 被拒(non-fast-forward)');
  commit(me, 'm2.txt', 'm2', 'mine 2');
  check('push 被拒:說明要先 Pull', await throws(() => repo.push(), /被拒絕[\s\S]*先.*Pull/));
  check('被拒後遠端沒被動到', G(bare, 'rev-parse main') !== G(me, 'rev-parse HEAD'));

  console.log('== pull');
  check('ff-only 分岔了:說明改用合併 / rebase', await throws(() => repo.pull({ mode: 'ff-only' }), /不能快轉[\s\S]*Pull\(合併\)/));
  check('失敗後本機沒有進行中的操作', !(await repo.opState()));
  r = await repo.pull({ mode: 'merge' });
  check('pull(合併):產生 merge commit、含雙方的檔案', r.type === 'merge' && G(me, 'log -1 --format=%P').split(' ').length === 2 && sh(`ls '${me}'`).split('\n').join() === 'a.txt,m1.txt,m2.txt,p1.txt', JSON.stringify(r));
  r = await repo.push();
  check('pull 後 push 成功', r.type === 'pushed' && G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'));
  check('遠端 fsck', (() => { try { G(bare, 'fsck --strict'); return true; } catch { return false; } })());

  // ff-only 能快轉
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p2.txt', 'p2', 'peer 2'); G(peer, 'push -q');
  r = await repo.pull({ mode: 'ff-only' });
  check('pull(只快轉):快轉到遠端', r.type === 'ff' && G(me, 'rev-parse HEAD') === G(bare, 'rev-parse main') && G(me, 'status --porcelain') === '', JSON.stringify(r));
  check('已經最新:up-to-date', (await repo.pull()).type === 'up-to-date');

  // rebase
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p3.txt', 'p3', 'peer 3'); G(peer, 'push -q');
  commit(me, 'm3.txt', 'm3', 'mine 3');
  r = await repo.pull({ mode: 'rebase' });
  check('pull(rebase):我的 commit 接在遠端後面、歷史一直線', r.type === 'done' && G(me, 'log --format=%s -3') === 'mine 3\npeer 3\npeer 2' && G(me, 'rev-list --merges --count HEAD~3..HEAD') === '0', G(me, 'log --format=%s -3'));
  await repo.push();

  console.log('== pull 衝突(沿用解衝突流程)');
  G(peer, 'pull -q --no-rebase'); commit(peer, 'c.txt', 'peer side', 'peer c'); G(peer, 'push -q');
  commit(me, 'c.txt', 'my side', 'my c');
  r = await repo.pull({ mode: 'merge' });
  check('回報衝突檔、merge 進行中', r.type === 'conflict' && eq(r.paths, ['c.txt']) && (await repo.opState())?.kind === 'merge', JSON.stringify(r));
  check('衝突中不能再 push/pull 的前置:Pull 被擋下', await throws(() => repo.pull(), /還沒完成/));
  await repo.fs.write('c.txt', new TextEncoder().encode('peer side\nmy side\n'));
  await repo.stage(['c.txt']);
  await repo.commit((await repo.opState()).message);
  r = await repo.push();
  check('解完衝突、commit 後 push 成功', r.type === 'pushed' && G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'));
  check('server 上的 c.txt 是解好的', G(bare, 'show main:c.txt') === 'peer side\nmy side');

  console.log('== 沒有 upstream / 沒有 remote');
  G(me, 'checkout -qb feature'); commit(me, 'f.txt', 'f', 'feature 1');
  info = await repo.syncInfo();
  check('新分支沒有 upstream', info.upstream === null && eq(info.remotes, ['origin']));
  check('pull 說明沒有 upstream', await throws(() => repo.pull(), /還沒有 upstream/));
  r = await repo.push();
  check('push 自動 -u 建立 upstream', r.type === 'pushed' && r.created && G(me, 'rev-parse --abbrev-ref feature@{u}') === 'origin/feature' && G(bare, 'rev-parse feature') === G(me, 'rev-parse HEAD'), JSON.stringify(r));
  const lone = `${root}/lone`;
  sh(`git init -q -b main '${lone}'`); commit(lone, 'x', 'x', 'x');
  const r2 = await open(lone);
  check('沒有 remote:fetch 說明原因', await throws(() => r2.fetch(), /還沒有設定遠端/));
  check('沒有 remote:push 說明原因', await throws(() => r2.push(), /還沒有設定遠端/));

  console.log('== 遠端出錯');
  G(me, 'checkout -q main');
  // Fetch 只抓目前分支 upstream 的 remote(origin),所以暫時把 origin 指到壞掉的位置
  const originUrl = G(me, 'remote get-url origin');
  G(me, `remote set-url origin '${root}/nope.git'`);
  check('fetch 找不到遠端 repo:有說明', await throws(() => repo.fetch(), /找不到遠端儲存庫|連不到遠端/));
  G(me, "remote set-url origin 'https://127.0.0.1:9/x.git'");
  check('連不到的網址:說明網路問題', await throws(() => repo.fetch(), /連不到遠端/));
  // 認證失敗:ssh 要金鑰但沒有 → BatchMode 不會卡住
  G(me, "remote set-url origin 'ssh://nobody@127.0.0.1:9/x.git'");
  check('ssh 連不上:不會卡住並說明', await throws(() => repo.fetch(), /連不到遠端|需要認證/));
  G(me, `remote set-url origin '${originUrl}'`);
  // 別的 remote 壞掉不影響 Fetch(以前用 --all 會連帶失敗)
  G(me, `remote add broken '${root}/nope.git'`);
  check('別的 remote 壞掉:Fetch 照樣成功', !(await throws(() => repo.fetch(), /./)));
  G(me, 'remote remove broken');
  // 遠端 hook 拒絕
  sh(`printf '#!/bin/sh\\necho "no pushing today" >&2\\nexit 1\\n' > '${bare}/hooks/pre-receive' && chmod +x '${bare}/hooks/pre-receive'`);
  commit(me, 'h.txt', 'h', 'hook me');
  check('遠端 hook 拒絕:顯示遠端訊息', await throws(() => repo.push(), /遠端拒絕[\s\S]*no pushing today/));
  sh(`rm '${bare}/hooks/pre-receive'`);
  // 遠端分支被刪
  G(peer, 'push -q origin --delete feature 2>&1 || true');
  G(me, 'checkout -q feature');
  await repo.fetch();
  info = await repo.syncInfo();
  check('upstream 被刪除:gone', info.gone === true, JSON.stringify(info));
  check('upstream 被刪除:pull 說明', await throws(() => repo.pull(), /已經不存在/));
  r = await repo.push();
  check('upstream 被刪除:push 會重新建立', r.type === 'pushed' && G(bare, 'rev-parse feature') === G(me, 'rev-parse HEAD') && (await repo.syncInfo()).gone === false, JSON.stringify(r));
  check('本機 fsck', (() => { try { G(me, 'fsck --strict'); return true; } catch { return false; } })());
} finally {
  serve.stop();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
