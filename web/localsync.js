// 本機資料夾模式的 Fetch / Pull / Push:瀏覽器碰不到 git 程式與認證,
// 所以請本機的 serve.py 在同一個資料夾執行 git(經 local: 目標),同步邏輯直接沿用 CliRepo。
// 平常讀寫仍由 WASM 引擎負責,同步完成後 app 重新讀取即可(狀態檔格式與 git 相同)。
import { openSsh } from './remotefs.js';
import { CliRepo } from './gitcli.js';
import { GitError } from './git.js';

/**
 * 在絕對路徑 path(例如 D:\webgit 或 /home/me/proj)開一個走 git 指令的 CliRepo。
 * head:瀏覽器正開著的那個 repo 的 head(取 oid / branch),用來確認使用者填的路徑真的是同一個專案。
 */
export async function openLocalSyncer(path, head) {
  path = path.trim();
  if (!path) throw new GitError('請填這個資料夾在電腦上的完整路徑,例如 D:\\webgit 或 /home/me/project');
  let r;
  try {
    r = await openSsh('local:' + path);
  } catch (e) {
    throw new GitError(e.message === 'Failed to fetch' ? '連不到本機的 serve.py,請用 python serve.py 開啟 WebGit。' : e.message);
  }
  const repo = await CliRepo.open(r.fs);
  const h = await repo.head();
  if (h.oid !== head.oid || h.branch !== head.branch) {
    throw new GitError(`這個路徑(${path})的 repo 和目前開啟的專案不是同一個:\n目前分支 ${h.branch || '(detached)'} @ ${(h.oid || '').slice(0, 7) || '無'},網頁開的是 ${head.branch || '(detached)'} @ ${(head.oid || '').slice(0, 7) || '無'}。請確認路徑。`);
  }
  return repo;
}
