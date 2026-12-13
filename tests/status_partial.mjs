// 「只重算幾個檔案的 status」測試共用:run.mjs(WASM 引擎)和 remote_git.mjs(SSH 遠端)都用這份。
// 每一步做完暫存 / 取消暫存 / 捨棄等動作,用 statusPaths(這幾個檔案)併回上一份完整 status,
// 結果要和重新掃描整個工作目錄的 status() 完全一樣。
import { mergeStatus } from '../web/git.js';

const pick = (s) => JSON.stringify({ staged: s.staged, unstaged: s.unstaged, untracked: s.untracked, conflicts: s.conflicts });

/**
 * io = { write(path, text), remove(path), git(args[]) }:在 repo 裡寫檔、刪檔、執行 git(失敗時丟出錯誤)
 * repo 已開啟、已有一個 commit;check(name, cond, detail) 記錄結果
 */
export async function partialStatusCases(repo, io, check, label) {
  const { write, remove, git } = io;
  for (const [p, t] of [['a.txt', 'a\n'], ['b.txt', 'b\n'], ['d/c.txt', 'c\n'], ['d/e.txt', 'e\n'], ['k.txt', 'k\n'],
    ['.gitignore', '*.log\n!keep.log\nbuild/\n'], ['d/.gitignore', 'local.txt\n']]) await write(p, t);
  git(['add', '-A']); git(['commit', '-qm', 'base']);
  // 各種狀態:修改、新增、刪除、被忽略的檔案(根目錄規則、反向規則、被忽略的資料夾、子資料夾的 .gitignore)
  await write('a.txt', 'a2\n'); await write('n1.txt', 'n1\n'); await write('d/n2.txt', 'n2\n'); await remove('b.txt');
  for (const p of ['x.log', 'keep.log', 'build/o.txt', 'd/local.txt']) await write(p, `${p}\n`);
  let full = await repo.status();
  const step = async (name, paths, fn) => {
    await fn();
    const merged = mergeStatus(full, await repo.statusPaths(paths), paths);
    full = await repo.status();
    check(`${label}:${name}`, pick(merged) === pick(full), `\n    只重算: ${pick(merged)}\n    全部:   ${pick(full)}`);
  };
  await step('暫存一個修改', ['a.txt'], () => repo.stage(['a.txt']));
  await step('暫存新檔、子資料夾的新檔和刪除', ['n1.txt', 'd/n2.txt', 'b.txt'], () => repo.stage(['n1.txt', 'd/n2.txt', 'b.txt']));
  await step('取消暫存(新檔變回未追蹤)', ['a.txt', 'n1.txt'], () => repo.unstage(['a.txt', 'n1.txt']));
  await step('捨棄修改', ['a.txt'], () => repo.discard(['a.txt']));
  await step('暫存再改一次(同時已暫存和未暫存)', ['d/c.txt'], async () => { await write('d/c.txt', 'c2\n'); await repo.stage(['d/c.txt']); await write('d/c.txt', 'c3\n'); });
  await step('反向規則(!keep.log)的檔案暫存', ['keep.log'], () => repo.stage(['keep.log']));
  await step('反向規則的檔案取消暫存:回到未追蹤', ['keep.log'], () => repo.unstage(['keep.log']));
  git(['add', '-f', 'x.log', 'build/o.txt', 'd/local.txt']);
  full = await repo.status();
  await step('強制加入的被忽略檔取消暫存:不列為未追蹤', ['x.log', 'build/o.txt', 'd/local.txt'], () => repo.unstage(['x.log', 'build/o.txt', 'd/local.txt']));
  await step('不存在的檔案:沒有任何紀錄', ['nope/never.txt'], async () => {});
  // 合併衝突:解好後暫存
  git(['add', '-A']); git(['commit', '-qm', 'all']);
  git(['checkout', '-q', '-b', 'side']); await write('k.txt', 'side\n'); git(['commit', '-qam', 'side']);
  git(['checkout', '-q', 'main']); await write('k.txt', 'main\n'); git(['commit', '-qam', 'main']);
  try { git(['merge', '-q', 'side']); } catch { /* 預期會衝突 */ }
  full = await repo.status();
  check(`${label}:準備好衝突`, full.conflicts.includes('k.txt'), pick(full));
  await step('衝突檔解好後暫存', ['k.txt'], async () => { await write('k.txt', 'both\n'); await repo.stage(['k.txt']); });
}
