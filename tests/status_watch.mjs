// 「重新整理時只重新檢查變動過的路徑」測試(WASM 引擎,Node)。
// 介面卡包一層會追蹤變動的 fs(模擬瀏覽器的 FileSystemObserver:外部改檔時由測試回報路徑,
// repo 自己寫檔時由介面卡記下);隨機做一連串改檔、建資料夾、刪資料夾、搬資料夾、暫存、命令列 commit…,
// 每一步都比對:只看變動的 status === 重新開一個 repo 整個掃描的 status,而且真的沒有整個重掃。
import fs from 'node:fs/promises';
import path from 'node:path';
import { Repo, stats } from '../web/git.js';
import { nodeFs } from './nodefs.mjs';

const pick = (s) => JSON.stringify({ staged: s.staged, unstaged: s.unstaged, untracked: s.untracked, conflicts: s.conflicts });

/** nodeFs + changes():report(paths) 模擬外部程式改檔的通知,all() 模擬「漏了通知」 */
export function watchedFs(dir) {
  const base = nodeFs(dir);
  let changed = { all: true, paths: new Set() };
  const mark = (p) => { if (!p.startsWith('.git/')) changed.paths.add(p); };
  return {
    ...base,
    async write(p, d) { mark(p); return base.write(p, d); },
    async remove(p) { mark(p); return base.remove(p); },
    changes() { const c = { all: changed.all, paths: [...changed.paths] }; changed = { all: false, paths: new Set() }; return c; },
    report(...ps) { for (const p of ps) mark(p); },
    all() { changed.all = true; },
  };
}

