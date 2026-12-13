// SSH 遠端模式測試:serve.py 用 `wsl -d <發行版> -e` 取代 ssh(和 ssh 到 Linux 主機相同的程式路徑,只差傳輸方式),
// repo 放在 Linux 原生檔案系統。WebGit 的每個操作都經過 serve.py → 遠端 sh → 遠端 git,
// 結果再用 Linux 上的 git 直接驗證。
// 用法: node tests/remote_git.mjs   (WEBGIT_WSL=發行版名稱,預設 Ubuntu22.04)
import { execFileSync } from 'node:child_process';
import { CliRepo } from '../web/gitcli.js';
import { startServe } from './remote_helper.mjs';
import { searchFixture, searchQueries, expectedSearch, searchAll } from './search_fixture.mjs';
import { partialStatusCases } from './status_partial.mjs';

// Windows 用 WSL;Linux / macOS 直接用本機的 sh(serve.py 的 WEBGIT_SSH_CMD=local)
const native = process.platform !== 'win32' && !process.env.WEBGIT_WSL;
const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function throws(fn, re) {
  try { await fn(); return false; } catch (e) { return re.test(e.message) || (console.log('    錯誤訊息:', e.message), false); }
}

/** 在 Linux 上跑 shell 指令 */
const sh = (cmd) => (native
  ? execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
  : execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' } })).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const root = sh('mktemp -d /tmp/webgit-cli-XXXXXX');
let dir;
const G = (args) => sh(`cd '${dir}' && ${ENV} git -c core.quotepath=false ${args}`);
const porcelain = () => G('status --porcelain -uall -z').split('\0').filter(Boolean).sort();

async function mine(repo) {
  const st = await repo.status();
  const keys = new Map();
  for (const s of st.staged) keys.set(s.path, [s.status, ' ']);
  for (const s of st.unstaged) { const k = keys.get(s.path) || [' ', ' ']; k[1] = s.status; keys.set(s.path, k); }
  const out = [...keys].map(([p, k]) => k.join('') + ' ' + p);
  for (const p of st.untracked) out.push('?? ' + p);
  for (const p of st.conflicts) out.push('UU ' + p);
  return out.sort();
}
/** git 的 porcelain 把衝突寫成 UU / AA / DU 等;統一成 UU 比較 */
const norm = (l) => l.map((x) => (/^(DD|AU|UD|UA|DU|AA|UU) /.test(x) ? 'UU ' + x.slice(3) : x)).sort();
async function compare(repo, label) {
  const a = await mine(repo), b = norm(porcelain());
  check(`${label}: status 和 git 一致`, eq(a, b), `\n    webgit: ${JSON.stringify(a)}\n    git:    ${JSON.stringify(b)}`);
}

const serve = await startServe({ ssh: native ? 'local' : JSON.stringify(['wsl', '-d', distro, '-e']) });
async function open(d) {
  const r = await serve.open(`${native ? 'local' : 'wsl'}:${d}`);
  return CliRepo.open(r.fs);
}

try {
  // ---------------------------------------------------------------- 連線錯誤
  console.log('== 連線與開啟');
  check('不存在的資料夾:說明原因', await throws(() => serve.open(`${native ? 'local' : 'wsl'}:${root}/nope`), /遠端沒有這個資料夾/));
  sh(`mkdir -p '${root}/plain'`);
  check('不是 git 儲存庫:說明原因', await throws(() => open(`${root}/plain`), /不是 git 儲存庫/));

  // ---------------------------------------------------------------- 讀取
  dir = `${root}/r1`;
  sh(`mkdir -p '${dir}' && cd '${dir}' && git init -q -b main && git config user.name '遠端 使用者' && git config user.email r@x`);
  sh(`cd '${dir}' && printf 'echo hi\\n' > run.sh && chmod +x run.sh && echo a > a.txt && ln -s a.txt link && mkdir d && echo x > 'd/中文 檔名.txt' && printf '\\000\\001\\002' > bin.dat`);
  G('add -A'); G("commit -qm '第一個 commit' -m '內文第二段'");
  check('子資料夾:請開有 .git 的那一層', await throws(() => open(`${dir}/d`), /子資料夾/));
  let repo = await open(dir);
  let head = await repo.head();
  check('head:分支與 oid', head.branch === 'main' && head.ref === 'refs/heads/main' && !head.detached && head.oid === G('rev-parse HEAD'));
  const c = await repo.readCommit(head.oid);
  check('readCommit:訊息、作者、時間', c.message.startsWith('第一個 commit\n\n內文第二段') && c.author.name === 'T' && c.author.time === +G('log -1 --format=%at') && /^[+-]\d{4}$/.test(c.author.tz) && c.parents.length === 0 && c.tree === G('rev-parse HEAD^{tree}'));
  const tree = await repo.flattenTree(c.tree);
  check('flattenTree:路徑、mode(含中文、symlink、可執行檔)', tree.get('d/中文 檔名.txt')?.mode === '100644' && tree.get('link')?.mode === '120000' && tree.get('run.sh')?.mode === '100755' && tree.size === 5);
  const bin = await repo.blobBytes(tree.get('bin.dat').oid);
  check('blobBytes:二進位內容完整', eq([...bin], [0, 1, 2]));
  check('blobBytes:symlink 內容是連結文字', new TextDecoder().decode(await repo.blobBytes(tree.get('link').oid)) === 'a.txt');
  const ch0 = await repo.commitChanges(head.oid);
  check('commitChanges:第一個 commit 全部是新增', ch0.length === 5 && ch0.every((x) => x.status === 'A' && x.newOid && !x.oldOid));
  await compare(repo, '乾淨');

  // ---------------------------------------------------------------- 狀態
  console.log('== 狀態');
  sh(`cd '${dir}' && chmod -x run.sh && echo b >> a.txt && rm bin.dat && echo n > 'new file.txt' && mkdir -p e/f && echo y > e/f/deep.txt && rm link && ln -s run.sh link`);
  G('add a.txt'); sh(`cd '${dir}' && echo c >> a.txt`);
  await compare(repo, '修改 / 暫存後再改 / 刪除 / chmod / 換 symlink / 深層新檔');
  let st = await repo.status();
  const sa = st.staged.find((x) => x.path === 'a.txt'), ua = st.unstaged.find((x) => x.path === 'a.txt');
  check('暫存區的新舊 oid 對得上 git', sa.oldOid === G('rev-parse HEAD:a.txt') && sa.newOid === G('rev-parse :a.txt') && ua.oldOid === sa.newOid);
  check('工作目錄的讀取:fs.read', new TextDecoder().decode(await repo.fs.read('a.txt')) === 'a\nb\nc\n');
  check('fs.read:symlink 回傳連結文字、資料夾回 null', new TextDecoder().decode(await repo.fs.read('link')) === 'run.sh' && (await repo.fs.read('d')) === null && (await repo.fs.read('nope')) === null);

  await repo.stage(['run.sh', 'bin.dat', 'new file.txt', 'link', 'e/f/deep.txt']);
  await compare(repo, '暫存(含刪除、chmod)');
  await repo.unstage(['new file.txt', 'run.sh']);
  await compare(repo, '取消暫存');
  await repo.discard(['a.txt']);
  check('還原:工作檔回到暫存區版本', sh(`cat '${dir}/a.txt'`) === 'a\nb');
  await repo.stage(['a.txt', 'run.sh', 'new file.txt']);
  const oid1 = await repo.commit('第二個 commit\n\n多行訊息\n');
  check('commit:Linux 上的 git 認為乾淨', eq(porcelain(), []), JSON.stringify(porcelain()));
  check('commit:訊息、作者(遠端設定的名字)', G('log -1 --format=%B').trim() === '第二個 commit\n\n多行訊息' && G('log -1 --format=%an') === '遠端 使用者' && oid1 === G('rev-parse HEAD'));
  check('commit:tree 的 mode 正確', G('ls-tree HEAD link run.sh').split('\n').map((l) => l.split(' ')[0]).join(',') === '120000,100644');
  check('沒有暫存時不能 commit', await throws(() => repo.commit('x'), /沒有任何已暫存/));
  const ch1 = await repo.commitChanges(oid1);
  check('commitChanges 和 diff-tree 一致', eq(ch1.map((x) => x.status + ' ' + x.path), G('diff-tree -r --no-renames --name-status HEAD~1 HEAD').split('\n').map((l) => l.replace('\t', ' ')).sort((a, b) => (a.slice(2) < b.slice(2) ? -1 : 1))));
  repo.author = { name: '設定的作者', email: 'me@x' };
  sh(`cd '${dir}' && echo z >> a.txt`); await repo.stage(['a.txt']); await repo.commit('用設定的作者');
  check('設定裡的作者優先', G('log -1 --format=%an/%ae/%cn') === '設定的作者/me@x/設定的作者');
  repo.author = undefined;

  // ---------------------------------------------------------------- 分支 / 歷史
  console.log('== 分支與歷史');
  await repo.createBranch('feature/x');
  check('建立分支', G('rev-parse feature/x') === G('rev-parse HEAD'));
  check('分支名稱不合法', await throws(() => repo.createBranch('-bad'), /不合法/));
  check('分支已存在', await throws(() => repo.createBranch('feature/x'), /已存在/));
  await repo.checkout('feature/x');
  check('切換分支', G('symbolic-ref --short HEAD') === 'feature/x');
  sh(`cd '${dir}' && echo f >> a.txt`); await repo.stage(['a.txt']); await repo.commit('feature 1');
  sh(`cd '${dir}' && echo g > g.txt`); await repo.stage(['g.txt']); await repo.commit('feature 2');
  G('tag -a v1 -m tag HEAD~1');
  const refs = await repo.listRefs();
  const real = G("for-each-ref --format='%(refname) %(objectname) %(*objectname)' refs/heads refs/tags").split('\n').map((l) => { const [n, o, p] = l.split(' '); return [n, p || o]; }).sort();
  check('listRefs 和 for-each-ref 一致(annotated tag 剝到 commit)', eq(refs.map((r) => [r.name, r.oid]).sort(), real), JSON.stringify(refs));
  const log = await repo.log([head.oid, G('rev-parse feature/x')], 100);
  check('log 和 rev-list --date-order 一致', eq(log.map((x) => x.oid), G('rev-list --date-order main feature/x').split('\n')));
  sh(`cd '${dir}' && echo untracked > g2.txt`);
  await repo.checkout('main');
  check('切回 main:工作檔正確、未追蹤檔保留', sh(`cd '${dir}' && test ! -e g.txt && test -e g2.txt && echo ok`) === 'ok');
  sh(`cd '${dir}' && echo clash > g.txt`);
  check('未追蹤檔案會被覆蓋時拒絕並列出檔名', await throws(() => repo.checkout('feature/x'), /未追蹤檔案會被覆蓋[\s\S]*g\.txt/));
  sh(`cd '${dir}' && rm g.txt g2.txt`);
  await repo.checkout(G('rev-parse feature/x~1'));
  head = await repo.head();
  check('切到某個 commit(detached)', head.detached && head.oid === G('rev-parse feature/x~1'));
  await repo.checkout('main');
  check('不能刪除目前所在的分支', await throws(() => repo.deleteBranch('main'), /目前所在/));

  // ---------------------------------------------------------------- merge
  console.log('== merge');
  let r = await repo.merge('feature/x');
  check('merge 快轉', r.type === 'ff' && G('rev-parse HEAD') === G('rev-parse feature/x') && eq(porcelain(), []));
  check('已經包含:up-to-date', (await repo.merge('feature/x')).type === 'up-to-date');
  G('checkout -qb side HEAD~1'); sh(`cd '${dir}' && echo side > s.txt`); G('add s.txt'); G('commit -qm side'); G('checkout -q main');
  r = await repo.merge('side');
  check('merge 產生 merge commit(訊息和 git 一樣)', r.type === 'merge' && G('log -1 --format=%P').split(' ').length === 2 && G('log -1 --format=%s') === "Merge branch 'side'");
  G('checkout -qb c1 HEAD~1'); sh(`cd '${dir}' && printf 'one\\n' > conflict.txt`); G('add conflict.txt'); G('commit -qm c1');
  G('checkout -q main'); sh(`cd '${dir}' && printf 'two\\n' > conflict.txt`); G('add conflict.txt'); G('commit -qm c2');
  sh(`cd '${dir}' && echo dirty >> a.txt`);
  check('有未 commit 的修改時不能合併', await throws(() => repo.merge('c1'), /還沒 commit 的修改/));
  sh(`cd '${dir}' && git checkout -q a.txt`);
  r = await repo.merge('c1');
  check('merge 衝突:回報衝突檔', r.type === 'conflict' && eq(r.paths, ['conflict.txt']));
  let op = await repo.opState();
  check('opState:merge 進行中', op?.kind === 'merge' && op.heads[0] === G('rev-parse c1') && op.message.startsWith("Merge branch 'c1'"));
  await compare(repo, 'merge 衝突中');
  const v = await repo.conflictVersions('conflict.txt');
  check('conflictVersions:ours / theirs', !v.base && v.ours === G('rev-parse main:conflict.txt') && v.theirs === G('rev-parse c1:conflict.txt'));
  await repo.abortOp();
  check('中止 merge', eq(porcelain(), []) && !(await repo.opState()));
  await repo.merge('c1');
  await repo.fs.write('conflict.txt', new TextEncoder().encode('one\ntwo\n'));
  await repo.stage(['conflict.txt']);
  const mc = await repo.commit((await repo.opState()).message);
  check('解決衝突後 commit 成 merge commit', G('log -1 --format=%P').split(' ').length === 2 && mc === G('rev-parse HEAD') && sh(`cat '${dir}/conflict.txt'`) === 'one\ntwo' && eq(porcelain(), []));

  // resolveConflict 選一邊
  sh(`cd '${dir}' && printf 'keep\n' > del.txt`); G('add del.txt'); G('commit -qm base-del');
  G('checkout -qb r1'); sh(`cd '${dir}' && printf 'r1\n' > rc.txt && rm del.txt`); G('add -A'); G('commit -qm r1');
  G('checkout -q main'); sh(`cd '${dir}' && printf 'main\n' > rc.txt && printf 'main2\n' > del.txt`); G('add -A'); G('commit -qm m1');
  r = await repo.merge('r1');
  check('merge 衝突(修改 / 刪除)', r.type === 'conflict' && eq(r.paths, ['del.txt', 'rc.txt']), JSON.stringify(r));
  await repo.resolveConflict('rc.txt', 'theirs');
  await repo.resolveConflict('del.txt', 'theirs');
  check('整個檔案選一邊(含選「刪除」那一邊)', sh(`cd '${dir}' && cat rc.txt && test ! -e del.txt && echo gone`) === 'r1\ngone');
  await repo.commit('merge r1');
  check('commit 後乾淨', eq(porcelain(), []));

  // ---------------------------------------------------------------- cherry-pick / revert
  console.log('== cherry-pick / revert');
  G('checkout -qb cp'); sh(`cd '${dir}' && echo pick > pick.txt`); G('add pick.txt'); G('commit -qm 要複製的'); const pickOid = G('rev-parse HEAD'); G('checkout -q main');
  r = await repo.cherryPick(pickOid);
  check('cherry-pick:複製成新 commit、保留作者', r.type === 'done' && G('log -1 --format=%s/%an') === '要複製的/T' && r.oid === G('rev-parse HEAD'));
  check('cherry-pick 已經有的變更:說明原因、不留下進行中狀態', await throws(() => repo.cherryPick(pickOid), /已經在目前分支裡/) && !(await repo.opState()) && eq(porcelain(), []));
  r = await repo.revert(G('rev-parse HEAD'));
  check('revert', r.type === 'done' && G('log -1 --format=%s') === 'Revert "要複製的"' && sh(`cd '${dir}' && test ! -e pick.txt && echo ok`) === 'ok');
  G('checkout -qb cp2 HEAD~3'); sh(`cd '${dir}' && printf 'x\\n' > rc.txt`); G('commit -qam 衝突的'); const cpc = G('rev-parse HEAD'); G('checkout -q main');
  r = await repo.cherryPick(cpc);
  op = await repo.opState();
  check('cherry-pick 衝突', r.type === 'conflict' && eq(r.paths, ['rc.txt']) && op?.kind === 'cherry-pick' && op.oid === cpc);
  await repo.abortOp();
  check('中止 cherry-pick', !(await repo.opState()) && eq(porcelain(), []));
  check('merge commit 不能 cherry-pick', await throws(() => repo.cherryPick(G('rev-parse HEAD~4')), /merge commit/) || await throws(() => repo.cherryPick(G("log --merges -1 --format=%H")), /merge commit/));

  // ---------------------------------------------------------------- rebase
  console.log('== rebase');
  dir = `${root}/r2`;
  sh(`mkdir -p '${dir}' && cd '${dir}' && git init -q -b main && printf 'base\\n' > f.txt && git add . && ${ENV} git commit -qm base`);
  G('checkout -qb topic'); sh(`cd '${dir}' && echo t1 > t1.txt`); G('add .'); G('commit -qm t1'); sh(`cd '${dir}' && printf 'topic\\n' > f.txt`); G('commit -qam t2'); sh(`cd '${dir}' && echo t3 > t3.txt`); G('add .'); G('commit -qm t3');
  G('checkout -q main'); sh(`cd '${dir}' && printf 'main\\n' > f.txt`); G('commit -qam m1'); G('checkout -q topic');
  repo = await open(dir);
  r = await repo.rebase('main');
  op = await repo.opState();
  check('rebase 衝突:停在第 2 個', r.type === 'conflict' && eq(r.paths, ['f.txt']) && r.step === 2 && r.total === 3 && r.commit === G('rev-parse ORIG_HEAD~1'), JSON.stringify(r));
  check('opState:rebase 進度與訊息', op?.kind === 'rebase' && op.headName === 'refs/heads/topic' && op.step === 2 && op.total === 3 && op.message === 't2');
  check('rebase 中不能直接 commit', await throws(() => repo.commit('x'), /rebase 進行中/));
  await repo.fs.write('f.txt', new TextEncoder().encode('main\ntopic\n'));
  check('沒暫存就繼續:說明原因', await throws(() => repo.rebaseContinue('t2'), /衝突沒解決/));
  await repo.stage(['f.txt']);
  r = await repo.rebaseContinue('t2(解完衝突)');
  check('繼續 rebase 完成', r.type === 'done' && r.count === 3 && !(await repo.opState()) && G('symbolic-ref --short HEAD') === 'topic');
  check('rebase 後的歷史:接在 main 後面、訊息改了、作者保留', G('log --format=%s main..topic').split('\n').join(',') === 't3,t2(解完衝突),t1' && G('merge-base main topic') === G('rev-parse main') && G('log -1 --format=%an topic~1') === 'T');
  G('reset -q --hard ORIG_HEAD');
  r = await repo.rebase('main');
  await repo.rebaseAbort();
  check('中止 rebase:回到原本', !(await repo.opState()) && G('rev-parse HEAD') === G('rev-parse ORIG_HEAD') && eq(porcelain(), []));
  r = await repo.rebase('main');
  r = await repo.rebaseSkip();
  check('略過衝突的 commit', r.type === 'done' && G('log --format=%s main..topic').split('\n').join(',') === 't3,t1');
  G('checkout -q main'); G('checkout -qb behind HEAD~1');
  check('rebase 快轉', (await repo.rebase('main')).type === 'ff' && G('rev-parse HEAD') === G('rev-parse main'));
  check('rebase:已經是最新', (await repo.rebase('main')).type === 'up-to-date');

  // ---------------------------------------------------------------- stash
  console.log('== stash');
  G('checkout -q main');
  sh(`cd '${dir}' && echo s >> f.txt && echo new > staged-new.txt && echo u > untracked.txt`);
  await repo.stage(['staged-new.txt']);
  const before = porcelain();
  check('只有未追蹤檔案時提醒勾選', (await repo.stashList()).length === 0);
  await repo.stashPush('我的 stash', { includeUntracked: true });
  check('stash push(含未追蹤)後乾淨', eq(porcelain(), []) && sh(`cd '${dir}' && test ! -e untracked.txt && echo ok`) === 'ok');
  let sl = await repo.stashList();
  check('stashList', sl.length === 1 && sl[0].message === 'On main: 我的 stash' && sl[0].oid === G('rev-parse refs/stash') && sl[0].name === 'stash@{0}');
  sh(`cd '${dir}' && echo s2 >> f.txt`); await repo.stashPush('');
  sl = await repo.stashList();
  check('第二個 stash 在最前面', sl.length === 2 && /^WIP on main/.test(sl[0].message));
  await repo.stashDrop(0);
  await repo.stashApply(0, { pop: true });
  check('stash pop:還原修改、新檔案、未追蹤檔案', eq(porcelain(), before) && (await repo.stashList()).length === 0, JSON.stringify(porcelain()));
  await repo.stashPush('conflict');
  sh(`cd '${dir}' && printf 'other\\n' > f.txt`); G('commit -qam other');
  r = await repo.stashApply(0, { pop: true });
  check('stash 套用衝突:回報衝突、stash 保留', eq(r.conflicts, ['f.txt']) && (await repo.stashList()).length === 1);
  G('reset -q --hard'); G('stash drop -q');

  // ---------------------------------------------------------------- 空 repo
  console.log('== 空的 repo');
  dir = `${root}/r3`;
  sh(`mkdir -p '${dir}' && cd '${dir}' && git init -q -b main && echo a > a.txt`);
  repo = await open(dir);
  head = await repo.head();
  check('還沒有 commit:head', head.branch === 'main' && head.oid === null);
  await compare(repo, '空 repo');
  await repo.stage(['a.txt']); await compare(repo, '空 repo 暫存');
  await repo.unstage(['a.txt']); await compare(repo, '空 repo 取消暫存');
  await repo.stage(['a.txt']);
  repo.author = { name: 'X', email: 'x@x' };
  await repo.commit('第一個');
  check('第一個 commit', G('log --format=%s') === '第一個' && eq(porcelain(), []));
  check('log 空起點', eq(await repo.log([], 10), []));
  check('fsck', (() => { try { G('fsck --strict'); return true; } catch { return false; } })());

  // ---------------------------------------------------------------- 只重算幾個檔案的 status
  console.log('== 暫存 / 取消暫存後只重算那幾個檔案');
  dir = `${root}/partial`;
  sh(`mkdir -p '${dir}' && cd '${dir}' && git init -q -b main && echo 1 > first.txt && git add . && ${ENV} git commit -qm first`);
  repo = await open(dir);
  const q = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
  await partialStatusCases(repo, {
    write: async (p, t) => sh(`cd '${dir}' && mkdir -p "$(dirname ${q(p)})" && printf %s ${q(Buffer.from(t).toString('base64'))} | base64 -d > ${q(p)}`),
    remove: async (p) => sh(`cd '${dir}' && rm -f ${q(p)}`),
    git: (args) => G(args.map(q).join(' ')),
  }, check, 'SSH 遠端');

  // ---------------------------------------------------------------- 搜尋整個歷史
  console.log('== 搜尋整個歷史(5,000 個 commit,遠端 git log 搜尋)');
  dir = `${root}/search`;
  sh(`git init -q -b main '${dir}'`);
  execFileSync(native ? 'sh' : 'wsl', native ? ['-c', `cd '${dir}' && git fast-import --quiet`] : ['-d', distro, '-e', 'sh', '-c', `cd '${dir}' && git fast-import --quiet`],
    { input: searchFixture(5000), env: { ...process.env, WSLENV: '' } });
  repo = await open(dir);
  head = await repo.head();
  const all = [head.oid, ...(await repo.listRefs()).map((x) => x.oid)];
  const total = +G('rev-list --count --all');
  const shq = (a) => `'${a.replace(/'/g, `'\\''`)}'`;
  const run = (args) => sh(`cd '${dir}' && git ${args.map(shq).join(' ')}`);
  let fixPages;
  for (const q of searchQueries(G('rev-list --all').split('\n'))) {
    const want = expectedSearch(run, q, ['--all']);
    const got = await searchAll(repo, all, q);
    if (q === 'fix') fixPages = got.pages;
    check(`遠端搜尋「${q}」:和 git 逐筆相同(${want.length} 筆)`, eq(got.oids, want),
      `\n    webgit ${got.oids.length} 筆,git ${want.length} 筆;第一個不同:${got.oids.findIndex((x, i) => x !== want[i])}`);
    check(`遠端搜尋「${q}」:回報 commit 總數 ${total}`, got.scanned === total, String(got.scanned));
  }
  check('遠端結果一次 400 筆,可以再載入', fixPages.length > 2 && fixPages.slice(0, -1).every((n) => n === 400), JSON.stringify(fixPages));
  const topic = G('rev-parse topic-4');
  check('遠端只搜選的分支:和 git log topic-4 相同', eq((await searchAll(repo, [topic], 'fix')).oids, expectedSearch(run, 'fix', ['topic-4'])));
  check('遠端:以 - 開頭的搜尋字串不會被當成選項', eq((await searchAll(repo, all, '--all')).oids, []));
  const ctrl = new AbortController();
  const p = repo.searchLog(all, 'fix', { signal: ctrl.signal });
  ctrl.abort();
  const ra = await p;
  check('遠端:按停止後回傳「已停止」', ra.aborted && !ra.done && ra.commits.length === 0, JSON.stringify({ aborted: ra.aborted, done: ra.done }));
} finally {
  serve.stop();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
