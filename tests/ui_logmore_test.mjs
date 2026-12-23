// 歷史「載入更多」的瀏覽器測試(Node Playwright):450 個 commit,先顯示 400,按鈕後顯示全部。
// 用 SSH 遠端的 local 模式開啟(Windows 走 WSL,WEBGIT_WSL=發行版名稱,比照 ui_sync_test.mjs)。
import { execFileSync, spawn } from 'node:child_process';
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
const native = process.platform !== 'win32' && !process.env.WEBGIT_WSL;
const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
const sh = (cmd) => (native
  ? execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
  : execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' } })).replace(/\n$/, '');
const root = sh('mktemp -d /tmp/webgit-logmore-XXXXXX');
const repo = `${root}/r`;
sh(`git init -q -b main '${repo}'`);
// 用 fast-import 快速建立 450 個 commit
let s;
s = ''; for (let i = 1; i <= 450; i++) s += `commit refs/heads/main\nmark :${i}\ncommitter T <t@x> ${1700000000 + i} +0000\ndata 5\nc${String(i).padStart(3, '0')}\n${i > 1 ? 'from :' + (i - 1) + '\n' : ''}M 100644 inline f.txt\ndata 2\n${i % 10}\n\n`;
execFileSync(native ? 'sh' : 'wsl', native ? ['-c', `cd '${repo}' && git fast-import --quiet`] : ['-d', distro, '-e', 'sh', '-c', `cd '${repo}' && git fast-import --quiet`], { input: s, env: { ...process.env, WSLENV: '' } });
sh(`cd '${repo}' && git reset -q --hard main`);

const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { env: { ...process.env, WEBGIT_SSH_CMD: native ? 'local' : JSON.stringify(['wsl', '-d', distro, '-e']), PYTHONIOENCODING: 'utf-8' }, stdio: 'ignore' });
const browser = await chromium.launch();
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("!document.querySelector('#ssh-target').disabled");
  await page.click('#ssh-box summary'); // SSH 預設收起來
  await page.fill('#ssh-target', `${native ? 'local' : 'wsl'}:${repo}`);
  await page.click('#btn-ssh');
  await page.waitForSelector('#repo-info:not([hidden])');
  await page.waitForSelector('#log .row', { timeout: 30000 });
  const rows = () => page.locator('#log .row[data-oid]').count();
  check('一開始顯示 400 筆', (await rows()) === 400, String(await rows()));
  check('底部有「載入更多」(捲到底會自動載入)', (await page.locator('.log-more-btn').count()) === 1);
  // 捲到底:自動載入下一批,不用按按鈕
  await page.evaluate(() => { const t = document.getElementById('timeline'); t.scrollTop = t.scrollHeight; });
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length === 450", null, { timeout: 30000 });
  check('捲到底自動顯示全部 450 筆', (await rows()) === 450);
  check('載入後捲動位置沒有跳回最上面', (await page.evaluate(() => document.getElementById('timeline').scrollTop)) > 1000);
  check('全部載入後沒有「載入更多」', (await page.locator('.log-more-btn').count()) === 0);
  // SSH 遠端的「搜尋整個歷史」:在遠端用 git log 搜(c001 ~ c009 是最早的 9 個)
  await page.fill('#log-filter', 'c00');
  await page.press('#log-filter', 'Enter');
  await page.waitForFunction("/搜尋完成/.test(document.getElementById('search-status').innerText)", null, { timeout: 30000 });
  const found = await page.$$eval('#log .row[data-oid] .msg', (rs) => rs.map((r) => r.textContent));
  check('遠端搜尋整個歷史:找到最早的 c009 ~ c001(新到舊)', JSON.stringify(found) === JSON.stringify(['c009', 'c008', 'c007', 'c006', 'c005', 'c004', 'c003', 'c002', 'c001']), JSON.stringify(found));
  check('遠端搜尋:進度列寫出 commit 總數', (await page.innerText('#search-status')).includes('全部 450 個'), await page.innerText('#search-status'));
  await page.click('#search-status .search-clear');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid] svg').length > 0");
  check('遠端搜尋:清除後回到分支線', await page.isHidden('#search-status'));
  check('頁面沒有 JS 錯誤', errors.length === 0, errors.join('|'));
} finally { await browser.close(); srv.kill(); sh(`rm -rf '${root}'`); }
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
