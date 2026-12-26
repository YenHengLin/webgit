// 在這裡開始用 git(Repo.init = git init):建出來的 .git 要讓真正的 git 認得,WebGit 也能接著 commit。
// 用法: node tests/init_test.mjs
import { execFileSync } from 'node:child_process';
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
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'webgit-init-'));
const dir = path.join(root, '我的 專案');
await fs.mkdir(path.join(dir, 'src'), { recursive: true });
await fs.writeFile(path.join(dir, 'README.md'), '# hi\n');
await fs.writeFile(path.join(dir, 'src/app.js'), 'console.log(1);\n');
const before = await fs.readFile(path.join(dir, 'src/app.js'), 'utf8');

await Repo.init(nodeFs(dir));
check('git 認得:目前分支是 main(還沒有 commit)', git(dir, 'symbolic-ref', 'HEAD') === 'refs/heads/main');
check('git 認得:兩個檔案都是未追蹤的新檔案', git(dir, 'status', '--porcelain', '-uall') === '?? README.md\n?? src/app.js', git(dir, 'status', '--porcelain', '-uall'));
check('檔案沒有被動到', (await fs.readFile(path.join(dir, 'src/app.js'), 'utf8')) === before);
check('core.filemode = false(瀏覽器不能設定執行權限)', git(dir, 'config', 'core.filemode') === 'false');

const repo = await Repo.open(nodeFs(dir), core, { autocrlf: 'false' });
repo.author = { name: 'T', email: 't@x' };
const st = await repo.status();
check('WebGit 開得起來:看到 2 個新檔案、還沒有 commit', st.untracked.length === 2 && !st.head.oid, JSON.stringify(st.untracked));
await repo.stage(st.untracked);
await repo.commit('第一個 commit');
check('WebGit 接著 commit:git log 看得到', git(dir, 'log', '--format=%s') === '第一個 commit' && git(dir, 'status', '--porcelain') === '');
check('git fsck 沒有問題', (() => { try { git(dir, 'fsck', '--strict', '--no-progress'); return true; } catch { return false; } })());
let err = '';
try { await Repo.init(nodeFs(dir)); } catch (e) { err = e.message; }
check('已經是 git 專案:不會再 init 一次', /已經是 git 專案/.test(err), err);

await fs.rm(root, { recursive: true, force: true });
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
