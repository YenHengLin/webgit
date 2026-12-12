// fetch / pull / push 測試(SSH 遠端模式):用 git init --bare 當遠端 repo,WebGit 操作 clone 出來的工作目錄,
// 另一個 clone(用 git CLI)負責製造「別人推上去的 commit」,最後都用 git CLI 驗證結果與 fsck。
// 用法: node tests/remote_sync.mjs   (Windows 用 WEBGIT_WSL=發行版;Linux / macOS 直接用本機 sh)
import { execFileSync } from 'node:child_process';
import { CliRepo, explainRemote } from '../web/gitcli.js';
import { startServe } from './remote_helper.mjs';

const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
const useWsl = process.platform === 'win32';
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function msgOf(fn) { try { await fn(); return ''; } catch (e) { return e.message; } }
const sh = (cmd) => (useWsl
  ? execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' } })
  : execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const root = sh('mktemp -d /tmp/webgit-sync-XXXXXX');
const G = (dir, args) => sh(`cd '${dir}' && ${ENV} git ${args}`);
const A = `${root}/a`, B = `${root}/b`, ORIGIN = `${root}/origin.git`;

const serve = await startServe({ ssh: useWsl ? JSON.stringify(['wsl', '-d', distro, '-e']) : 'local' });
const open = async (d) => CliRepo.open((await serve.open(`${useWsl ? 'wsl' : 'local'}:${d}`)).fs);

try {
  console.log('== 錯誤訊息翻譯');
  check('rejected non-fast-forward', /遠端有你還沒有的 commit/.test(explainRemote(' ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to \'x\'', '推送')));
  check('rejected fetch first', /遠端有你還沒有的 commit/.test(explainRemote(' ! [rejected] main -> main (fetch first)', '推送')));
  check('需要認證(prompt 被關閉)', /需要認證/.test(explainRemote('fatal: could not read Username for \'https://x\': terminal prompts disabled', '抓取')));
  check('需要認證(ssh)', /需要認證/.test(explainRemote('git@x: Permission denied (publickey).\nfatal: Could not read from remote repository.', '抓取')));
  check('沒有 upstream', /還沒有設定 upstream/.test(explainRemote('fatal: The current branch dev has no upstream branch.', '推送')));
  check('找不到遠端 repo', /找不到遠端 repo/.test(explainRemote("fatal: '/nope' does not appear to be a git repository\nfatal: Could not read from remote repository.", '抓取')));
  check('連不上', /連不上/.test(explainRemote('fatal: unable to access \'http://x/\': Could not resolve host: x', '抓取')));
  check('沒有設定遠端', /沒有設定任何遠端/.test(explainRemote("fatal: No configured push destination.", '推送')));

  console.log('== 準備遠端與兩份 clone');
  sh(`git init -q --bare -b main '${ORIGIN}' && git clone -q '${ORIGIN}' '${A}' 2>/dev/null && git clone -q '${ORIGIN}' '${B}' 2>/dev/null`);
  G(A, 'config user.name T && git -C . config user.email t@x');
  G(B, 'config user.name T && git -C . config user.email t@x');
  sh(`cd '${A}' && echo 1 > f.txt && git add f.txt && ${ENV} git commit -qm c1 && git push -q -u origin main 2>&1`);
  G(B, 'pull -q origin main');
  const repo = await open(A);

  console.log('== 同步狀態');
  let s = await repo.syncInfo();
  check('已追蹤 origin/main,ahead/behind 0', s.upstream === 'origin/main' && s.remote === 'origin' && s.ahead === 0 && s.behind === 0 && !s.detached, JSON.stringify(s));
  sh(`cd '${A}' && git checkout -q -b topic`);
  s = await repo.syncInfo();
  check('新分支沒有 upstream', s.upstream === null && s.branch === 'topic' && eq(s.remotes, ['origin']), JSON.stringify(s));
  sh(`cd '${A}' && git checkout -q main`);

  console.log('== fetch');
  sh(`cd '${B}' && echo 2 >> f.txt && ${ENV} git commit -qam c2 && git push -q origin main 2>&1`);
  s = await repo.syncInfo();
  check('fetch 前看不到別人的 commit', s.behind === 0);
  let r = await repo.fetch();
  s = await repo.syncInfo();
  check('fetch 後 behind = 1', s.behind === 1 && s.ahead === 0 && r.changed === true, JSON.stringify([r, s]));
  check('fetch 不動工作目錄與 HEAD', G(A, 'rev-list --count HEAD') === '1' && G(A, 'status --porcelain') === '');
  r = await repo.fetch();
  check('再 fetch:沒有新東西', r.changed === false);

  console.log('== pull(快轉)');
  r = await repo.pull({ mode: 'ff-only' });
  check('快轉成功', r.type === 'ff' && G(A, 'rev-parse HEAD') === G(B, 'rev-parse HEAD'), JSON.stringify(r));
  r = await repo.pull({ mode: 'ff-only' });
  check('已經最新', r.type === 'up-to-date');

  console.log('== push');
  sh(`cd '${A}' && echo 3 >> f.txt && ${ENV} git commit -qam c3`);
  s = await repo.syncInfo();
  check('ahead = 1', s.ahead === 1 && s.behind === 0);
  r = await repo.push();
  check('push 成功', r.type === 'pushed' && G(ORIGIN, 'rev-parse main') === G(A, 'rev-parse HEAD'), JSON.stringify(r));
  r = await repo.push();
  check('沒有東西可推', r.type === 'up-to-date');
  sh(`cd '${A}' && git checkout -q -b topic2`);
  let m = await msgOf(() => repo.push());
  check('沒有 upstream:說明並建議設定', /還沒有設定 upstream/.test(m), m);
  r = await repo.push({ setUpstream: true });
  check('推送並設定 upstream', r.type === 'pushed' && G(ORIGIN, 'rev-parse topic2') === G(A, 'rev-parse HEAD') && (await repo.syncInfo()).upstream === 'origin/topic2', JSON.stringify(r));
  sh(`cd '${A}' && git checkout -q main`);

  console.log('== 分岔:拒絕推送、ff-only 失敗、合併 pull');
  G(B, 'pull -q origin main'); sh(`cd '${B}' && echo b >> g.txt && git add g.txt && ${ENV} git commit -qm cb && git push -q origin main 2>&1`);
  sh(`cd '${A}' && echo a >> h.txt && git add h.txt && ${ENV} git commit -qm ca`);
  m = await msgOf(() => repo.push());
  check('push 被拒絕:說明要先 pull', /遠端有你還沒有的 commit/.test(m) && /Pull/.test(m), m);
  check('被拒絕後遠端沒被動到', G(ORIGIN, 'log --format=%s -1 main') === 'cb');
  s = await repo.syncInfo();
  check('push 被拒絕後 behind 也更新', s.ahead === 1 && s.behind === 1, JSON.stringify(s));  // 被拒絕時順便 fetch,讓 behind 馬上正確
  m = await msgOf(() => repo.pull({ mode: 'ff-only' }));
  check('ff-only 無法快轉:說明', /無法快轉/.test(m), m);
  r = await repo.pull({ mode: 'merge' });
  check('合併 pull:建立 merge commit', r.type === 'merge' && G(A, 'rev-list --parents -1 HEAD').split(' ').length === 3, JSON.stringify(r));
  r = await repo.push();
  check('合併後可推送', r.type === 'pushed' && G(ORIGIN, 'rev-parse main') === G(A, 'rev-parse HEAD'));

  console.log('== 衝突:沿用現有的合併 / rebase 流程');
  G(B, 'pull -q origin main'); sh(`cd '${B}' && echo B > f.txt && ${ENV} git commit -qam fb && git push -q origin main 2>&1`);
  sh(`cd '${A}' && echo A > f.txt && ${ENV} git commit -qam fa`);
  r = await repo.pull({ mode: 'merge' });
  check('pull 合併衝突:回報衝突檔案', r.type === 'conflict' && eq(r.paths, ['f.txt']), JSON.stringify(r));
  check('進入合併狀態(可用現有介面解衝突或放棄)', (await repo.opState())?.kind === 'merge');
  await repo.abortOp();
  r = await repo.pull({ mode: 'rebase' });
  check('pull --rebase 衝突:回報衝突', r.type === 'conflict' && (await repo.opState())?.kind === 'rebase', JSON.stringify(r));
  await repo.rebaseAbort();
  check('放棄後回到原樣', G(A, 'status --porcelain') === '' && G(A, 'log --format=%s -1') === 'fa');
  G(A, 'reset -q --hard origin/main');

  console.log('== pull --rebase 成功');
  sh(`cd '${B}' && echo r1 > r.txt && git add r.txt && ${ENV} git commit -qm rb && git push -q origin main 2>&1`);
  sh(`cd '${A}' && echo l1 > l.txt && git add l.txt && ${ENV} git commit -qm la`);
  r = await repo.pull({ mode: 'rebase' });
  check('rebase 完成、歷史一直線', r.type === 'done' && G(A, 'log --format=%s -3') === 'la\nrb\nfb' && G(A, 'rev-list --merges --count HEAD') === '1', JSON.stringify(r) + G(A, 'log --format=%s -3'));
  r = await repo.push();
  check('rebase 後推送', r.type === 'pushed');

  console.log('== 其他錯誤');
  sh(`cd '${A}' && echo dirty >> f.txt`);
  G(B, 'pull -q origin main'); sh(`cd '${B}' && echo r2 >> r.txt && ${ENV} git commit -qam rb2 && git push -q origin main 2>&1`);
  m = await msgOf(() => repo.pull({ mode: 'merge' }));
  check('有未提交修改:請先 commit 或 stash', /commit 或 stash/.test(m), m);
  sh(`cd '${A}' && git checkout -q -- f.txt`);
  sh(`cd '${A}' && git remote set-url origin '${root}/nowhere.git'`);
  m = await msgOf(() => repo.fetch());
  check('遠端網址錯誤:說明找不到遠端 repo', /找不到遠端 repo/.test(m), m);
  sh(`cd '${A}' && git remote remove origin`);
  m = await msgOf(() => repo.fetch());
  check('沒有任何遠端:說明', /沒有設定任何遠端/.test(m), m);
  check('沒有遠端時 syncInfo 不會丟錯', (await repo.syncInfo()).remotes.length === 0);
  check('fsck', (() => { try { G(A, 'fsck --strict'); G(ORIGIN, 'fsck --strict'); return true; } catch { return false; } })());
} finally {
  serve.stop();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
