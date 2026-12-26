// 逐行還原測試:diff 裡挑幾行改回舊的,檔案內容要剛好只差那幾行;未暫存(寫工作檔)和已暫存(只改暫存區)都測,
// 用真正的 git 讀出結果比對。也測 CRLF、檔尾沒有換行、單獨的 \r,以及經過 UndoLog 復原後一模一樣。
// 用法: node tests/linerev_test.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../web/wasm.js';
import { Repo } from '../web/git.js';
import { UndoLog } from '../web/undo.js';
import { rebuild, splitLines, allLineIds } from '../web/linerev.js';
import { nodeFs } from './nodefs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await loadCore(await fs.readFile(path.join(here, '../web/webgit_core.wasm')));
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: ENV }).replace(/\r?\n$/, '');
const enc = (s) => new TextEncoder().encode(s);
const dec = (u) => new TextDecoder().decode(u);
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-linerev-'));

// ---------------------------------------------------------------- 純函式
console.log('重建內容');
{
  const old = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n';
  const neu = 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\n'.replace('e\n', ''); // 改 b、刪 e、加 k
  const d = core.diff(enc(old), enc(neu), 3);
  const ids = allLineIds(d.hunks);
  check('找得到 4 個可還原的行(刪 b、加 B、刪 e、加 k)', ids.join(' ') === 'o2 n2 o5 n10', ids.join(' '));
  const R = (set) => dec(rebuild(enc(old), enc(neu), d.hunks, new Set(set)));
  check('什麼都不還原 = 新版', R([]) === neu);
  check('全部還原 = 舊版', R(ids) === old);
  check('只還原刪掉的 e:e 放回原位,其他照新版', R(['o5']) === 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\n', JSON.stringify(R(['o5'])));
  check('只還原新增的 k:k 拿掉', R(['n10']) === 'a\nB\nc\nd\nf\ng\nh\ni\nj\n');
  check('改過的一行(刪 b + 加 B)一起還原 = b', R(['o2', 'n2']) === 'a\nb\nc\nd\nf\ng\nh\ni\nj\nk\n');
  check('只還原刪除的 b:舊行和新行都在', R(['o2']) === 'a\nb\nB\nc\nd\nf\ng\nh\ni\nj\nk\n');

  // 每一種組合:結果和舊版比,剩下的改動剛好是沒還原的那幾行
  let ok = 0, all = 0;
  for (let m = 0; m < 1 << ids.length; m++) {
    const set = ids.filter((_, i) => m & (1 << i));
    const out = R(set);
    const dd = core.diff(enc(old), enc(out), 3);
    all++;
    if (dd.added === ids.filter((x) => x[0] === 'n' && !set.includes(x)).length && dd.removed === ids.filter((x) => x[0] === 'o' && !set.includes(x)).length) ok++;
  }
  check(`所有 ${all} 種組合:剩下的改動剛好是沒還原的行`, ok === all, `${ok}/${all}`);

  // 檔尾沒有換行:舊版最後一行沒有換行,放回中間時要補上
  const o2 = 'x\ny', n2 = 'x\ny\nz\n';
  const d2 = core.diff(enc(o2), enc(n2), 3);
  const R2 = (s) => dec(rebuild(enc(o2), enc(n2), d2.hunks, new Set(s)));
  check('檔尾沒有換行:全部還原 = 舊版(仍然沒有換行)', R2(allLineIds(d2.hunks)) === o2, JSON.stringify(R2(allLineIds(d2.hunks))));
  check('檔尾沒有換行:只放回舊的 y,不會和下一行黏在一起', R2(['o2']) === 'x\ny\ny\nz\n', JSON.stringify(R2(['o2'])));
  check('單獨的 \\r 也算換行(和 diff 的行號一致)', splitLines(enc('a\rb\r\nc')).length === 3);

  // 工作檔是 CRLF:新行保留原本的行尾,放回來的舊行改成 CRLF
  const o3 = 'one\ntwo\nthree\n', n3raw = 'one\r\nTWO\r\nthree\r\nfour\r\n';
  const d3 = core.diff(enc(o3), enc(n3raw.replace(/\r\n/g, '\n')), 3);
  const out3 = dec(rebuild(enc(o3), enc(n3raw), d3.hunks, new Set(['o2', 'n2']), { crlf: true }));
  check('CRLF:還原改過的一行後整個檔案仍然都是 CRLF', out3 === 'one\r\ntwo\r\nthree\r\nfour\r\n', JSON.stringify(out3));
}

// ---------------------------------------------------------------- 搭配真正的 git
async function fresh(autocrlf = 'false') {
  const dir = await fs.mkdtemp(path.join(root, 'r'));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', autocrlf);
  await fs.writeFile(path.join(dir, 'app.js'), 'const a = 1;\nconst b = 2;\nconst c = 3;\nfunction f() {\n  return a + b;\n}\n');
  await fs.writeFile(path.join(dir, 'other.txt'), 'keep\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'c1');
  const repo = await Repo.open(nodeFs(dir), core, { autocrlf });
  repo.author = { name: 'T', email: 't@x' };
  return { dir, repo, log: new UndoLog(repo) };
}
const state = async (dir) => ({ index: git(dir, 'ls-files', '-s'), status: git(dir, 'status', '--porcelain', '-uall'), file: await fs.readFile(path.join(dir, 'app.js'), 'latin1').catch(() => '<missing>') });
const NEW = 'const a = 1;\nconst b = 20;\nconst c = 3;\nconst d = 4;\nfunction f() {\n  return a + b + d;\n}\n';

console.log('\n未暫存的修改(寫回工作檔)');
{
  const { dir, repo, log } = await fresh();
  await fs.writeFile(path.join(dir, 'app.js'), NEW);
  const a = await repo.blobBytes(git(dir, 'rev-parse', ':app.js'));
  const b = enc(NEW);
  const d = core.diff(a, b, 3);
  const before = await state(dir);
  // 還原「新增的 const d = 4;」那一行
  const id = 'n' + d.hunks[0].lines.find((l) => l[1] === 'const d = 4;')[3];
  await log.record('還原 app.js 的 1 行', { paths: ['app.js'] }, () => repo.fs.write('app.js', rebuild(a, b, d.hunks, new Set([id]))));
  const diff = git(dir, 'diff', '-U0', '--no-color', 'app.js');
  check('git diff 裡沒有 const d = 4; 了', !/^\+const d = 4;/m.test(diff), diff);
  check('其他改動還在(b = 20、return a + b + d)', /^\+const b = 20;/m.test(diff) && /^\+ {2}return a \+ b \+ d;/m.test(diff), diff);
  check('暫存區沒有被動到', (await state(dir)).index === before.index);
  await log.undo();
  const after = await state(dir);
  check('頂端「復原」之後檔案、暫存區一模一樣', JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }));
}

