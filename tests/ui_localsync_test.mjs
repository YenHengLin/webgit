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
    return window.webgit.openWithFs(window.bridgeFs, 'me');
  });
  await page.waitForSelector('#app:not([hidden])');
  };
  await openPage();
  const seq = () => page.evaluate('window.webgit.state.opSeq || 0');
  let last = 0;
  const settle = async () => { await page.waitForFunction(`(window.webgit.state.opSeq || 0) > ${last}`, null, { timeout: 30000 }); last = await seq(); await page.waitForTimeout(150); };
  const badge = async () => (await page.textContent('#sync-badge')).trim();
  const syncMenu = async (label) => { await page.click('#btn-sync-more'); await page.locator('#menu .menu-item', { hasText: label }).click(); };
  const answer = async (p) => { await page.waitForSelector('#dlg-op[open]'); await page.fill('#op-input', p); await page.click('#op-ok'); };

  check('本機資料夾 + serve.py:顯示「同步」按鈕', await page.isVisible('#btn-sync') && await page.isVisible('#btn-sync-more'));
  check('還沒設定路徑:不顯示 ahead/behind 標記', !(await page.isVisible('#sync-badge')));

  commit(me, 'm1.txt', 'm1', 'mine 1');
  await syncMenu('Push');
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

  console.log('== Fetch 選分支');
  // 遠端有很多分支(像 Gitea 上大家的分支都推到同一個 repo):me 之前抓過 feat-a / feat-b / old,本機有 feat-a
  G(peer, 'pull -q --no-rebase');
  for (const b of ['feat-a', 'feat-b', 'old']) { G(peer, `branch ${b}`); G(peer, `push -q origin ${b}`); }
  G(me, 'fetch -q origin'); G(me, 'branch -q feat-a origin/feat-a');
  commit(peer, 'p1.txt', 'p1', 'peer 1'); G(peer, 'push -q');
  G(peer, 'checkout -q feat-b'); commit(peer, 'fb.txt', 'fb', 'feat-b 2'); G(peer, 'push -q origin feat-b'); G(peer, 'checkout -q main');
  G(peer, 'branch feat-c'); G(peer, 'push -q origin feat-c'); G(peer, 'push -q origin --delete old');
  const ro = (b) => { try { return G(me, `rev-parse -q --verify refs/remotes/origin/${b}`); } catch { return ''; } };
  const featB = ro('feat-b');
  const rows = () => page.$$eval('#fetch-list li[data-name]', (ls) => ls.map((l) => ({ name: l.dataset.name, on: l.querySelector('input').checked, dis: l.querySelector('input').disabled, cls: l.className, text: l.textContent })));
  await syncMenu('Fetch');
  await page.waitForSelector('#dlg-fetch[open]');
  let rs = await rows();
  check('按 Fetch 先列出本機記得的分支(不連網,還看不到新的 feat-c)', rs.map((r) => r.name).sort().join(',') === 'feat-a,feat-b,main,old', JSON.stringify(rs));
  check('本機有的(main、feat-a)預設勾起來,其他沒勾', rs.filter((r) => r.on).map((r) => r.name).sort().join(',') === 'feat-a,main', JSON.stringify(rs));
  check('upstream 排第一個並標示', rs[0].name === 'main' && /upstream/.test(rs[0].text), rs[0].text);
  check('按鈕寫出要抓幾個', (await page.innerText('#fetch-ok')).includes('(2)'), await page.innerText('#fetch-ok'));
  await page.click('#fetch-refresh');
  await page.waitForSelector('#fetch-list li[data-name="feat-c"]');
  rs = await rows();
  const byName = Object.fromEntries(rs.map((r) => [r.name, r]));
  check('按「重新整理」:遠端新的分支出現並標「新」、預設不勾', /新/.test(byName['feat-c'].text) && !byName['feat-c'].on, JSON.stringify(byName['feat-c']));
  check('遠端已刪的分支標「遠端已刪除」、不能勾', byName.old.cls.includes('gone') && byName.old.dis && !byName.old.on, JSON.stringify(byName.old));
  check('重新整理不會抓任何東西', ro('feat-c') === '' && ro('feat-b') === featB);
  await page.fill('#fetch-filter', 'feat');
  check('篩選分支', (await rows()).map((r) => r.name).sort().join(',') === 'feat-a,feat-b,feat-c');
  await page.fill('#fetch-filter', '');
  await page.check('#fetch-list li[data-name="feat-c"] input');
  fs.mkdirSync(path.join(here, 'screenshots'), { recursive: true });
  await page.locator('#dlg-fetch').screenshot({ path: path.join(here, 'screenshots', '12-fetch-branches.png') });
  check('勾選後數字更新', (await page.innerText('#fetch-ok')).includes('(3)'), await page.innerText('#fetch-ok'));
  await page.click('#fetch-ok'); await settle();
  check('只抓勾選的:main 有新 commit(↓1)、feat-c 抓進來', (await badge()) === '↑0 ↓1' && ro('feat-c') === G(bare, 'rev-parse feat-c'), await badge());
  check('沒勾的 feat-b 沒有更新', ro('feat-b') === featB);
  check('遠端已刪的 old 從本機移除', ro('old') === '');
  const toast = await page.textContent('#toast');
  check('完成訊息寫出抓了幾個分支、移除了哪些', /3 個分支/.test(toast) && /old/.test(toast), toast);
  check('選擇記在這個 repo', (await page.evaluate("localStorage.getItem('webgit.fetchsel.me')")) === JSON.stringify(['main', 'feat-a', 'feat-c']), await page.evaluate("localStorage.getItem('webgit.fetchsel.me')"));

  await page.reload(); await openPage(); last = await seq();
  await syncMenu('Fetch');
  await page.waitForSelector('#dlg-fetch[open]');
  rs = await rows();
  check('重新打開這個 repo:沿用上次勾的分支', rs.filter((r) => r.on).map((r) => r.name).sort().join(',') === 'feat-a,feat-c,main', JSON.stringify(rs));
  await page.keyboard.press('Escape');
  check('按 Esc 取消:什麼都不抓', !(await page.isVisible('#dlg-fetch')) && ro('feat-b') === featB);
  await syncMenu('Fetch');
  await page.waitForSelector('#dlg-fetch[open]');
  await page.click('#fetch-everything'); await settle();
  check('「全部抓取」:沒勾的 feat-b 也更新了', ro('feat-b') === G(bare, 'rev-parse feat-b'));
  check('「全部抓取」不改記住的選擇', (await page.evaluate("localStorage.getItem('webgit.fetchsel.me')")) === JSON.stringify(['main', 'feat-a', 'feat-c']));
  await syncMenu('Pull'); await settle();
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
