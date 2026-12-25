// 整合測試:用真正的 git CLI 建立儲存庫,比對 WebGit(WASM 核心 + git.js)的結果。
// 用法: node tests/run.mjs [額外唯讀檢查的既有 repo 路徑...]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { nodeFs } from './nodefs.mjs';
import { parseConflicts, applyChoices, conflictCount, hasMarkers } from '../web/conflict.js';
import { searchFixture, searchQueries, expectedSearch, searchAll } from './search_fixture.mjs';
import { partialStatusCases } from './status_partial.mjs';
import { watchStatusCases } from './status_watch.mjs';
import { parseAttributes, attrsFor } from '../web/attributes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, detail); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' },
  }).replace(/\r?\n$/, '');
}
const write = (dir, p, s) => fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true }).then(() => fs.writeFile(path.join(dir, p), s));

/** 比對 webgit status 與 git status --porcelain */
async function compareStatus(dir, repo, label) {
  const st = await repo.status();
  const mine = [];
  const keys = new Map();
  for (const s of st.staged) keys.set(s.path, [s.status, ' ']);
  for (const s of st.unstaged) { const k = keys.get(s.path) || [' ', ' ']; k[1] = s.status; keys.set(s.path, k); }
  for (const [p, k] of keys) mine.push(k.join('') + ' ' + p);
  for (const p of st.untracked) mine.push('?? ' + p);
  mine.sort();
  const real = git(dir, '-c', 'core.quotepath=false', 'status', '--porcelain', '-uall').split('\n').filter(Boolean).sort();
  check(`${label}: status 與 git 一致`, eq(mine, real), `\n    webgit: ${JSON.stringify(mine)}\n    git:    ${JSON.stringify(real)}`);
}

async function globalOpts(dir) {
  // 模擬使用者在 UI 貼上的全域設定
  let autocrlf; try { autocrlf = git(dir, 'config', 'core.autocrlf'); } catch { /* 未設定 */ }
  let file; try { file = git(dir, 'config', '--path', 'core.excludesFile'); } catch { file = path.join(os.homedir(), '.config/git/ignore'); }
  const extraIgnore = await fs.readFile(file, 'utf8').catch(() => '');
  return { autocrlf, extraIgnore };
}

