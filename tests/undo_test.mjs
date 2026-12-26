// 復原測試:每種能復原的動作「做完再復原」,分支、暫存區、stash、工作目錄的檔案都要和做之前一模一樣
// (用真正的 git CLI 讀出狀態比對)。另外測:已推送的 commit 改成新增抵銷的 commit、重新整理後紀錄還在、
// 別的程式改過時不復原。用法: node tests/undo_test.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { UndoLog } from '../web/undo.js';
import { nodeFs } from './nodefs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: ENV }).replace(/\r?\n$/, '');
const put = (dir, p, s) => fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true }).then(() => fs.writeFile(path.join(dir, p), s));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-undo-'));

/** 用 git CLI 讀出整個狀態 */
async function snap(dir) {
  const files = {};
  for (const p of git(dir, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean).sort()) {
    files[p] = await fs.readFile(path.join(dir, p), 'utf8').catch(() => '<missing>');
  }
  return {
    head: (await fs.readFile(path.join(dir, '.git/HEAD'), 'utf8')).trim(),
    refs: git(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/stash'),
    stash: git(dir, 'stash', 'list', '--format=%H %gs'),
    index: git(dir, 'ls-files', '-s'),
    status: git(dir, 'status', '--porcelain', '-uall'),
    op: ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge'].filter((f) => require_exists(path.join(dir, '.git', f))).join(','),
    files,
  };
}
import { existsSync as require_exists } from 'node:fs';
const diffSnap = (a, b) => Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => `${k}:\n      前 ${JSON.stringify(a[k])}\n      後 ${JSON.stringify(b[k])}`).join('\n    ');

