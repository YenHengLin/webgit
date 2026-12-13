// 本機資料夾模式(File System Access 以橋接 fs 模擬)的 Fetch / Pull / Push 瀏覽器測試:
// 第一次按同步會問路徑 → 填錯被擋、填對後經 serve.py 的本機 git 執行 → 用 git CLI 驗證。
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
const PORT = 8940 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const sh = (cmd) => execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const G = (d, a) => sh(`cd '${d}' && ${ENV} git ${a} 2>&1`);
const commit = (d, f, t, m) => { sh(`printf '${t}\\n' > '${d}/${f}'`); G(d, `add '${f}'`); G(d, `commit -qm '${m}'`); };

// 暫存資料夾由 Node 建立,路徑用 / 分隔:Git Bash 的 sh 和 Node 都看得懂(Windows 上 /tmp 兩邊不是同一個地方)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-uilsync-')).replace(/\\/g, '/');
const bare = `${root}/server.git`, me = `${root}/me`, peer = `${root}/peer`, other = `${root}/other`;
sh(`git init -q --bare -b main '${bare}' && git clone -q '${bare}' '${peer}' 2>/dev/null`);
G(peer, 'config user.name P'); G(peer, 'config user.email p@x');
commit(peer, 'a.txt', 'a', 'base'); G(peer, 'push -q -u origin main');
sh(`git clone -q '${bare}' '${me}' 2>/dev/null && git clone -q '${bare}' '${other}' 2>/dev/null`);
G(me, 'config user.name M'); G(me, 'config user.email m@x');
commit(other, 'x.txt', 'x', 'other only');
// 同名但不是同一個專案(commit 不同)的資料夾:自動尋找時不能被選上
sh(`mkdir -p '${root}/decoy' && git clone -q '${other}' '${root}/decoy/me' 2>/dev/null`);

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
    return window.webgit.openWithFs(window.bridgeFs, 'me');
  });
  await page.waitForSelector('#app:not([hidden])');
  const seq = () => page.evaluate('window.webgit.state.opSeq || 0');
  let last = 0;
  const settle = async () => { await page.waitForFunction(`(window.webgit.state.opSeq || 0) > ${last}`, null, { timeout: 30000 }); last = await seq(); await page.waitForTimeout(150); };
  const badge = async () => (await page.textContent('#sync-badge')).trim();
  const answer = async (p) => { await page.waitForSelector('#dlg-op[open]'); await page.fill('#op-input', p); await page.click('#op-ok'); };

  check('本機資料夾 + serve.py:顯示 Fetch / Pull / Push', await page.isVisible('#btn-fetch') && await page.isVisible('#btn-push'));
  check('還沒設定路徑:不顯示 ahead/behind 標記', !(await page.isVisible('#sync-badge')));

  commit(me, 'm1.txt', 'm1', 'mine 1');
  await page.click('#btn-push');
  await page.waitForSelector('#dlg-op[open]');
  const filled = await page.inputValue('#op-input');
  check('第一次同步:自動找到這個資料夾的路徑並填好(同名但 commit 不同的不算)', path.resolve(filled) === path.resolve(me) && (await page.innerText('#op-ok')) === '使用這個路徑', JSON.stringify([filled, await page.innerText('#op-body')]));
  await answer(other); // 錯的路徑(commit 不同)
  await page.waitForFunction("document.querySelector('#op-body').textContent.includes('不是同一個')");
  check('路徑指到別的專案:被擋並說明,對話框仍開著', await page.isVisible('#dlg-op'));
  await page.fill('#op-input', me); await page.click('#op-ok');
  await settle();
  check('填對路徑後 Push 成功:遠端收到', G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'));
  check('出現 ahead/behind 標記 ↑0 ↓0', (await badge()) === '↑0 ↓0', await badge());

  G(peer, 'pull -q --no-rebase'); commit(peer, 'p1.txt', 'p1', 'peer 1'); G(peer, 'push -q');
  await page.click('#btn-fetch'); await settle();
  check('Fetch:↓1', (await badge()) === '↑0 ↓1', await badge());
  await page.click('#btn-pull'); await settle();
  check('Pull:快轉、工作目錄有新檔案', fs.existsSync(`${me}/p1.txt`) && (await badge()) === '↑0 ↓0', await badge());
  check('Pull 後 git status 乾淨、fsck 通過', G(me, 'status --porcelain') === '' && !/error|fatal/i.test(G(me, 'fsck')));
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
