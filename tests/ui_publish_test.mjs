// 下一步按鈕 + 發布到遠端(本機資料夾 + serve.py):新專案 → 「Commit N 個檔案」→「發布到遠端…」貼網址 →「已同步」→ 再 commit →「推送 1 個 commit」。
// 用 git CLI 驗證遠端真的收到。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
  console.log('略過:找不到 Node 的 playwright。安裝:npm i -D playwright && npx playwright install chromium');
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8990 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const sh = (cmd) => execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const G = (d, a) => sh(`cd '${d}' && ${ENV} git ${a} 2>&1`);
const commit = (d, f, t, m) => { sh(`printf '${t}\\n' > '${d}/${f}'`); G(d, `add '${f}'`); G(d, `commit -qm '${m}'`); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-publish-')).replace(/\\/g, '/');
const bare = `${root}/server.git`, me = `${root}/proj`;
sh(`git init -q --bare -b main '${bare}'`);
sh(`git init -q -b main '${me}'`);
G(me, 'config user.name M'); G(me, 'config user.email m@x'); G(me, 'config core.autocrlf false');
sh(`printf 'hello\\n' > '${me}/a.txt'`);

const abs = (p) => (p ? path.join(me, p) : me);
const srv = spawn(process.platform === 'win32' ? 'python' : 'python3',[path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore', env: { ...process.env, WEBGIT_FIND_ROOTS: root } });
const browser = await chromium.launch();
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.exposeFunction('n_read', (p) => { try { return fs.readFileSync(abs(p)).toString('base64'); } catch { return null; } });
  await page.exposeFunction('n_write', (p, d) => { fs.mkdirSync(path.dirname(abs(p)), { recursive: true }); fs.writeFileSync(abs(p), Buffer.from(d, 'base64')); });
  await page.exposeFunction('n_remove', (p) => fs.rmSync(abs(p), { recursive: true }));
  await page.exposeFunction('n_list', (p) => { try { return fs.readdirSync(abs(p), { withFileTypes: true }).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' })); } catch { return []; } });
  await page.exposeFunction('n_stat', (p) => { try { const s = fs.statSync(abs(p)); return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null; } catch { return null; } });
  const openPage = async () => {
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
  await page.evaluate(() => {
    const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
    const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    window.bridgeFs = {
      read: async (p) => { const r = await window.n_read(p); return r === null ? null : unb64(r); },
      write: async (p, d) => window.n_write(p, b64(d)), remove: async (p) => window.n_remove(p),
      list: async (p) => window.n_list(p), stat: async (p) => window.n_stat(p),
    };
    return window.webgit.openWithFs(window.bridgeFs, 'proj');
  });
  await page.waitForSelector('#app:not([hidden])');
  };
  await openPage();
  const seq = () => page.evaluate('window.webgit.state.opSeq || 0');
  let last = 0;
  const settle = async () => { await page.waitForFunction(`(window.webgit.state.opSeq || 0) > ${last}`, null, { timeout: 30000 }); last = await seq(); await page.waitForTimeout(150); };
  const idle = () => page.waitForFunction("document.getElementById('busy').hidden");
  const label = () => page.innerText('#btn-sync .sync-label');
  let clicks = 0;
  const click = async (sel) => { clicks++; await page.click(sel); };

  console.log('== 新專案到第一次推送');
  await idle();
  check('新專案(還沒有 commit)有一個新檔案:主要按鈕是「Commit 1 個檔案」', (await label()) === 'Commit 1 個檔案', await label());
  await click('#btn-sync');
  await page.fill('#commit-msg', '第一個 commit');
  await click('#btn-sync');
  await page.waitForFunction(() => document.querySelector('#btn-sync .sync-label').textContent === '發布到遠端…'); await idle();
  check('commit 完:按鈕換成「發布到遠端…」', G(me, 'log -1 --format=%s') === '第一個 commit');
  last = await seq();
  await page.click('#btn-sync'); // 先試一次不正確的網址(不算進按鍵數)
  await page.waitForSelector('#dlg-op[open]');
  check('發布:問遠端網址', (await page.innerText('#op-title')) === '發布到遠端' && (await page.innerText('#op-ok')) === '加上並推送');
  await page.fill('#op-input', '--upload-pack=evil');
  await page.click('#op-ok');
  await page.waitForFunction(() => document.getElementById('toast').textContent.includes('請貼上遠端儲存庫的網址'));
  check('網址以 - 開頭:擋下來,不會當成 git 的選項', !G(me, 'remote').trim());
  await click('#btn-sync');
  await page.waitForSelector('#dlg-op[open]');
  await page.fill('#op-input', bare);
  await click('#op-ok');
  await page.waitForFunction(() => document.getElementById('op-title').textContent.includes('路徑') && document.getElementById('dlg-op').open);
  const filled = await page.inputValue('#op-input');
  check('第一次推送:自動找到這個資料夾的路徑', path.resolve(filled) === path.resolve(me), filled);
  await click('#op-ok');
  await settle();
  check('發布完成:遠端收到 main,而且設好 upstream', G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD') && G(me, 'rev-parse --abbrev-ref main@{u}') === 'origin/main');
  check('發布完成:按鈕變成灰色的「已同步」', (await label()) === '已同步' && (await page.getAttribute('#btn-sync', 'class')).includes('synced'), await label());
  const firstPush = clicks;
  check(`從有檔案的新專案到第一次推送:${firstPush} 下(Commit、帶到訊息框後再按、發布、加上並推送、確認路徑)`, firstPush === 5, String(firstPush));

  console.log('== 之後的推送');
  sh(`printf 'b\\n' > '${me}/b.txt'`); G(me, 'add b.txt'); G(me, "commit -qm 'second'");
  await page.click('#btn-refresh'); await idle();
  check('命令列又 commit 一次:按鈕是「推送 1 個 commit」', (await label()) === '推送 1 個 commit', await label());
  last = await seq();
  await page.click('#btn-sync'); await settle();
  check('按一下:推上去,回到「已同步」', G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD') && (await label()) === '已同步', await label());
  check('沒有頁面錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  // Windows 關掉 python 不會連帶關掉它開的 sh(sh 的工作目錄在 root 裡,會擋住刪除),整棵程序樹一起關
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