let n = 0;
/** 一個新專案:main 有兩個 commit,feature 分出去一個 commit,another 和 main 改同一行(會衝突) */
async function fresh() {
  const dir = path.join(root, `r${n++}`);
  await fs.mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  await put(dir, 'a.txt', 'one\ntwo\n'); await put(dir, 'b.txt', 'bee\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'c1');
  git(dir, 'checkout', '-qb', 'feature'); await put(dir, 'f.txt', 'feat\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  git(dir, 'checkout', '-qb', 'clash', 'main'); await put(dir, 'a.txt', 'one\nCLASH\n'); git(dir, 'commit', '-qam', 'clash');
  git(dir, 'checkout', '-q', 'main'); await put(dir, 'a.txt', 'one\nTWO\n'); git(dir, 'commit', '-qam', 'c2');
  const repo = await Repo.open(nodeFs(dir), core, { autocrlf: 'false' });
  repo.author = { name: 'T', email: 't@x' };
  return { dir, repo, log: new UndoLog(repo) };
}

/** 準備 → 記下狀態 → 做動作(經過 UndoLog)→ 確認真的變了 → 復原 → 和做之前比 */
async function roundTrip(name, prep, act, opts = {}) {
  const { dir, repo, log } = await fresh();
  try {
    await prep?.(dir, repo);
    const before = await snap(dir);
    await log.record(name, opts.scope?.(dir) || {}, () => act(repo, dir));
    const mid = await snap(dir);
    check(`${name}:動作有改變狀態`, JSON.stringify(before) !== JSON.stringify(mid));
    const reopened = new UndoLog(await Repo.open(nodeFs(dir), core, { autocrlf: 'false' })); // 重新整理頁面後
    await reopened.undo();
    const after = await snap(dir);
    check(`${name}:復原後和做之前一模一樣`, JSON.stringify(before) === JSON.stringify(after), '\n    ' + diffSnap(before, after));
    check(`${name}:git fsck 沒有問題`, (() => { try { git(dir, 'fsck', '--no-progress'); return true; } catch { return false; } })());
  } catch (e) { check(`${name}:沒有錯誤`, false, e.stack); }
}

const dirty = async (dir) => { await put(dir, 'a.txt', 'one\nTWO\nlocal edit\n'); await put(dir, 'new.txt', 'brand new\n'); };

console.log('每種動作做完再復原');
await roundTrip('commit', async (dir) => { await put(dir, 'b.txt', 'bee2\n'); git(dir, 'add', 'b.txt'); await dirty(dir); },
  (r) => r.commit('改 b'));
await roundTrip('commit(全部暫存再 commit)', dirty, async (r) => { await r.stage(['a.txt', 'new.txt']); await r.commit('全部'); });
await roundTrip('捨棄修改', dirty, (r) => r.discard(['a.txt']), { scope: () => ({ paths: ['a.txt'] }) });
await roundTrip('捨棄已暫存的修改', async (dir) => { await put(dir, 'a.txt', 'staged\n'); git(dir, 'add', 'a.txt'); await put(dir, 'a.txt', 'staged\nand more\n'); },
  async (r) => { await r.unstage(['a.txt']); await r.discard(['a.txt']); }, { scope: () => ({ paths: ['a.txt'] }) });
await roundTrip('刪除新檔案', dirty, (r) => r.fs.remove('new.txt'), { scope: () => ({ paths: ['new.txt'], extra: ['new.txt'] }) });
await roundTrip('刪除分支', null, (r) => r.deleteBranch('feature'));
await roundTrip('刪除 stash', async (dir) => { await put(dir, 'a.txt', 's1\n'); git(dir, 'stash', '-q'); await put(dir, 'b.txt', 's2\n'); git(dir, 'stash', '-q'); },
  (r) => r.stashDrop(1));
await roundTrip('刪除最後一個 stash', async (dir) => { await put(dir, 'a.txt', 's1\n'); git(dir, 'stash', '-q'); }, (r) => r.stashDrop(0));
await roundTrip('合併(快轉)', (dir) => git(dir, 'reset', '-q', '--hard', 'HEAD~1'), (r) => r.merge('feature'));
await roundTrip('合併(merge commit)', null, (r) => r.merge('feature'));
await roundTrip('合併(有衝突停下來)', null, async (r) => { const x = await r.merge('clash'); if (x.type !== 'conflict') throw new Error('應該衝突'); });
await roundTrip('rebase', (dir) => git(dir, 'checkout', '-q', 'feature'), (r) => r.rebase('main'));
await roundTrip('rebase(有衝突停下來)', (dir) => git(dir, 'checkout', '-q', 'clash'), async (r) => { const x = await r.rebase('main'); if (x.type !== 'conflict') throw new Error('應該衝突 ' + JSON.stringify(x)); });
await roundTrip('cherry-pick', (dir) => git(dir, 'rev-parse', 'feature'), async (r, dir) => r.cherryPick(git(dir, 'rev-parse', 'feature')));
await roundTrip('revert', null, async (r, dir) => r.revert(git(dir, 'rev-parse', 'HEAD')));

console.log('連續復原');
{
  const { dir, repo, log } = await fresh();
  await put(dir, 'x.txt', '1\n');
  const s0 = await snap(dir);
  await log.record('c-x', {}, async () => { await repo.stage(['x.txt']); await repo.commit('x'); });
  const s1 = await snap(dir);
  await log.record('刪 feature', {}, () => repo.deleteBranch('feature'));
  await log.undo();
  check('復原一次:回到第二個動作之前', JSON.stringify(await snap(dir)) === JSON.stringify(s1), diffSnap(s1, await snap(dir)));
  await log.undo();
  check('再復原一次:回到最一開始', JSON.stringify(await snap(dir)) === JSON.stringify(s0), diffSnap(s0, await snap(dir)));
  let err = '';
  try { await log.undo(); } catch (e) { err = e.message; }
  check('沒有紀錄時不能復原', /沒有可以復原/.test(err), err);
}

console.log('安全');
{
  const { dir, repo, log } = await fresh();
  await put(dir, 'x.txt', '1\n'); await log.record('c-x', {}, async () => { await repo.stage(['x.txt']); await repo.commit('x'); });
  await put(dir, 'y.txt', '1\n'); git(dir, 'add', 'y.txt'); git(dir, 'commit', '-qm', '命令列的 commit');
  const s = await snap(dir);
  let err = '';
  try { await log.undo(); } catch (e) { err = e.message; }
  check('命令列在之後 commit 過:不復原', /被改過/.test(err), err);
  check('命令列在之後 commit 過:什麼都沒動', JSON.stringify(await snap(dir)) === JSON.stringify(s));
}
{
  const { dir, repo, log } = await fresh();
  await put(dir, 'a.txt', 'edited\n');
  await log.record('捨棄', { paths: ['a.txt'] }, () => repo.discard(['a.txt']));
  await put(dir, 'a.txt', 'edited again later\n');
  let err = '';
  try { await log.undo(); } catch (e) { err = e.message; }
  check('檔案之後又改過:不覆蓋', /又改過/.test(err) && (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === 'edited again later\n', err);
}
{
  const { dir, repo, log } = await fresh();
  await put(dir, 'a.txt', 'edited\n');
  await log.record('捨棄 a', { paths: ['a.txt'] }, () => repo.discard(['a.txt']));
  await put(dir, 'b.txt', 'bee staged later\n'); git(dir, 'add', 'b.txt'); git(dir, 'branch', 'side');
  await log.undo();
  check('中間做過不相干的事(暫存別的檔案、建分支):照樣復原,不相干的不受影響',
    (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === 'edited\n' && git(dir, 'diff', '--cached', '--name-only') === 'b.txt' && git(dir, 'rev-parse', '--verify', '-q', 'side') !== '',
    git(dir, 'status', '--porcelain'));
}
{
  const { dir, repo, log } = await fresh();
  await put(dir, 'x.txt', '1\n');
  await log.record('c-x', {}, async () => { await repo.stage(['x.txt']); await repo.commit('x'); });
  git(dir, 'branch', 'side');
  await log.undo();
  check('commit 之後建了別的分支:照樣復原 commit,新分支還在', git(dir, 'log', '-1', '--format=%s') === 'c2' && git(dir, 'rev-parse', '--verify', '-q', 'side') !== '');
}
{
  const { repo, log } = await fresh();
  await log.record('沒有變化', {}, async () => {});
  check('沒有改變任何東西的動作不記', !(await log.load()).length);
}
{
  const { dir, repo, log } = await fresh();
  for (let i = 0; i < 35; i++) { await put(dir, 'n.txt', `${i}\n`); await log.record(`c${i}`, {}, async () => { await repo.stage(['n.txt']); await repo.commit(`n${i}`); }); }
  const list = await log.load();
  const idx = (await fs.readdir(path.join(dir, '.git/webgit'))).filter((f) => f.endsWith('.index'));
  check('最多保留 30 筆,舊的備份檔一起刪', list.length === 30 && idx.length === 30, `${list.length} ${idx.length}`);
}

console.log('已推送的 commit');
{
  const { dir, repo, log } = await fresh();
  const bare = path.join(root, `bare${n++}`);
  git(root, 'init', '-q', '--bare', bare);
  git(dir, 'remote', 'add', 'origin', bare);
  await put(dir, 'p.txt', 'pushed\n');
  await log.record('commit p', {}, async () => { await repo.stage(['p.txt']); await repo.commit('p'); });
  const pushedOid = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'push', '-q', 'origin', 'main');
  const r = await new UndoLog(await Repo.open(nodeFs(dir), core, { autocrlf: 'false' })).undo();
  check('已推送:改成新增抵銷的 commit', !!r.reverted && git(dir, 'rev-parse', 'HEAD~1') === pushedOid, JSON.stringify(r));
  check('已推送:p.txt 被抵銷掉', !require_exists(path.join(dir, 'p.txt')) && git(dir, 'status', '--porcelain') === '');
  check('已推送:原本的 commit 還在歷史裡', git(dir, 'log', '--format=%H').includes(pushedOid));
}
{
  const { dir, repo, log } = await fresh();
  const bare = path.join(root, `bare${n++}`);
  git(root, 'init', '-q', '--bare', bare);
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', 'origin', 'main');
  const s = await snap(dir);
  await put(dir, 'q.txt', 'local only\n');
  await log.record('commit q', {}, async () => { await repo.stage(['q.txt']); await repo.commit('q'); });
  await log.undo();
  check('有遠端但這個 commit 還沒推:直接拿掉', JSON.stringify(await snap(dir)) === JSON.stringify({ ...s, status: '?? q.txt', files: { ...s.files, 'q.txt': 'local only\n' } }), diffSnap(s, await snap(dir)));
}
{
  // 整個資料夾暫存(含新檔)→ 取消暫存 → 復原取消暫存:新檔記錄時「不在 git 裡」,檢查時不能當成又改過
  const { dir, repo, log } = await fresh();
  await dirty(dir);
  const paths = ['a.txt', 'new.txt'];
  await log.record('暫存資料夾', { paths }, () => repo.stage(paths));
  const staged = await snap(dir);
  await log.record('取消暫存資料夾', { paths }, () => repo.unstage(paths));
  const r = await log.undo();
  check('取消暫存含新檔的資料夾,可以復原', JSON.stringify(await snap(dir)) === JSON.stringify(staged), `${JSON.stringify(r)}\n    ${diffSnap(staged, await snap(dir))}`);
  await log.undo();
  check('再復原暫存:新檔回到未追蹤、內容不變', git(dir, 'status', '--porcelain').split('\n').sort().join(',') === ' M a.txt,?? new.txt' && (await fs.readFile(path.join(dir, 'new.txt'), 'utf8')) === 'brand new\n', git(dir, 'status', '--porcelain'));
}

await fs.rm(root, { recursive: true, force: true });
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