console.log('\n已暫存的修改(只改暫存區,工作檔不動)');
{
  const { dir, repo, log } = await fresh();
  await fs.writeFile(path.join(dir, 'app.js'), NEW);
  git(dir, 'add', 'app.js');
  const a = await repo.blobBytes(git(dir, 'rev-parse', 'HEAD:app.js'));
  const b = await repo.blobBytes(git(dir, 'rev-parse', ':app.js'));
  const d = core.diff(a, b, 3);
  const before = await state(dir);
  const del = d.hunks[0].lines.find((l) => l[1] === 'const b = 2;'), add = d.hunks[0].lines.find((l) => l[1] === 'const b = 20;');
  await log.record('還原 app.js 的 1 行', { paths: ['app.js'] }, () => repo.setIndexBlob('app.js', rebuild(a, b, d.hunks, new Set(['o' + del[2], 'n' + add[3]]))));
  const cached = git(dir, 'diff', '--cached', '-U0', '--no-color');
  check('git diff --cached:b = 20 那一行不在暫存區了', !/const b = 20;/.test(cached) && /^\+const d = 4;/m.test(cached), cached);
  check('git diff:工作檔裡的 b = 20 變成未暫存的修改', /^-const b = 2;\n\+const b = 20;/m.test(git(dir, 'diff', '-U0', '--no-color')), git(dir, 'diff', '-U0', '--no-color'));
  check('工作檔沒有被動到', (await state(dir)).file === before.file);
  check('git fsck 沒有問題', (() => { try { git(dir, 'fsck', '--strict', '--no-progress'); return true; } catch { return false; } })());
  await log.undo();
  const after = await state(dir);
  check('頂端「復原」之後暫存區、工作檔一模一樣', JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }));

  // 新檔案全部還原:等於取消暫存
  await fs.writeFile(path.join(dir, 'new.txt'), 'n1\nn2\n');
  git(dir, 'add', 'new.txt');
  await repo.setIndexBlob('new.txt', null);
  check('新檔案全部還原:從暫存區拿掉,檔案還在', git(dir, 'status', '--porcelain', '-uall', 'new.txt') === '?? new.txt');
}

console.log('\nCRLF 的工作檔(core.autocrlf = true)');
{
  const { dir, repo, log } = await fresh('true');
  git(dir, 'rm', '-q', '--cached', 'app.js'); git(dir, 'commit', '-qm', 'rm');
  await fs.writeFile(path.join(dir, 'app.js'), 'one\r\ntwo\r\nthree\r\n'); git(dir, 'add', 'app.js'); git(dir, 'commit', '-qm', 'crlf');
  await fs.writeFile(path.join(dir, 'app.js'), 'one\r\nTWO\r\nthree\r\nfour\r\n');
  const raw = await fs.readFile(path.join(dir, 'app.js'));
  const a = await repo.blobBytes(git(dir, 'rev-parse', ':app.js'));
  check('暫存區裡是 LF', !a.includes(13));
  const norm = enc(dec(raw).replace(/\r\n/g, '\n'));
  const d = core.diff(a, norm, 3);
  const before = await state(dir);
  await log.record('還原 app.js 的 1 行', { paths: ['app.js'] }, () => repo.fs.write('app.js', rebuild(a, new Uint8Array(raw), d.hunks, new Set(['o2', 'n2']), { crlf: true })));
  const now = await fs.readFile(path.join(dir, 'app.js'), 'latin1');
  check('寫回去的檔案每一行都還是 CRLF', now === 'one\r\ntwo\r\nthree\r\nfour\r\n', JSON.stringify(now));
  check('git diff 只剩新增的 four', git(dir, 'diff', '-U0', '--no-color', 'app.js').split('\n').filter((l) => /^[+-][^+-]/.test(l)).join('|') === '+four', git(dir, 'diff', '-U0', 'app.js'));
  await log.undo();
  check('復原之後一模一樣(包括 CRLF)', JSON.stringify(await state(dir)) === JSON.stringify(before));
}

await fs.rm(root, { recursive: true, force: true });
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