/** io = { write(p, text), remove(p), git(...args) }(remove 可刪資料夾);core:WASM 核心 */
export async function watchStatusCases(dir, core, io, check) {
  const { write, remove, git } = io;
  const wfs = watchedFs(dir);
  const repo = await Repo.open(wfs, core);
  for (const [p, t] of [['a.txt', 'a\n'], ['src/x.js', 'x\n'], ['src/deep/y.js', 'y\n'], ['docs/r.md', 'r\n'],
    ['.gitignore', '*.log\nbuild/\n!keep.log\n'], ['src/.gitignore', 'gen/\n'], ['vendor/lib.js', 'lib\n']]) await write(p, t);
  git('add', '-A'); git('commit', '-qm', 'base');
  await repo.status(); // 第一次:整個掃
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let n = 0, partials = 0;
  const compare = async (name, { expectFull = false } = {}) => {
    const f0 = stats.fullWalks, p0 = stats.partialWalks;
    const inc = await repo.status();
    const fresh = await Repo.open(nodeFs(dir), core);
    const full = await fresh.status();
    fresh.close();
    const partial = stats.partialWalks > p0 && stats.fullWalks === f0 + 1; // +1 是上面新開的 repo
    if (!name) { // 隨機的步驟:結果一定要一樣;改到 .gitignore 等情況會整個重掃,另外統計
      if (pick(inc) !== pick(full)) check(`第 ${n} 步:只看變動的結果和整個掃描相同`, false, `\n    只看變動: ${pick(inc)}\n    整個掃描: ${pick(full)}`);
      partials += partial;
      return pick(inc) === pick(full);
    }
    const ok = pick(inc) === pick(full) && (expectFull || partial);
    check(`${name || `第 ${n} 步`}:只看變動的結果和整個掃描相同${expectFull ? '' : '(沒有整個重掃)'}`, ok,
      `\n    只看變動: ${pick(inc)}\n    整個掃描: ${pick(full)}\n    partial=${partial}`);
    return ok;
  };
  // 外部程式改檔:寫完再回報(和真的通知一樣會晚一點到)
  const ext = async (p, t) => { await write(p, t); wfs.report(p); };
  const extRm = async (p) => { await remove(p); wfs.report(p); };

  await ext('a.txt', 'a changed\n'); await compare('改一個檔');
  await ext('src/new/deep/z.js', 'z\n'); wfs.report('src/new'); await compare('新資料夾裡的新檔(只回報資料夾)');
  await ext('x.log', 'log\n'); await ext('keep.log', 'keep\n'); await ext('build/out.o', 'o\n'); await compare('被忽略的檔案、反向規則、被忽略的資料夾');
  await ext('src/gen/a.js', 'g\n'); await compare('子資料夾 .gitignore 忽略的資料夾');
  await extRm('src/deep'); await compare('刪掉整個資料夾(只回報資料夾)');
  await fs.rename(path.join(dir, 'docs'), path.join(dir, 'manual')); wfs.report('docs', 'manual'); await compare('搬資料夾(回報新舊位置)');
  await repo.stage(['a.txt', 'src/new/deep/z.js']); await compare('暫存(新檔變成追蹤中)');
  await repo.unstage(['src/new/deep/z.js']); await compare('取消暫存');
  git('add', '-f', 'x.log'); await compare('命令列 git add -f 被忽略的檔案(只有 .git 變了)');
  git('rm', '-q', '--cached', 'vendor/lib.js'); await compare('命令列 git rm --cached');
  git('commit', '-qm', 'c2'); await compare('命令列 commit');
  await ext('nested/.git/HEAD', 'ref: refs/heads/main\n'); await ext('nested/f.txt', 'f\n'); wfs.report('nested'); await compare('巢狀 repo');
  // 資料夾裡的 .gitignore:整個資料夾刪掉再建回來,舊規則不能再算數
  await ext('lib2/.gitignore', 'secret.txt\n'); await ext('lib2/secret.txt', 's\n'); await ext('lib2/k.txt', 'k\n'); git('add', 'lib2'); git('commit', '-qm', 'lib2');
  await compare('');
  await extRm('lib2'); await compare('刪掉有 .gitignore 的資料夾', { expectFull: true });
  await ext('lib2/secret.txt', 's\n'); wfs.report('lib2'); await compare('再建回來:原本被它忽略的檔案要出現');
  // 上層資料夾重掃時,上層的規則不能重複加在子資料夾的規則後面(後面的優先,會蓋掉子資料夾的 !ok.tmp)
  await ext('p/.gitignore', '*.tmp\n'); await ext('p/q/.gitignore', '!ok.tmp\n'); await ext('p/q/ok.tmp', 'ok\n'); await ext('p/q/no.txt', 'n\n');
  git('add', 'p'); git('commit', '-qm', 'p'); repo.forgetWorktree(); await compare('', { expectFull: true });
  await ext('p/new.txt', 'n\n'); wfs.report('p'); await compare('上層資料夾重掃:子資料夾的 ! 規則仍然有效');
  await ext('.gitignore', '*.log\n'); await compare('改了 .gitignore:整個重掃', { expectFull: true });
  wfs.all(); await ext('a.txt', 'again\n'); await compare('漏了通知:整個重掃', { expectFull: true });
  repo.forgetWorktree(); await compare('按重新整理:整個重掃', { expectFull: true });

  // 隨機:每一步做一件事
  const dirs = ['', 'src', 'src/new', 'lib', 'lib/a/b', 'build', 'src/gen'];
  const files = () => git('ls-files').split('\n').filter((f) => f && !f.endsWith('.gitignore')); // 改 .gitignore 一定整個重掃,上面已經測過
  let bad = 0;
  for (n = 1; n <= 60 && bad < 3; n++) {
    const d = dirs[rnd(dirs.length)], pre = d ? d + '/' : '';
    const k = rnd(8);
    if (k === 0) { const fsx = files(); const f = fsx[rnd(fsx.length)]; if (f) await ext(f, `edit ${n}\n`); }
    else if (k === 1) await ext(`${pre}f${n}.${rnd(2) ? 'txt' : 'log'}`, `${n}\n`);
    else if (k === 2) { const fsx = files(); const f = fsx[rnd(fsx.length)]; if (f && f !== '.gitignore') await extRm(f).catch(() => {}); }
    else if (k === 3) { if (d) { await extRm(d).catch(() => {}); } }
    else if (k === 4) { await ext(`${pre}t${n}/u${n}/v.txt`, 'v\n'); wfs.report(`${pre}t${n}`); }
    else if (k === 5) { const st = await repo.status(); const ps = [...st.untracked, ...st.unstaged.map((x) => x.path)].filter((p) => !p.endsWith('/')).slice(0, 3); if (ps.length) await repo.stage(ps); }
    else if (k === 6) { try { git('commit', '-qm', `r${n}`); } catch { /* 沒有暫存的變更 */ } }
    else { const st = await repo.status(); const ps = st.staged.map((x) => x.path).slice(0, 2); if (ps.length) await repo.unstage(ps); }
    if (!(await compare(''))) bad++;
  }
  check('隨機 60 步:每一步只看變動的結果都和整個掃描相同', bad === 0);
  check(`隨機 60 步:大部分沒有整個重掃(${partials} 步只看變動)`, partials >= 40);
  repo.close();
}
