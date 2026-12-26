// 有修改也能切分支:修改留在原本的分支上,切回來一模一樣地放回;「改成帶過去」;來回切換 10 次修改都不能丟。
// 用真正的 git CLI 讀出狀態比對。用法: node tests/switch_test.mjs
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { nodeFs } from './nodefs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: ENV }).replace(/\r?\n$/, '');
const put = (dir, p, s) => fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true }).then(() => fs.writeFile(path.join(dir, p), s));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-switch-'));

/** 工作區的樣子:暫存區、status、所有檔案內容(不含分支位置) */
async function work(dir) {
  const files = {};
  for (const p of git(dir, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean).sort()) {
    files[p] = await fs.readFile(path.join(dir, p), 'utf8').catch(() => '<missing>');
  }
  return { index: git(dir, 'ls-files', '-s'), status: git(dir, 'status', '--porcelain', '-uall'), files };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const diff = (a, b) => Object.keys(a).filter((k) => !same(a[k], b[k])).map((k) => `${k}: ${JSON.stringify(a[k])} → ${JSON.stringify(b[k])}`).join('\n    ');
const fsckOk = (dir) => { try { git(dir, 'fsck', '--no-progress'); return true; } catch { return false; } };

let n = 0;
async function fresh() {
  const dir = path.join(root, `r${n++}`);
  await fs.mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  await put(dir, 'a.txt', 'a\n'); await put(dir, 'b.txt', 'b\n'); await put(dir, 'gone.txt', 'g\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'c1');
  git(dir, 'checkout', '-qb', 'feature'); await put(dir, 'f.txt', 'feature\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  git(dir, 'checkout', '-q', 'main');
  const repo = await Repo.open(nodeFs(dir), core, { autocrlf: 'false' });
  repo.author = { name: 'T', email: 't@x' };
  return { dir, repo };
}
/** 各種修改:已暫存、暫存後又改、未暫存、刪除、新檔案 */
async function mess(dir, tag) {
  await put(dir, 'a.txt', `a staged ${tag}\n`); git(dir, 'add', 'a.txt');
  await put(dir, 'a.txt', `a staged ${tag}\nthen edited\n`);
  await put(dir, 'b.txt', `b unstaged ${tag}\n`);
  await fs.rm(path.join(dir, 'gone.txt'));
  await put(dir, `new-${tag}.txt`, `new ${tag}\n`);
  await put(dir, `added-${tag}.txt`, `added ${tag}\n`); git(dir, 'add', `added-${tag}.txt`);
}

console.log('有修改時切換分支,切回來一模一樣');
{
  const { dir, repo } = await fresh();
  await mess(dir, 'main');
  const before = await work(dir);
  const r = await repo.switchBranch('feature');
  check('切換成功:到了 feature', git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature');
  check('feature 上是乾淨的(main 的修改沒有跟過來)', git(dir, 'status', '--porcelain', '-uall') === '' && existsSync(path.join(dir, 'f.txt')), git(dir, 'status', '--porcelain', '-uall'));
  check('回報 main 留下 5 個修改', r.parked?.branch === 'main' && r.parked.count === 5, JSON.stringify(r));
  check('不會出現在 stash 清單', git(dir, 'stash', 'list') === '');
  const list = await repo.parkedList();
  check('分支清單看得到「main:5 個修改」', list.get('main')?.count === 5, JSON.stringify([...list]));
  const back = await repo.switchBranch('main');
  check('切回 main:自動放回,回報 5 個', back.restored?.count === 5 && !back.parked, JSON.stringify(back));
  const after = await work(dir);
  check('切回 main:暫存區、status、檔案和切走前一模一樣', same(before, after), '\n    ' + diff(before, after));
  check('放回後不留東西', git(dir, 'for-each-ref', 'refs/webgit') === '' && fsckOk(dir));
}

console.log('來回切換 10 次,兩個分支各自的修改都不能丟');
{
  const { dir, repo } = await fresh();
  await mess(dir, 'main');
  const mainWork = await work(dir);
  await repo.switchBranch('feature');
  await put(dir, 'f.txt', 'feature edited\n'); await put(dir, 'only-feature.txt', 'x\n'); git(dir, 'add', 'only-feature.txt');
  const featWork = await work(dir);
  let ok = true, why = '';
  for (let i = 0; i < 10; i++) {
    await repo.switchBranch('main');
    const m = await work(dir);
    if (!same(m, mainWork)) { ok = false; why = `第 ${i + 1} 次回到 main:\n    ${diff(mainWork, m)}`; break; }
    await repo.switchBranch('feature');
    const f = await work(dir);
    if (!same(f, featWork)) { ok = false; why = `第 ${i + 1} 次回到 feature:\n    ${diff(featWork, f)}`; break; }
  }
  check('10 次來回:每次回到 main、feature 都和離開時一模一樣', ok, why);
  check('10 次來回後 git fsck 沒問題', fsckOk(dir));
}

console.log('改成帶過去');
{
  const { dir, repo } = await fresh();
  git(dir, 'branch', 'fix'); // 和 main 在同一個 commit
  await mess(dir, 'main');
  const before = await work(dir);
  const r = await repo.switchBranch('fix');
  check('切到 fix:main 的修改先留在 main', r.parked?.count === 5 && git(dir, 'status', '--porcelain') === '');
  const b = await repo.unpark('main');
  const after = await work(dir);
  check('改成帶過去:fix 上的暫存區和檔案和剛才在 main 上一模一樣', b?.count === 5 && same(before, after), '\n    ' + diff(before, after));
  check('改成帶過去:main 上不再留著', !(await repo.parkedList()).has('main') && git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'fix');
}
{
  const { dir, repo } = await fresh();
  await put(dir, 'a.txt', 'carry me\n');
  await repo.switchBranch('feature');
  const b = await repo.unpark('main');
  check('分支不在同一個 commit 也能帶過去(像套用 stash,修改放在「變更」區)', b?.count === 1 && (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === 'carry me\n' && existsSync(path.join(dir, 'f.txt')) && git(dir, 'status', '--porcelain') === ' M a.txt', git(dir, 'status', '--porcelain'));
}

console.log('其他情況');
{
  const { dir, repo } = await fresh();
  await put(dir, 'b.txt', 'mine\n');
  await repo.switchBranch('feature');
  // 留在 main 的期間,main 被別人往前推了(例如 pull):切回來時合併進來
  git(dir, 'checkout', '-q', '--detach', 'main'); await put(dir, 'a.txt', 'a moved\n'); git(dir, 'commit', '-qam', 'moved'); const moved = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'feature'); git(dir, 'update-ref', 'refs/heads/main', moved);
  const back = await repo.switchBranch('main');
  check('分支動過了:修改照樣放回(合併進新的 commit)', back.restored?.count === 1 && (await fs.readFile(path.join(dir, 'b.txt'), 'utf8')) === 'mine\n' && (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === 'a moved\n', JSON.stringify(back));
}
{
  const { dir, repo } = await fresh();
  await put(dir, 'a.txt', 'keep\n');
  let err = '';
  try { await repo.switchBranch('no-such-branch'); } catch (e) { err = e.message; }
  check('切不過去(分支不存在):修改放回原處', /找不到/.test(err) && (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === 'keep\n' && git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'main' && git(dir, 'for-each-ref', 'refs/webgit') === '', err);
}
{
  const { dir, repo } = await fresh();
  const r = await repo.switchBranch('feature');
  check('沒有修改:一般的切換,不留東西', !r.parked && !r.restored && git(dir, 'for-each-ref', 'refs/webgit') === '');
}

await fs.rm(root, { recursive: true, force: true });
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