async function readOnlyChecks(dir, label, { full = true } = {}) {
  const repo = await Repo.open(nodeFs(dir), core, await globalOpts(dir));
  const head = await repo.head();
  const realBranch = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  check(`${label}: 目前分支`, (head.detached ? 'HEAD' : head.branch) === realBranch, `${head.branch} vs ${realBranch}`);
  check(`${label}: HEAD oid`, head.oid === git(dir, 'rev-parse', 'HEAD'));

  const refs = await repo.listRefs();
  const realRefs = git(dir, 'for-each-ref', '--format=%(refname) %(objectname) %(*objectname)').split('\n').filter(Boolean)
    .map((l) => { const [n, o, peeled] = l.split(' '); return [n, peeled || o]; })
    .filter(([n]) => !n.endsWith('/HEAD') && /^refs\/(heads|remotes|tags)\//.test(n)).sort();
  const myRefs = refs.map((r) => [r.name, r.oid]).sort();
  check(`${label}: refs 與 for-each-ref 一致 (${myRefs.length})`, eq(myRefs, realRefs), `\n    ${JSON.stringify(myRefs).slice(0, 400)}\n    ${JSON.stringify(realRefs).slice(0, 400)}`);

  const N = 300;
  const log = await repo.log(refs.filter((r) => r.type === 'branch').map((r) => r.oid).concat(head.oid), N);
  const real = git(dir, 'rev-list', '--date-order', `--max-count=${N}`, '--branches', 'HEAD').split('\n');
  // 同一秒的 commit 排序可能不同,比對集合
  check(`${label}: log 前 ${log.length} 筆與 rev-list 集合一致`, eq(log.map((c) => c.oid).sort(), real.sort()));

  // 每個 commit 的變更檔案
  let ok = 0, bad = [];
  for (const c of log.slice(0, full ? 60 : 25)) {
    if (c.parents.length > 1) continue;
    const mine = (await repo.commitChanges(c.oid)).map((x) => `${x.status}\t${x.path}`).sort();
    const realCh = git(dir, '-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--no-renames', '-r', '--name-status', '--root', c.oid).split('\n').filter(Boolean)
      .map((l) => l.replace(/^T\t/, 'M\t')).sort();
    if (eq(mine, realCh)) ok++; else bad.push(c.oid.slice(0, 7));
  }
  check(`${label}: commit 變更清單與 diff-tree 一致 (${ok} 筆)`, bad.length === 0, bad.join(','));

  await compareStatus(dir, repo, label);
  repo.close();
}

async function scenario(autocrlf) {
  const label = `合成 repo (autocrlf=${autocrlf})`;
  console.log(`\n== ${label}`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', String(autocrlf));
  const nl = autocrlf ? '\r\n' : '\n';
  await write(dir, 'README.md', `# hello${nl}line2${nl}`);
  await write(dir, 'src/a.js', `console.log(1)${nl}`);
  await write(dir, 'src/deep/b.txt', `b${nl}`);
  await write(dir, '.gitignore', `node_modules/${nl}*.log${nl}!keep.log${nl}/build${nl}`);
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'init');
  for (let i = 0; i < 15; i++) {
    await write(dir, 'src/a.js', `console.log(${i})${nl}`.repeat(50 + i));
    git(dir, 'commit', '-qam', `edit ${i}`);
  }
  git(dir, 'tag', '-a', 'v1', '-m', 'v1'); git(dir, 'tag', 'light');
  git(dir, 'checkout', '-qb', 'feature');
  await write(dir, 'feature.txt', `f${nl}`); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feature');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'gc', '-q'); // 打包成 pack(含 delta)+ packed-refs
  await write(dir, 'src/a.js', `after gc${nl}`); git(dir, 'commit', '-qam', 'loose commit');
  git(dir, 'branch', 'old-packed', 'v1');
  git(dir, 'pack-refs', '--all');

  // 工作區變化:已暫存修改、未暫存修改、刪除、未追蹤、忽略
  await write(dir, 'README.md', `# changed${nl}`); git(dir, 'add', 'README.md');
  await write(dir, 'src/deep/b.txt', `B!${nl}`);
  await fs.rm(path.join(dir, '.gitignore')); git(dir, 'rm', '-q', '--cached', '.gitignore');
  await write(dir, '.gitignore', `node_modules/${nl}*.log${nl}!keep.log${nl}/build${nl}`);
  await write(dir, 'new.txt', 'n');
  await write(dir, 'x.log', 'ignored'); await write(dir, 'keep.log', 'kept');
  await write(dir, 'node_modules/p/index.js', 'x'); await write(dir, 'build/out', 'x'); await write(dir, 'src/build/ok', 'not ignored');
  await write(dir, 'src/a.js', `after gc${nl}`); // 內容相同但 mtime 變了 -> 需要雜湊判斷

  await readOnlyChecks(dir, label);

  // ---------- 寫入操作,寫完交給真正的 git 驗證
  const repo = await Repo.open(nodeFs(dir), core);
  repo.author = { name: 'Web', email: 'web@git' };
  await repo.stage(['src/deep/b.txt', 'new.txt', '.gitignore']);
  check('stage 後 git ls-files -s 讀得懂且相符', git(dir, 'ls-files', '-s', 'new.txt').includes(core.hashObject('blob', new TextEncoder().encode('n'))));
  await repo.unstage(['README.md']);
  check('unstage 後 README 回到未暫存', git(dir, 'status', '--porcelain', 'README.md') === ' M README.md', git(dir, 'status', '--porcelain', 'README.md'));
  await compareStatus(dir, repo, 'stage/unstage 後');
  await repo.stage(['README.md']);
  const oid = await repo.commit('從 WebGit 提交\n\n內文', undefined);
  check('commit 成為 HEAD', git(dir, 'rev-parse', 'HEAD') === oid);
  check('commit 訊息', git(dir, 'log', '-1', '--format=%s|%an') === '從 WebGit 提交|Web');
  check('git fsck --strict 通過', (() => { try { git(dir, 'fsck', '--strict', '--no-progress'); return true; } catch (e) { console.log(e.stdout, e.stderr); return false; } })());
  check('reflog 有記錄', git(dir, 'reflog', '-1', '--format=%gs').startsWith('commit: 從 WebGit'));
  await compareStatus(dir, repo, 'commit 後');

  // 分支
  await repo.createBranch('web-branch');
  check('建立分支', git(dir, 'rev-parse', 'web-branch') === oid);
  await fs.rm(path.join(dir, 'new.txt'));
  let threw = false;
  try { await repo.checkout('feature'); } catch { threw = true; }
  check('有未提交變更時拒絕切換', threw);
  git(dir, 'checkout', '-q', '--', 'new.txt');
  await fs.rm(path.join(dir, 'keep.log')); // 避免未追蹤檔干擾
  await repo.checkout('feature');
  check('切換到 feature', git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature');
  check('切換後工作區乾淨(只剩未追蹤)', git(dir, 'status', '--porcelain', '-uno') === '', git(dir, 'status', '--porcelain', '-uno'));
  check('feature.txt 存在', !!(await nodeFs(dir).stat('feature.txt')));
  await compareStatus(dir, repo, 'checkout 後');
  await repo.checkout('main');
  check('切回 main 後 feature.txt 消失', !(await nodeFs(dir).stat('feature.txt')));
  check('切回 main 工作區乾淨', git(dir, 'status', '--porcelain', '-uno') === '');
  if (autocrlf) {
    const raw = await fs.readFile(path.join(dir, 'src/a.js'), 'utf8');
    check('autocrlf: checkout 寫出 CRLF', raw.includes('\r\n'));
  }
  await repo.deleteBranch('old-packed');
  check('刪除 packed 分支', !git(dir, 'branch', '--list', 'old-packed'));
  await repo.deleteBranch('web-branch');
  check('刪除 loose 分支', !git(dir, 'branch', '--list', 'web-branch'));
  check('最終 fsck 通過', (() => { try { git(dir, 'fsck', '--strict', '--no-progress'); return true; } catch { return false; } })());

  // diff
  const d = core.diff(new TextEncoder().encode('a\nb\nc\n'), new TextEncoder().encode('a\nx\nc\n'));
  check('WASM diff', d.added === 1 && d.removed === 1);
  repo.close();
  await fs.rm(dir, { recursive: true, force: true });
}

const tryRun = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const fsckOk = (dir) => { try { git(dir, 'fsck', '--strict', '--no-progress'); return true; } catch (e) { console.log(e.stdout, e.stderr); return false; } };

/** .gitattributes 的換行屬性(text / text=auto / eol / binary / 巢狀 / info/attributes):和 git 存入、取出的結果逐 byte 比對 */
async function attributesCases() {
  console.log('\n== .gitattributes 換行屬性');
  const files = {
    'a.txt': 'a\r\nb\r\n', 'run.bat': 'echo\r\nx\r\n', 'x.sh': 'echo\r\ny\r\n', 'img.bin': 'P\0\r\nQ\r\n',
    'docs/n.md': 'm\r\nn\r\n', 'docs/sub/o.txt': 'o\r\np\r\n', 'keep.txt': 'k\r\nk\r\n', 'lf.txt': 'l\nl\n',
    'lonecr.txt': 'a\r\r\nb\r\n', // 有單獨的 CR:text=auto 視為二進位,不轉
    'old.txt': 'o\r\nx\r\ny\r\n', // index 裡的舊版本就有 CRLF:text=auto 不轉
  };
  const attrs = {
    '.gitattributes': '* text=auto\n*.bat text eol=crlf\n*.sh text eol=lf\n*.bin binary\n',
    'docs/.gitattributes': '*.md -text\nsub/*.txt eol=crlf\n',
  };
  const make = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-attr-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');
    await write(dir, 'old.txt', 'o\r\nx\r\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'before attrs');
    for (const [p, t] of Object.entries(attrs)) await write(dir, p, t);
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'attrs');
    await write(dir, '.git/info/attributes', 'keep.txt -text\n');
    for (const [p, t] of Object.entries(files)) await write(dir, p, t);
    return dir;
  };
  const dir = await make(), twin = await make();
  const repo = await Repo.open(nodeFs(dir), core);
  await repo.stage(Object.keys(files));
  git(twin, 'add', '.');
  const ls = (d) => git(d, 'ls-files', '-s');
  check('暫存:每個檔案存入的 blob 和 git add 一樣', ls(dir) === ls(twin), `\n${ls(dir)}\n--- git ---\n${ls(twin)}`);
  await compareStatus(dir, repo, '暫存後');

  git(dir, 'commit', '-qm', 'files'); git(twin, 'commit', '-qm', 'files');
  git(dir, 'checkout', '-qb', 'empty'); git(dir, 'rm', '-q', ...Object.keys(files), ...Object.keys(attrs)); git(dir, 'commit', '-qm', 'empty');
  await compareStatus(dir, repo, '切到沒有 .gitattributes 的分支');
  await repo.checkout('main'); // WebGit 把檔案寫回工作目錄
  for (const p of Object.keys(files)) await fs.rm(path.join(twin, p));
  git(twin, 'checkout', '-q', '--', '.');
  const diffs = [];
  for (const p of Object.keys(files)) {
    const [m, g] = await Promise.all([fs.readFile(path.join(dir, p)), fs.readFile(path.join(twin, p))]);
    if (!m.equals(g)) diffs.push(`${p}: ${JSON.stringify(m.toString('latin1'))} vs git ${JSON.stringify(g.toString('latin1'))}`);
  }
  check('取出:每個檔案寫出的換行和 git checkout 一樣', !diffs.length, diffs.join('\n    '));
  await compareStatus(dir, repo, '取出後');
  check('fsck', fsckOk(dir));
  repo.close();
  for (const d of [dir, twin]) await fs.rm(d, { recursive: true, force: true });

  // 資料夾名稱含正規表達式特殊字元時要原樣比對(c++ 以前會丟 Nothing to repeat)
  for (const base of ['c++', 'foo(1)', 'a.b']) {
    let a, err = '';
    try { a = attrsFor(parseAttributes('*.txt text', base), `${base}/x.txt`); } catch (e) { err = e.message; }
    check(`資料夾 ${base}/ 的 .gitattributes 套用到自己的檔案`, a?.text === true, err || JSON.stringify(a));
  }
  check('資料夾 a.b/ 的規則不會誤套到 aXb/', attrsFor(parseAttributes('*.txt text', 'a.b'), 'aXb/x.txt').text === undefined);
}

/** 驗收回報的三個寫入錯誤:取消暫存刪除、submodule gitlink、merge 中 commit */
async function edgeCases() {
  console.log('\n== 邊界案例:取消暫存刪除 / submodule / merge');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-edge-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, 'a.txt', 'a\n'); await write(dir, 'b.txt', 'b\n'); await write(dir, 'c.txt', 'c\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'init');

  // ① 已暫存的刪除 -> 取消暫存(單檔 + 全部)
  git(dir, 'rm', '-q', 'a.txt'); git(dir, 'rm', '-q', 'b.txt');
  await write(dir, 'c.txt', 'c2\n'); git(dir, 'add', 'c.txt');
  let repo = await Repo.open(nodeFs(dir), core);
  let err = await tryRun(() => repo.unstage(['a.txt']));
  check('① 取消暫存「已暫存的刪除」不丟錯', !err, err?.stack);
  check('① 取消暫存後 git 視為未暫存刪除', git(dir, 'status', '--porcelain', 'a.txt') === ' D a.txt', git(dir, 'status', '--porcelain'));
  const st0 = await repo.status();
  err = await tryRun(() => repo.unstage(st0.staged.map((x) => x.path))); // 「全部取消暫存」
  check('① 全部取消暫存(含刪除)不丟錯', !err, err?.stack);
  check('① 全部取消暫存後與 git 一致', git(dir, 'status', '--porcelain').split('\n').sort().join('|') === [' D a.txt', ' D b.txt', ' M c.txt'].join('|'), git(dir, 'status', '--porcelain'));
  await compareStatus(dir, repo, '① 取消暫存後');
  git(dir, 'checkout', '-q', '--', '.');

  // ② submodule(gitlink 160000)
  const subSrc = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-sub-'));
  git(subSrc, 'init', '-q', '-b', 'main'); await write(subSrc, 's.txt', 's\n'); git(subSrc, 'add', '.'); git(subSrc, 'commit', '-qm', 'sub');
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc.replace(/\\/g, '/'), 'libs/sub');
  git(dir, 'commit', '-qm', 'add submodule');
  const gitlinkBefore = git(dir, 'ls-files', '-s', 'libs/sub');
  repo = await Repo.open(nodeFs(dir), core);
  await compareStatus(dir, repo, '② 含 submodule 的乾淨 repo');
  const st1 = await repo.status();
  check('② submodule 不被誤報為變更', !st1.unstaged.some((x) => x.path.startsWith('libs/sub')) && !st1.untracked.some((x) => x.startsWith('libs/sub')), JSON.stringify(st1));
  await write(dir, 'b.txt', 'b2\n');
  const st2 = await repo.status();
  await repo.stage(st2.unstaged.map((x) => x.path)); // 「全部暫存」
  await repo.stage(['libs/sub']); // 就算直接指定 gitlink 也不能刪掉
  check('② 全部暫存後 gitlink 仍在 index', git(dir, 'ls-files', '-s', 'libs/sub') === gitlinkBefore, git(dir, 'ls-files', '-s'));
  await repo.unstage(['libs/sub']);
  check('② 取消暫存 gitlink 不破壞', git(dir, 'ls-files', '-s', 'libs/sub') === gitlinkBefore);
  await repo.commit('edit b with submodule present');
  check('② commit 後 tree 仍含 submodule', git(dir, 'ls-tree', 'HEAD', 'libs/sub').startsWith('160000 commit'), git(dir, 'ls-tree', 'HEAD'));
  const ch = (await repo.commitChanges(git(dir, 'rev-parse', 'HEAD~1'))).map((x) => `${x.status}\t${x.path}`).sort();
  const realCh = git(dir, 'diff-tree', '--no-commit-id', '-r', '--name-status', 'HEAD~1').split('\n').sort();
  check('② 加入 submodule 的 commit 變更與 diff-tree 一致', eq(ch, realCh), `${JSON.stringify(ch)} vs ${JSON.stringify(realCh)}`);
  await repo.createBranch('nosub', git(dir, 'rev-parse', 'HEAD~2'));
  await repo.checkout('nosub');
  await compareStatus(dir, repo, '② 切到無 submodule 的分支(巢狀 repo 視為單一未追蹤目錄)');
  await repo.checkout('main');
  check('② 切換分支來回後 gitlink 仍在', git(dir, 'ls-files', '-s', 'libs/sub') === gitlinkBefore);
  await compareStatus(dir, repo, '② 切換來回後');
  check('② fsck', fsckOk(dir));

  // ③ merge 進行中 commit(衝突解決後)
  git(dir, 'checkout', '-qb', 'other'); await write(dir, 'c.txt', 'other\n'); git(dir, 'commit', '-qam', 'other change');
  git(dir, 'checkout', '-q', 'main'); await write(dir, 'c.txt', 'main\n'); git(dir, 'commit', '-qam', 'main change');
  try { git(dir, 'merge', 'other'); } catch { /* 預期衝突 */ }
  check('③ 前置:git 進入 merge 狀態', !!(await nodeFs(dir).stat('.git/MERGE_HEAD')));
  repo = await Repo.open(nodeFs(dir), core);
  const cst = await repo.status();
  check('③ 衝突檔只出現在 conflicts,不會被誤報成「已暫存的刪除」', eq(cst.conflicts, ['c.txt']) && !cst.staged.some((x) => x.path === 'c.txt') && !cst.unstaged.some((x) => x.path === 'c.txt'), JSON.stringify({ staged: cst.staged, unstaged: cst.unstaged }));
  const ms = await repo.mergeState();
  check('③ 偵測到 merge 進行中並帶出預設訊息', ms && ms.heads.length === 1 && /Merge branch 'other'/.test(ms.message), JSON.stringify(ms));
  await write(dir, 'c.txt', 'resolved\n');
  await repo.stage(['c.txt']);
  const mOid = await repo.commit(ms.message);
  const parents = git(dir, 'log', '-1', '--format=%P').split(' ');
  check('③ 產生 merge commit(2 個 parent)', parents.length === 2 && parents[1] === git(dir, 'rev-parse', 'other'), parents.join(','));
  check('③ commit 後 MERGE_HEAD 已清除', !(await nodeFs(dir).stat('.git/MERGE_HEAD')) && !(await nodeFs(dir).stat('.git/MERGE_MSG')));
  check('③ git 不再認為在 merge 中', !/merging|MERGING|All conflicts fixed/.test(git(dir, 'status')), git(dir, 'status'));
  check('③ HEAD 為 merge commit', git(dir, 'rev-parse', 'HEAD') === mOid);
  // 無衝突、tree 與 HEAD 相同的 merge(--no-commit -s ours)也要能完成
  git(dir, 'checkout', '-qb', 'side', 'HEAD~1'); await write(dir, 'z.txt', 'z\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'side');
  git(dir, 'checkout', '-q', 'main'); git(dir, 'merge', '-q', '--no-commit', '-s', 'ours', 'side');
  repo = await Repo.open(nodeFs(dir), core);
  err = await tryRun(() => repo.commit('Merge side (ours)'));
  check('③ tree 未變的 merge 也能 commit', !err, err?.message);
  check('③ ours merge 有 2 個 parent', git(dir, 'log', '-1', '--format=%P').split(' ').length === 2);
  check('③ fsck', fsckOk(dir));
  repo.close();
  await fs.rm(dir, { recursive: true, force: true }); await fs.rm(subSrc, { recursive: true, force: true });
}

/** 解衝突:逐處選擇(含 diff3 標記與 CRLF)、整個檔案選一邊、修改/刪除衝突 */
async function conflictCases() {
  console.log('\n== 解衝突');
  const mk = async (style, crlf) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-cf-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');
    if (style) git(dir, 'config', 'merge.conflictStyle', style);
    const nl = crlf ? '\r\n' : '\n';
    const L = (arr) => arr.join(nl) + nl;
    await write(dir, 'conf.txt', L(['name = app', 'timeout = 10', 'a', 'b', 'c', 'd', 'e', 'retries = 1', 'end']));
    await write(dir, 'whole.txt', 'base\n');
    await write(dir, 'gone.txt', 'base\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'feature');
    await write(dir, 'conf.txt', L(['name = app', 'timeout = 60', 'a', 'b', 'c', 'd', 'e', 'retries = 5', 'end']));
    await write(dir, 'whole.txt', 'feature\n');
    await fs.rm(path.join(dir, 'gone.txt'));
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'feature');
    git(dir, 'checkout', '-q', 'main');
    await write(dir, 'conf.txt', L(['name = app', 'timeout = 30', 'a', 'b', 'c', 'd', 'e', 'retries = 3', 'end']));
    await write(dir, 'whole.txt', 'main\n');
    await write(dir, 'gone.txt', 'main changed\n');
    git(dir, 'commit', '-qam', 'main');
    try { git(dir, 'merge', 'feature'); } catch { /* 預期衝突 */ }
    return { dir, nl };
  };

  for (const [style, crlf] of [[null, false], ['diff3', false], [null, true]]) {
    const label = `${style || 'merge'} 標記${crlf ? ' + CRLF' : ''}`;
    const { dir, nl } = await mk(style, crlf);
    const repo = await Repo.open(nodeFs(dir), core);
    const st = await repo.status();
    check(`${label}: 三個檔案都在衝突中`, eq(st.conflicts, ['conf.txt', 'gone.txt', 'whole.txt']), JSON.stringify(st.conflicts));

    // 逐處選擇:第 1 處用傳入的、第 2 處用目前的
    const text = await fs.readFile(path.join(dir, 'conf.txt'), 'utf8');
    const segs = parseConflicts(text);
    check(`${label}: 解析出 2 處衝突`, conflictCount(segs) === 2, conflictCount(segs));
    const blocks = segs.filter((x) => x.type === 'conflict');
    check(`${label}: 標籤是 HEAD / feature`, blocks[0].oursLabel === 'HEAD' && blocks[0].theirsLabel === 'feature', `${blocks[0].oursLabel}/${blocks[0].theirsLabel}`);
    check(`${label}: 讀出兩邊內容`, blocks[0].ours.join('').trim() === 'timeout = 30' && blocks[0].theirs.join('').trim() === 'timeout = 60');
    if (style === 'diff3') check(`${label}: 讀出共同祖先`, blocks[0].base.join('').trim() === 'timeout = 10');
    check(`${label}: 還沒選時原樣保留(不會弄丟內容)`, applyChoices(segs, []) === text);
    const out = applyChoices(segs, ['theirs', 'ours']);
    const want = ['name = app', 'timeout = 60', 'a', 'b', 'c', 'd', 'e', 'retries = 3', 'end'].join(nl) + nl;
    check(`${label}: 逐處選擇的結果正確,換行字元保留`, out === want, JSON.stringify(out));
    check(`${label}: 兩個都要 / 手動編輯`, applyChoices(segs, ['both', { custom: 'retries = 9' }]).includes(`timeout = 30${nl}timeout = 60${nl}`)
      && applyChoices(segs, ['both', { custom: 'retries = 9' }]).includes(`retries = 9${nl}end`));
    check(`${label}: 選完後沒有衝突標記`, !hasMarkers(out));
    await fs.writeFile(path.join(dir, 'conf.txt'), out);
    await repo.stage(['conf.txt']);

    // 整個檔案選一邊
    await repo.resolveConflict('whole.txt', 'theirs');
    check(`${label}: 整個檔案用傳入的`, (await fs.readFile(path.join(dir, 'whole.txt'), 'utf8')) === 'feature\n');
    // 修改/刪除衝突:傳入的那邊刪了檔案,選傳入的 = 刪除
    const v = await repo.conflictVersions('gone.txt');
    check(`${label}: 修改/刪除衝突只有 base 與 ours`, !!v.base && !!v.ours && !v.theirs, JSON.stringify(v));
    await repo.resolveConflict('gone.txt', 'theirs');
    check(`${label}: 選刪除的那一邊 = 檔案被刪除`, !(await nodeFs(dir).stat('gone.txt')));
    const real = git(dir, 'status', '--porcelain').split('\n').filter(Boolean).sort();
    check(`${label}: git 看到全部已解決`, eq(real, ['D  gone.txt', 'M  conf.txt', 'M  whole.txt']), JSON.stringify(real));
    const oid = await repo.commit((await repo.mergeState()).message);
    check(`${label}: 完成 merge commit`, git(dir, 'log', '-1', '--format=%P').split(' ').length === 2 && git(dir, 'rev-parse', 'HEAD') === oid);
    check(`${label}: commit 內容 = 選擇的結果`, git(dir, 'show', 'HEAD:conf.txt').replace(/\r/g, '') === want.replace(/\r/g, '').trimEnd());
    check(`${label}: fsck`, fsckOk(dir));
    repo.close();
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 整個檔案用目前的
  const { dir } = await mk(null, false);
  const repo = await Repo.open(nodeFs(dir), core);
  await repo.resolveConflict('whole.txt', 'ours');
  // 用目前的 = 和目前 commit 一樣,所以解決後 git status 不會再列出它;改用 ls-files -u 確認已不在衝突中
  check('整個檔案用目前的', (await fs.readFile(path.join(dir, 'whole.txt'), 'utf8')) === 'main\n'
    && git(dir, 'ls-files', '-u', 'whole.txt') === '' && git(dir, 'status', '--porcelain', 'whole.txt') === '', git(dir, 'status', '--porcelain', 'whole.txt'));
  let err = null; try { await repo.resolveConflict('whole.txt', 'ours'); } catch (e) { err = e; }
  check('已解決的檔案不能再解一次', err && /不在衝突中/.test(err.message));
  repo.close();
  await fs.rm(dir, { recursive: true, force: true });

  // 巢狀/不完整標記不會被誤判
  const odd = 'x\n<<<<<<< a\nonly ours, never closed\n';
  check('不完整的標記當成一般文字', conflictCount(parseConflicts(odd)) === 0 && applyChoices(parseConflicts(odd), []) === odd);
}

/** 三方合併核心:隨機產生內容,和 git merge-file 比對 */
async function mergeFileFuzz() {
  console.log('\n== 三方合併核心 vs git merge-file');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-fz-'));
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const mutate = (ls, k) => {
    const o = ls.slice();
    for (let i = 0; i < 1 + rnd(k); i++) {
      const p = rnd(o.length + 1), r = rnd(3);
      if (r === 0) o.splice(p, 1); else if (r === 1) o.splice(p, 0, 'n' + rnd(5)); else o[p] = 'c' + rnd(5);
    }
    return o.filter((x) => x !== undefined);
  };
  const s = (a) => (a.length ? a.join('\n') + '\n' : '');
  for (const diff3 of [false, true]) {
    let same = 0, status = 0;
    const N = 300;
    for (let t = 0; t < N; t++) {
      const base = Array.from({ length: 3 + rnd(30) }, (_, i) => 'l' + i);
      const [o, th] = [mutate(base, 6), mutate(base, 6)];
      await fs.writeFile(path.join(dir, 'b'), s(base)); await fs.writeFile(path.join(dir, 'o'), s(o)); await fs.writeFile(path.join(dir, 't'), s(th));
      let g, gc = 0;
      try { g = execFileSync('git', ['merge-file', '-p', ...(diff3 ? ['--diff3'] : []), '-L', 'HEAD', '-L', 'base', '-L', 'feat', 'o', 'b', 't'], { cwd: dir, encoding: 'utf8' }); }
      catch (e) { g = e.stdout; gc = e.status; }
      const m = core.merge3(Buffer.from(s(base)), Buffer.from(s(o)), Buffer.from(s(th)), { ours: 'HEAD', theirs: 'feat', base: 'base' }, diff3);
      if (Buffer.from(m.data).toString() === g) same++;
      if ((m.conflicts > 0) === (gc > 0) && (!gc || m.conflicts === gc)) status++;
    }
    const label = diff3 ? 'diff3 樣式' : 'merge 樣式';
    check(`${label}: 有沒有衝突、衝突幾處都和 git 一致 (${status}/${N})`, status === N);
    check(`${label}: 輸出逐字相同 ≥ 98% (${same}/${N})`, same >= N * 0.98);
  }
  await fs.rm(dir, { recursive: true, force: true });
}

/** merge / cherry-pick / revert / rebase / stash:同一個 repo 複製兩份,一份用 WebGit、一份用 git,比對結果 */
async function opsCases() {
  console.log('\n== merge / cherry-pick / revert / rebase / stash');
  const L = (n, edits = {}) => Array.from({ length: n }, (_, i) => edits[i] ?? `line ${i}`).join('\n') + '\n';
  const base = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-op-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');
    await write(dir, 'a.txt', L(20)); await write(dir, 'b.txt', 'b\n'); await write(dir, 'sub/c.txt', 'c\n');
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
    return dir;
  };
  let twins = 0;
  const twin = async (dir) => { const d2 = `${dir}-git${++twins}`; await fs.cp(dir, d2, { recursive: true }); return d2; };
  const tree = (d, rev = 'HEAD') => git(d, 'rev-parse', `${rev}^{tree}`);
  const lsStages = (d) => git(d, 'ls-files', '-s').split('\n').filter(Boolean).sort();
  const porcelain = (d) => git(d, 'status', '--porcelain').split('\n').filter(Boolean).sort();
  const cleanup = async (...ds) => { for (const d of ds) await fs.rm(d, { recursive: true, force: true }); };

  // ---------- merge:兩邊改不同檔案、同一檔案不同地方 → 自動合併,結果和 git merge 一樣
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature');
    await write(dir, 'a.txt', L(20, { 2: 'feature edit' })); await write(dir, 'new.txt', 'new\n'); await fs.rm(path.join(dir, 'b.txt'));
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'feature work');
    git(dir, 'checkout', '-q', 'main');
    await write(dir, 'a.txt', L(20, { 17: 'main edit' })); await write(dir, 'sub/c.txt', 'c2\n');
    git(dir, 'commit', '-qam', 'main work');
    const d2 = await twin(dir);
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.merge('feature');
    git(d2, 'merge', '-q', '--no-edit', 'feature');
    check('merge 自動合併:回報 merge', r.type === 'merge', JSON.stringify(r));
    check('merge 自動合併:tree 和 git merge 相同', tree(dir) === tree(d2), `${tree(dir)} vs ${tree(d2)}`);
    check('merge 自動合併:2 個 parent、訊息相同', git(dir, 'log', '-1', '--format=%P').split(' ').length === 2 && git(dir, 'log', '-1', '--format=%s') === git(d2, 'log', '-1', '--format=%s'), git(dir, 'log', '-1', '--format=%s'));
    check('merge 自動合併:工作目錄乾淨、刪除的檔案真的不見', eq(porcelain(dir), []) && !(await nodeFs(dir).stat('b.txt')), JSON.stringify(porcelain(dir)));
    check('merge 自動合併:fsck', fsckOk(dir));
    check('再 merge 一次:已經是最新', (await repo.merge('feature')).type === 'up-to-date');
    repo.close();
    await cleanup(dir, d2);
  }
  // ---------- fast-forward 與 --no-ff
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature'); await write(dir, 'f.txt', 'f\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'f');
    git(dir, 'checkout', '-q', 'main');
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.merge('feature');
    check('fast-forward:main 直接移到 feature', r.type === 'ff' && git(dir, 'rev-parse', 'main') === git(dir, 'rev-parse', 'feature') && (await nodeFs(dir).stat('f.txt')));
    check('fast-forward:reflog 有記錄', /merge feature: Fast-forward/.test(git(dir, 'reflog', '-1', 'main')));
    git(dir, 'reset', '-q', '--hard', 'HEAD~1');
    repo = await Repo.open(nodeFs(dir), core);
    const r2 = await repo.merge('feature', { noFF: true });
    check('--no-ff:一定產生 merge commit', r2.type === 'merge' && git(dir, 'log', '-1', '--format=%P').split(' ').length === 2 && eq(porcelain(dir), []));
    // 有未 commit 的修改 → 拒絕
    await write(dir, 'b.txt', 'dirty\n');
    const err = await tryRun(() => repo.merge('feature'));
    check('有未 commit 的修改時拒絕 merge', err && /未 commit|還沒 commit/.test(err.message), err?.message);
    repo.close();
    await cleanup(dir);
  }
  // ---------- merge 衝突:index 的 stage、工作目錄內容都和 git 一樣;中止後回到原狀
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature');
    await write(dir, 'a.txt', L(20, { 5: 'feature 5' })); await write(dir, 'b.txt', 'feature b\n'); await write(dir, 'bin.dat', Buffer.from([0, 1, 2, 3]));
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'feature');
    git(dir, 'checkout', '-q', 'main');
    await write(dir, 'a.txt', L(20, { 5: 'main 5' })); await fs.rm(path.join(dir, 'b.txt')); await write(dir, 'bin.dat', Buffer.from([0, 9, 9]));
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'main');
    const d2 = await twin(dir);
    const before = git(dir, 'rev-parse', 'HEAD');
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.merge('feature');
    try { git(d2, 'merge', 'feature'); } catch { /* 預期衝突 */ }
    check('merge 衝突:回報衝突檔', r.type === 'conflict' && eq(r.paths, ['a.txt', 'b.txt', 'bin.dat']), JSON.stringify(r));
    check('merge 衝突:index 的 stage 1/2/3 和 git 一樣', eq(lsStages(dir), lsStages(d2)), `\n    ${lsStages(dir).join('\n    ')}\n  vs\n    ${lsStages(d2).join('\n    ')}`);
    check('merge 衝突:衝突標記內容和 git 一樣', (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === (await fs.readFile(path.join(d2, 'a.txt'), 'utf8')));
    check('merge 衝突:修改/刪除衝突留下修改的版本', (await fs.readFile(path.join(dir, 'b.txt'), 'utf8')) === 'feature b\n');
    check('merge 衝突:git 也認為在 merge 中', /You have unmerged paths|Unmerged paths/.test(git(dir, 'status')));
    const op = await repo.opState();
    check('merge 衝突:opState = merge', op?.kind === 'merge' && /Merge branch 'feature'/.test(op.message), JSON.stringify(op));
    const err = await tryRun(() => repo.checkout('feature'));
    check('merge 中不能切換分支', err && /合併還沒完成/.test(err.message), err?.message);
    await repo.abortOp();
    check('中止 merge:HEAD 不變、工作目錄乾淨', git(dir, 'rev-parse', 'HEAD') === before && eq(porcelain(dir), []), JSON.stringify(porcelain(dir)));
    check('中止 merge:狀態檔清掉、檔案回到原本內容', !(await nodeFs(dir).stat('.git/MERGE_HEAD')) && (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === L(20, { 5: 'main 5' }) && !(await nodeFs(dir).stat('b.txt')));
    // 再 merge 一次,解完衝突後 commit
    await repo.merge('feature');
    await write(dir, 'a.txt', L(20, { 5: 'both 5' }));
    await repo.stage(['a.txt']);
    await repo.resolveConflict('b.txt', 'theirs');
    await repo.resolveConflict('bin.dat', 'ours');
    await repo.commit((await repo.opState()).message);
    check('解完衝突後完成 merge commit', git(dir, 'log', '-1', '--format=%P').split(' ').length === 2 && git(dir, 'show', 'HEAD:a.txt').includes('both 5') && eq(porcelain(dir), []));
    check('merge 衝突流程 fsck', fsckOk(dir));
    repo.close();
    await cleanup(dir, d2);
  }
  // ---------- 未追蹤檔案會被覆蓋 → 拒絕,而且什麼都沒改
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature'); await write(dir, 'x.txt', 'from feature\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'x');
    git(dir, 'checkout', '-q', 'main'); await write(dir, 'b.txt', 'main b\n'); git(dir, 'commit', '-qam', 'main b');
    await write(dir, 'x.txt', 'my untracked\n');
    const repo = await Repo.open(nodeFs(dir), core);
    const err = await tryRun(() => repo.merge('feature'));
    check('未追蹤檔案會被覆蓋時拒絕 merge', err && /未追蹤/.test(err.message) && (await fs.readFile(path.join(dir, 'x.txt'), 'utf8')) === 'my untracked\n', err?.message);
    check('拒絕後沒有留下 merge 狀態', !(await nodeFs(dir).stat('.git/MERGE_HEAD')) && git(dir, 'diff', '--cached', '--name-only') === '');
    repo.close();
    await cleanup(dir);
  }
  // ---------- cherry-pick 與 revert
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature');
    await write(dir, 'a.txt', L(20, { 1: 'fix 1' })); git(dir, 'commit', '-qam', 'fix one', '--author', 'Alice <alice@x>');
    await write(dir, 'a.txt', L(20, { 1: 'fix 1', 10: 'fix 10' })); git(dir, 'commit', '-qam', 'fix ten');
    const pick = git(dir, 'rev-parse', 'feature~1');
    git(dir, 'checkout', '-q', 'main'); await write(dir, 'b.txt', 'main b\n'); git(dir, 'commit', '-qam', 'main b');
    const d2 = await twin(dir);
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.cherryPick(pick);
    git(d2, 'cherry-pick', pick);
    check('cherry-pick:tree 和 git cherry-pick 相同', r.type === 'done' && tree(dir) === tree(d2));
    check('cherry-pick:保留原作者與訊息,只有 1 個 parent', git(dir, 'log', '-1', '--format=%an|%s|%P') === `Alice|fix one|${git(dir, 'rev-parse', 'HEAD~1')}`, git(dir, 'log', '-1', '--format=%an|%s|%P'));
    const e1 = await tryRun(() => repo.cherryPick(pick));
    check('同一個 commit 再 cherry-pick 一次:提示已經有了', e1 && /已經在目前分支/.test(e1.message), e1?.message);
    // 兩份 repo 被 revert 的 commit hash 不同(各自 cherry-pick 出來的),比格式時遮掉 hash
    const revMsg = (d) => git(d, 'log', '-1', '--format=%B').replace(/[0-9a-f]{40}/g, 'X');
    const rv = await repo.revert(git(dir, 'rev-parse', 'HEAD'));
    git(d2, 'revert', '--no-edit', 'HEAD');
    check('revert:tree 和 git revert 相同、訊息格式相同', rv.type === 'done' && tree(dir) === tree(d2) && revMsg(dir) === revMsg(d2) && revMsg(dir).includes('This reverts commit X.'), `${tree(dir)} ${tree(d2)}
${git(dir, 'log', '-1', '--format=%B')}
---
${git(d2, 'log', '-1', '--format=%B')}`);
    // cherry-pick 衝突:解完後 commit 保留原作者
    await write(dir, 'a.txt', L(20, { 1: 'main 1' })); git(dir, 'commit', '-qam', 'main 1');
    const cp = await repo.cherryPick(pick);
    check('cherry-pick 衝突:回報衝突、git 認得 CHERRY_PICK_HEAD', cp.type === 'conflict' && /cherry-pick/i.test(git(dir, 'status')), git(dir, 'status'));
    const op = await repo.opState();
    check('cherry-pick 衝突:commit 訊息帶入原訊息', op?.kind === 'cherry-pick' && op.message === 'fix one', JSON.stringify(op));
    await repo.resolveConflict('a.txt', 'theirs');
    await repo.commit(op.message);
    check('cherry-pick 解完後 commit:保留原作者、清掉 CHERRY_PICK_HEAD', git(dir, 'log', '-1', '--format=%an') === 'Alice' && !(await nodeFs(dir).stat('.git/CHERRY_PICK_HEAD')) && eq(porcelain(dir), []));
    const mergeCommit = (() => { git(dir, 'checkout', '-qb', 'side', 'HEAD~1'); git(dir, 'commit', '-q', '--allow-empty', '-m', 's'); git(dir, 'checkout', '-q', 'main'); git(dir, 'merge', '-q', '--no-edit', 'side'); return git(dir, 'rev-parse', 'HEAD'); })();
    repo = await Repo.open(nodeFs(dir), core);
    const e2 = await tryRun(() => repo.cherryPick(mergeCommit));
    check('merge commit 不能 cherry-pick(明確提示)', e2 && /merge commit/.test(e2.message), e2?.message);
    check('cherry-pick / revert fsck', fsckOk(dir));
    repo.close();
    await cleanup(dir, d2);
  }
  // ---------- rebase:沒衝突 → 結果和 git rebase 相同
  {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature');
    for (const k of [1, 2, 3]) { await write(dir, `f${k}.txt`, `${k}\n`); git(dir, 'add', '.'); git(dir, 'commit', '-qm', `feature ${k}`, '--author', `Dev${k} <d${k}@x>`); }
    git(dir, 'checkout', '-q', 'main');
    await write(dir, 'a.txt', L(20, { 0: 'main 0' })); git(dir, 'commit', '-qam', 'main 1');
    await write(dir, 'b.txt', 'main b\n'); git(dir, 'commit', '-qam', 'main 2');
    git(dir, 'checkout', '-q', 'feature');
    const d2 = await twin(dir);
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.rebase('main');
    git(d2, 'rebase', '-q', 'main');
    const msgs = (d) => git(d, 'log', '--format=%s|%an', 'main..feature');
    check('rebase:完成 3 個 commit', r.type === 'done' && r.count === 3, JSON.stringify(r));
    check('rebase:tree 和 git rebase 相同', tree(dir) === tree(d2));
    check('rebase:commit 順序、訊息、作者都相同', msgs(dir) === msgs(d2), `${msgs(dir)} vs ${msgs(d2)}`);
    check('rebase:回到 feature 分支、接在 main 後面、工作目錄乾淨', git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature' && git(dir, 'merge-base', 'main', 'feature') === git(dir, 'rev-parse', 'main') && eq(porcelain(dir), []));
    check('rebase:狀態資料夾清掉', !(await nodeFs(dir).stat('.git/rebase-merge/head-name')));
    check('rebase:reflog 有 start / finish', /rebase \(finish\)/.test(git(dir, 'reflog', '-3')) && /rebase \(start\)/.test(git(dir, 'reflog', '-8')));
    check('rebase fsck', fsckOk(dir));
    check('再 rebase 一次:已經是最新', (await repo.rebase('main')).type === 'up-to-date');
    repo.close();
    await cleanup(dir, d2);
  }
  // ---------- rebase 衝突:停下來、git 認得、解完繼續;另外測中止(包含用命令列中止)
  const conflictRepo = async () => {
    const dir = await base();
    git(dir, 'checkout', '-qb', 'feature');
    await write(dir, 'f1.txt', '1\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feature 1');
    await write(dir, 'a.txt', L(20, { 3: 'feature 3' })); git(dir, 'commit', '-qam', 'feature 2', '--author', 'Bob <bob@x>');
    await write(dir, 'f3.txt', '3\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feature 3');
    git(dir, 'checkout', '-q', 'main'); await write(dir, 'a.txt', L(20, { 3: 'main 3' })); git(dir, 'commit', '-qam', 'main 3');
    git(dir, 'checkout', '-q', 'feature');
    return dir;
  };
  {
    const dir = await conflictRepo();
    const d2 = await twin(dir);
    const orig = git(dir, 'rev-parse', 'feature');
    let repo = await Repo.open(nodeFs(dir), core);
    const r = await repo.rebase('main');
    try { git(d2, 'rebase', 'main'); } catch { /* 預期衝突 */ }
    check('rebase 衝突:停在第 2 個 commit', r.type === 'conflict' && r.step === 2 && r.total === 3 && eq(r.paths, ['a.txt']), JSON.stringify(r));
    check('rebase 衝突:index 的 stage 和 git rebase 一樣', eq(lsStages(dir), lsStages(d2)), `\n${lsStages(dir).join('\n')}\nvs\n${lsStages(d2).join('\n')}`);
    check('rebase 衝突:git status 認得「rebase 進行中」', /rebase in progress|interactive rebase in progress/.test(git(dir, 'status')), git(dir, 'status'));
    const op = await repo.opState();
    check('rebase 衝突:opState 有進度與原訊息', op?.kind === 'rebase' && op.step === 2 && op.total === 3 && op.message === 'feature 2', JSON.stringify(op));
    const e1 = await tryRun(() => repo.commit('x'));
    check('rebase 中一般 commit 會被擋下並提示繼續', e1 && /繼續 rebase/.test(e1.message), e1?.message);
    await write(dir, 'a.txt', L(20, { 3: 'resolved 3' }));
    const e2 = await tryRun(() => repo.rebaseContinue());
    check('沒暫存就繼續:提示要先暫存', e2 && /暫存/.test(e2.message), e2?.message);
    await repo.stage(['a.txt']);
    const r2 = await repo.rebaseContinue();
    check('解完繼續:rebase 完成', r2.type === 'done' && git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature' && eq(porcelain(dir), []), JSON.stringify(r2));
    check('解完繼續:3 個 commit、衝突那個保留原作者、內容是解好的', git(dir, 'log', '--format=%s|%an', 'main..feature') === 'feature 3|T\nfeature 2|Bob\nfeature 1|T' && git(dir, 'show', 'feature:a.txt').includes('resolved 3'), git(dir, 'log', '--format=%s|%an', 'main..feature'));
    check('rebase 衝突流程 fsck', fsckOk(dir));
    check('原本的 commit 還在 reflog / ORIG_HEAD', git(dir, 'rev-parse', 'ORIG_HEAD') === orig);
    repo.close();
    await cleanup(dir, d2);
  }
  {
    const dir = await conflictRepo();
    const orig = git(dir, 'rev-parse', 'feature');
    const repo = await Repo.open(nodeFs(dir), core);
    await repo.rebase('main');
    await repo.rebaseAbort();
    check('中止 rebase:回到 feature、commit 不變、工作目錄乾淨', git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature' && git(dir, 'rev-parse', 'HEAD') === orig && eq(porcelain(dir), []) && !(await nodeFs(dir).stat('.git/rebase-merge/head-name')), JSON.stringify(porcelain(dir)));
    await repo.rebase('main');
    const sk = await repo.rebaseSkip();
    check('略過衝突的 commit:其他 2 個照樣套用', sk.type === 'done' && git(dir, 'log', '--format=%s', 'main..feature') === 'feature 3\nfeature 1' && eq(porcelain(dir), []), git(dir, 'log', '--format=%s', 'main..feature'));
    repo.close();
    await cleanup(dir);
  }
  {
    const dir = await conflictRepo();
    const orig = git(dir, 'rev-parse', 'feature');
    const repo = await Repo.open(nodeFs(dir), core);
    await repo.rebase('main');
    let ok = true; try { git(dir, 'rebase', '--abort'); } catch (e) { ok = false; console.log(e.stderr); }
    check('WebGit 開始的 rebase,命令列 git rebase --abort 也能中止', ok && git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'feature' && git(dir, 'rev-parse', 'HEAD') === orig && eq(porcelain(dir), []));
    repo.close();
    await cleanup(dir);
  }
  {
    const dir = await conflictRepo();
    const repo = await Repo.open(nodeFs(dir), core);
    await repo.rebase('main');
    await write(dir, 'a.txt', L(20, { 3: 'cli 3' })); git(dir, 'add', 'a.txt');
    let ok = true; try { execFileSync('git', ['rebase', '--continue'], { cwd: dir, env: { ...process.env, GIT_EDITOR: 'true', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' }, stdio: 'pipe' }); } catch (e) { ok = false; console.log(String(e.stderr)); }
    check('WebGit 開始的 rebase,命令列 git rebase --continue 也能接著完成', ok && git(dir, 'log', '--format=%s|%an', 'main..feature') === 'feature 3|T\nfeature 2|Bob\nfeature 1|T', ok && git(dir, 'log', '--format=%s|%an', 'main..feature'));
    repo.close();
    await cleanup(dir);
  }
  // ---------- stash:格式和 git 相容(git stash list / apply 認得);套回來和 git stash apply 結果一樣
  {
    const dir = await base();
    await write(dir, 'a.txt', L(20, { 4: 'staged edit' })); git(dir, 'add', 'a.txt');
    await write(dir, 'b.txt', 'unstaged edit\n');
    await fs.rm(path.join(dir, 'sub/c.txt'));
    await write(dir, 'added.txt', 'added\n'); git(dir, 'add', 'added.txt');
    await write(dir, 'untracked.txt', 'u\n');
    let repo = await Repo.open(nodeFs(dir), core);
    const e0 = await tryRun(() => repo.stashPush('', { includeUntracked: false }));
    check('stash 不含未追蹤檔:成功', !e0, e0?.message);
    check('stash 後工作目錄乾淨(未追蹤檔還在)', eq(porcelain(dir), ['?? untracked.txt']), JSON.stringify(porcelain(dir)));
    check('git stash list 認得 WebGit 的 stash', /^stash@\{0\}: WIP on main: [0-9a-f]{7} base$/.test(git(dir, 'stash', 'list')), git(dir, 'stash', 'list'));
    check('git stash show 看得到內容', eq(git(dir, 'stash', 'show', '--name-status').split('\n').map((x) => x.trim()).sort(), ['A\tadded.txt', 'D\tsub/c.txt', 'M\ta.txt', 'M\tb.txt']), git(dir, 'stash', 'show', '--name-status'));
    // 第二個 stash(含未追蹤檔、有訊息)
    await write(dir, 'b.txt', 'second\n');
    await repo.stashPush('my message', { includeUntracked: true });
    check('含未追蹤檔的 stash:未追蹤檔也收起來', eq(porcelain(dir), []) && !(await nodeFs(dir).stat('untracked.txt')));
    const list = await repo.stashList();
    check('stashList:最新的在前、訊息正確', list.length === 2 && list[0].message === 'On main: my message' && /^WIP on main/.test(list[1].message), JSON.stringify(list));
    check('git 看到兩個 stash', git(dir, 'stash', 'list').split('\n').length === 2);
    // 套用較舊的 stash@{1},和 git stash apply 比對
    const d2 = await twin(dir);
    await repo.stashApply(1);
    git(d2, 'stash', 'apply', '-q', 'stash@{1}');
    check('stash apply:工作目錄狀態和 git stash apply 一樣', eq(porcelain(dir), porcelain(d2)), `${JSON.stringify(porcelain(dir))} vs ${JSON.stringify(porcelain(d2))}`);
    check('stash apply:檔案內容一樣', (await fs.readFile(path.join(dir, 'a.txt'), 'utf8')) === (await fs.readFile(path.join(d2, 'a.txt'), 'utf8')) && (await fs.readFile(path.join(dir, 'b.txt'), 'utf8')) === 'unstaged edit\n');
    check('apply 不會刪掉 stash', (await repo.stashList()).length === 2);
    await repo._resetTo(git(dir, 'rev-parse', 'HEAD'), { all: true }); await fs.rm(path.join(dir, 'added.txt'), { force: true });
    check('(還原工作目錄)', eq(porcelain(dir), []), JSON.stringify(porcelain(dir)));
    await repo.stashApply(0, { pop: true });
    check('stash pop:未追蹤檔回來、b.txt 是第二次的內容、stash 少一個', (await nodeFs(dir).stat('untracked.txt')) && (await fs.readFile(path.join(dir, 'b.txt'), 'utf8')) === 'second\n' && (await repo.stashList()).length === 1 && git(dir, 'stash', 'list').split('\n').length === 1);
    await repo.stashDrop(0);
    check('stash drop:全部刪完,git stash list 是空的', (await repo.stashList()).length === 0 && git(dir, 'stash', 'list') === '');
    // git 做的 stash 也能用 WebGit 套回來
    git(dir, 'stash', 'push', '-q', '-u', '-m', 'from cli');
    repo = await Repo.open(nodeFs(dir), core);
    const d3 = await twin(dir);
    await repo.stashApply(0, { pop: true });
    git(d3, 'stash', 'pop', '-q');
    check('命令列做的 stash,WebGit pop 結果和 git stash pop 一樣', eq(porcelain(dir), porcelain(d3)), `${JSON.stringify(porcelain(dir))} vs ${JSON.stringify(porcelain(d3))}`);
    // stash 套用時有衝突:stash 保留
    await repo._resetTo(git(dir, 'rev-parse', 'HEAD'), { all: true });
    for (const p of ['untracked.txt']) await fs.rm(path.join(dir, p), { force: true });
    await write(dir, 'a.txt', L(20, { 4: 'stash side' })); await repo.stashPush('conflicting');
    await write(dir, 'a.txt', L(20, { 4: 'head side' })); git(dir, 'commit', '-qam', 'head side');
    const pr = await repo.stashApply(0, { pop: true });
    check('stash pop 有衝突:回報衝突檔、stash 不刪', eq(pr.conflicts, ['a.txt']) && (await repo.stashList()).length === 1 && /<<<<<<< Updated upstream/.test(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')));
    check('stash 流程 fsck', fsckOk(dir));
    repo.close();
    await cleanup(dir, d2, d3);
  }
}

/** 搜尋整個歷史:fast-import 建 5,000 個 commit,每個搜尋字串都和 git log -i -F --grep / --author 逐筆比對 */
async function searchCases() {
  console.log('\n== 搜尋整個歷史(5,000 個 commit)');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-search-'));
  git(dir, 'init', '-q', '-b', 'main');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: searchFixture(5000) });
  const repo = await Repo.open(nodeFs(dir), core);
  const head = await repo.head();
  const all = [head.oid, ...(await repo.listRefs()).map((r) => r.oid)];
  const total = +git(dir, 'rev-list', '--count', '--all');
  const run = (args) => git(dir, ...args);
  check(`fixture 有 5,000 個以上的 commit(${total})`, total >= 5000);
  let fixPages;
  for (const q of searchQueries(git(dir, 'rev-list', '--all').split('\n'))) {
    const want = expectedSearch(run, q, ['--all']);
    const got = await searchAll(repo, all, q);
    if (q === 'fix') fixPages = got.pages;
    check(`搜尋「${q}」:和 git 逐筆相同(${want.length} 筆)`, eq(got.oids, want),
      `\n    webgit ${got.oids.length} 筆,git ${want.length} 筆;第一個不同:${got.oids.findIndex((x, i) => x !== want[i])}`);
    check(`搜尋「${q}」:搜完時看過全部 ${total} 個 commit`, got.scanned === total, String(got.scanned));
  }
  check('結果一次 400 筆,可以再載入', fixPages.length > 2 && fixPages.slice(0, -1).every((n) => n === 400), JSON.stringify(fixPages));
  // 只搜某條分支(左邊選的範圍)
  const topic = git(dir, 'rev-parse', 'topic-4');
  const want = expectedSearch(run, 'fix', ['topic-4']);
  check('只搜選的分支:和 git log topic-4 相同', eq((await searchAll(repo, [topic], 'fix')).oids, want), String(want.length));
  check('3 碼的十六進位不當成 hash(和 git 最短 4 碼一樣)', eq((await searchAll(repo, all, head.oid.slice(0, 3))).oids, expectedSearch(run, head.oid.slice(0, 3), ['--all'])));
  check('空白的搜尋字串:沒有結果', (await repo.searchLog(all, '   ')).commits.length === 0);
  // 進度與停止:中途停下、之後可以從停下的地方繼續
  const ctrl = new AbortController();
  const seen = [];
  const r1 = await repo.searchLog(all, 'nothing-matches-this', { signal: ctrl.signal, onProgress: (p) => { seen.push(p.scanned); if (p.scanned >= 1000) ctrl.abort(); } });
  check('搜尋時回報看過幾個 commit', seen.length >= 2 && seen.every((x, i) => !i || x > seen[i - 1]), JSON.stringify(seen.slice(0, 5)));
  check('按停止:中途停下', r1.aborted && !r1.done && r1.scanned >= 1000 && r1.scanned < total, JSON.stringify({ aborted: r1.aborted, done: r1.done, scanned: r1.scanned }));
  const r2 = await repo.searchLog(all, 'nothing-matches-this', { cursor: r1.cursor });
  check('停下後可以接著搜到底', r2.done && r2.scanned === total && r2.commits.length === 0, JSON.stringify({ done: r2.done, scanned: r2.scanned }));
  repo.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/**
 * 檔案時間變了、內容沒變(格式化工具全部存檔、解壓、複製專案):
 * 第一次掃描要讀內容比對,之後要像 git 一樣把 index 的時間更新回去,不再每次都重讀。
 */
async function statRefreshCases() {
  console.log('\n== 檔案時間變了、內容沒變:index 的時間要更新回去');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-stat-'));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  const N = 60;
  for (let i = 0; i < N; i++) await write(dir, `d${i % 4}/f${i}.txt`, `file ${i}\n`);
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'init');
  let reads = 0;
  const base = nodeFs(dir);
  const counting = { ...base, read: (p) => { if (!p.startsWith('.git/') && !/(^|\/)\.git(ignore|attributes)$/.test(p)) reads++; return base.read(p); } };
  const repo = await Repo.open(counting, core);
  const old = new Date(Date.now() - 3600e3);
  for (let i = 0; i < N; i++) await fs.utimes(path.join(dir, `d${i % 4}/f${i}.txt`), old, old);
  reads = 0;
  const s1 = await repo.status();
  check('時間變了:第一次掃描讀內容比對,結果是沒有修改', s1.unstaged.length === 0 && reads === N, `reads=${reads} unstaged=${s1.unstaged.length}`);
  reads = 0;
  await repo.status();
  check('第二次掃描:不用再讀任何檔案內容', reads === 0, `reads=${reads}`);
  await compareStatus(dir, repo, '更新 index 時間之後');
  check('更新後的 index git 讀得懂(git diff-files 沒有差異)', git(dir, 'diff-files', '--name-only') === '');
  // 真的改了內容(大小不變、時間也設回舊的):不能因為更新過時間就看不到
  await fs.writeFile(path.join(dir, 'd1/f1.txt'), 'FILE 1\n');
  const t = new Date(Date.now() - 1800e3);
  await fs.utimes(path.join(dir, 'd1/f1.txt'), t, t);
  const s2 = await repo.status();
  check('之後真的改內容:仍看得到修改', s2.unstaged.map((x) => x.path).join() === 'd1/f1.txt', JSON.stringify(s2.unstaged));
  await compareStatus(dir, repo, '改內容之後');
  // 剛剛才改的檔案(和寫 index 同一秒):不更新它的時間,避免同一秒內再改看不出來(git 的 racy 檢查)
  await fs.writeFile(path.join(dir, 'd2/f2.txt'), 'file 2\n'); // 內容一樣、時間是現在
  await repo.status();
  const e = (await repo.readIndex()).entries.find((x) => x.path === 'd2/f2.txt');
  check('剛剛才改過的檔案不更新時間(同一秒內再改還看得出來)', e.mtimeS !== Math.floor((await fs.stat(path.join(dir, 'd2/f2.txt'))).mtimeMs / 1000));
  await fs.writeFile(path.join(dir, 'd2/f2.txt'), 'FILE 2\n');
  check('同一秒內再改:看得到修改', (await repo.status()).unstaged.some((x) => x.path === 'd2/f2.txt'));
  // 有其他 git 程序在寫 index(index.lock):不寫,也不報錯
  await fs.writeFile(path.join(dir, '.git/index.lock'), '');
  for (let i = 0; i < 4; i++) await fs.utimes(path.join(dir, `d3/f${i * 4 + 3}.txt`), old, old);
  let err = null;
  try { await repo.status(); } catch (x) { err = x; }
  check('index.lock 存在:照樣回傳結果,不更新 index', !err, String(err));
  await fs.rm(path.join(dir, '.git/index.lock'));
  // 掃描途中 index 被改了(例如剛好按了暫存):不能用掃描開始時讀到的舊 index 蓋回去
  await write(dir, 'added-midway.txt', 'x\n');
  const older = new Date(Date.now() - 7200e3);
  for (let i = 0; i < N; i++) await fs.utimes(path.join(dir, `d${i % 4}/f${i}.txt`), older, older);
  let hooked = false;
  const racing = { ...base, read: (p) => { if (!hooked && p.startsWith('d3/')) { hooked = true; git(dir, 'add', 'added-midway.txt'); } return base.read(p); } };
  const repo2 = await Repo.open(racing, core);
  await repo2.status();
  check('掃描途中有人暫存了檔案:沒有被蓋掉', hooked && git(dir, 'diff', '--cached', '--name-only').split('\n').includes('added-midway.txt'), git(dir, 'diff', '--cached', '--name-only'));
  repo2.close();
  repo.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function partialCases() {
  console.log('\n== 暫存 / 取消暫存後只重算那幾個檔案');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-partial-'));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  await write(dir, 'first.txt', '1\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'first');
  const repo = await Repo.open(nodeFs(dir), core);
  await partialStatusCases(repo, {
    write: (p, t) => write(dir, p, t),
    remove: (p) => fs.rm(path.join(dir, p)),
    git: (args) => git(dir, ...args),
  }, check, 'WASM');
  repo.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/**
 * .pack 依需要讀取(只有 .idx 進 WASM):每個物件內容都要和 oid 對得上;
 * 跨頁的物件、很大的物件(直接讀)、長 delta 鏈、沒有 readRange 的 fs、git gc 換掉 pack、新加的 pack
 */
async function packCases() {
  console.log('\n== pack 依需要讀取');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-pack-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  let text = '';
  for (let i = 0; i < 300; i++) {
    text += `第 ${i} 行:${'abcdefghij'.repeat(i % 7 + 1)}\n`; // 一直變長的檔案 → 長 delta 鏈
    await write(dir, 'grow.txt', text);
    if (i % 50 === 0) await write(dir, `blob${i}.bin`, Buffer.from(Array.from({ length: 300_000 }, (_, k) => (k * 7919 + i) % 251))); // 比一頁(256 KB)大
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', `c${i}`);
  }
  await write(dir, 'huge.bin', Buffer.from(Array.from({ length: 9_000_000 }, (_, k) => (k * 2654435761) >>> 24))); // 比 8 MB 大:不經過頁快取
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'huge');
  git(dir, 'repack', '-q', '-a', '-d', '-f', '--depth=100', '--window=100');
  const all = git(dir, 'cat-file', '--batch-all-objects', '--batch-check').split('\n').map((l) => l.split(' '));
  const idxFile = (await fs.readdir(path.join(dir, '.git/objects/pack'))).find((f) => f.endsWith('.idx'));
  const chains = git(dir, 'verify-pack', '-v', `.git/objects/pack/${idxFile}`).match(/^chain length = (\d+)/gm) || [];
  const longest = Math.max(0, ...chains.map((c) => +c.split('= ')[1]));
  check('測試 repo 全部在 pack 裡,而且有 delta 鏈', +git(dir, 'count-objects', '-v').match(/in-pack: (\d+)/)[1] === all.length && longest >= 3, `最長 ${longest}`);
  const verify = async (fsx, label) => {
    const repo = await Repo.open(fsx, core);
    let bad = [];
    for (const [oid, type] of all) {
      const o = await repo.findObject(oid);
      if (!o || o.type !== type || core.hashObject(type, o.data) !== oid) bad.push(oid);
    }
    check(`${label}:${all.length} 個物件內容都和 oid 對得上`, !bad.length, bad.slice(0, 3).join(','));
    return repo;
  };
  const nfs = nodeFs(dir);
  let reads = 0, bytes = 0;
  const counting = { ...nfs, readRange: async (p, s, e) => { reads++; bytes += e - s; return nfs.readRange(p, s, e); } };
  const repo = await verify(counting, '只讀需要的部分(readRange)');
  const packSize = (await fs.readdir(path.join(dir, '.git/objects/pack'))).filter((f) => f.endsWith('.pack')).length;
  check('WASM 裡只有 idx:記憶體遠小於 pack', core.memoryBytes() < 64 << 20, core.memoryBytes());
  check('只用 readRange 讀 pack(沒有整個讀)', reads > 0 && packSize === 1, `${reads} 次 ${bytes} bytes`);
  const { readRange, ...noRange } = nfs; // eslint-disable-line no-unused-vars
  (await verify(noRange, '沒有 readRange 的 fs(整個檔讀進 JS)')).close();

  // git gc 換掉 pack:舊的 pack 檔不見了,讀物件時要重新看 pack 資料夾
  await write(dir, 'after.txt', 'after gc\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'after');
  const newOid = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'gc', '-q', '--prune=now');
  repo.objCache.clear();
  let ok = true;
  try { for (const [oid] of all.slice(0, 50)) await repo.readObject(oid); await repo.readCommit(newOid); } catch (e) { ok = e.message; }
  check('git gc 換掉 pack 之後照樣讀得到(新舊物件都是)', ok === true, ok);
  // 新加一個 pack(像 fetch 收到的):loose 物件打包成新的 pack
  await write(dir, 'fetched.txt', 'from fetch\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'fetched');
  const fetched = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'repack', '-q', '-d');
  check('新加的 pack 也讀得到', (await repo.readCommit(fetched)).message.trim() === 'fetched');
  check('pack 數和資料夾一致', repo.packs.length === (await fs.readdir(path.join(dir, '.git/objects/pack'))).filter((f) => f.endsWith('.idx')).length);
  repo.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

await packCases();
await statRefreshCases();
await partialCases();
{
  console.log('\n== 重新整理時只重新檢查變動過的路徑');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-watch-'));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  await watchStatusCases(dir, core, {
    write: (p, t) => write(dir, p, t),
    remove: (p) => fs.rm(path.join(dir, p), { recursive: true }),
    git: (...a) => git(dir, ...a),
  }, check);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
await scenario(false);
await scenario(true);
await edgeCases();
await attributesCases();
await conflictCases();
await mergeFileFuzz();
await opsCases();
await searchCases();
for (const extra of process.argv.slice(2)) {
  console.log(`\n== 既有 repo(唯讀): ${extra}`);
  await readOnlyChecks(extra, path.basename(extra), { full: false });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
