// 「搜尋整個歷史」的瀏覽器測試(Node Playwright):fast-import 建 20,000 個 commit,用本機資料夾模式(WASM 引擎)開啟。
// 打字只篩選已載入的 400 筆 → 按「搜尋整個歷史」/ Enter 找到最早的 commit,結果和 git 逐筆相同;
// 載入更多、停止 / 繼續、清空回到分支線;並印出瀏覽器裡搜完 20,000 個 commit 的時間。
// 資料夾選擇器無法自動化,所以把 repo 複製進瀏覽器的 OPFS,再從「最近開過」開啟(同 ui_recent_test.mjs)。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { searchFixture, expectedSearch } from './search_fixture.mjs';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
  console.log('略過:找不到 Node 的 playwright。安裝:npm i -D playwright && npx playwright install chromium');
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const N = 20000;
const PORT = 9050 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-search-ui-'));
const dir = path.join(root, 'big');
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).replace(/\n$/, '');
fs.mkdirSync(dir);
git('init', '-q', '-b', 'main');
git('config', 'core.autocrlf', 'false');
execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: searchFixture(N) });
git('reset', '-q', '--hard', 'main');
const total = +git('rev-list', '--count', 'HEAD');
const expect = (q) => expectedSearch((args) => git(...args), q, ['HEAD']);
const filesOf = (d) => {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(d, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p); else out.push({ p, b64: fs.readFileSync(path.join(d, p)).toString('base64') });
    }
  };
  walk('');
  return out;
};

const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore' });
const browser = await chromium.launch();
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
  await page.evaluate(async (files) => {
    const opfs = await navigator.storage.getDirectory();
    const big = await opfs.getDirectoryHandle('big', { create: true });
    for (const { p, b64 } of files) {
      const parts = p.split('/');
      let d = big;
      for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
      await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      await w.close();
    }
    const { rememberHandle } = await import('./fsa.js');
    await rememberHandle(big);
  }, filesOf(dir));
  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  await page.locator('#recent button', { hasText: 'big' }).first().click();
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length === 400", null, { timeout: 60000 });

  const oids = () => page.$$eval('#log .row[data-oid]', (rs) => rs.map((r) => r.dataset.oid));
  const status = () => page.innerText('#search-status');
  const waitStatus = (re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('search-status').innerText), re.source, { timeout: 60000 });

  // 1. 打字:只篩選已載入的 400 筆,底部有「搜尋整個歷史」
  const q = 'needle';
  const want = expect(q);
  // 記下第一筆結果出現時的進度列:邊找邊出現,不是等整個歷史找完才一次列出
  await page.evaluate(() => {
    const ob = new MutationObserver(() => {
      if (document.getElementById('search-status').hidden || !document.querySelector('#log .row[data-oid]')) return;
      window.firstRowStatus = document.getElementById('search-status').innerText;
      ob.disconnect();
    });
    window.watchFirstRow = () => ob.observe(document.getElementById('log'), { childList: true });
  });
  await page.fill('#log-filter', q);
  await page.waitForFunction("document.querySelector('.search-all-btn')");
  await page.evaluate(() => window.watchFirstRow());
  const loaded = await oids();
  check(`打字只篩選已載入的(${loaded.length} 筆,整個歷史有 ${want.length} 筆)`, loaded.length > 0 && loaded.length < want.length && eq(loaded, want.slice(0, loaded.length)), JSON.stringify([loaded.length, want.length]));
  check('打字時沒有搜尋進度列', await page.isHidden('#search-status'));

  // 2. 按「搜尋整個歷史」:結果和 git 逐筆相同、平鋪清單(沒有線圖)
  await page.click('.search-all-btn');
  await waitStatus(/搜尋完成/);
  const first = await page.evaluate(() => window.firstRowStatus);
  check('結果邊找邊出現:第一筆出現時還在搜尋中', /搜尋中/.test(first || ''), String(first));
  check(`按鈕:找到整個歷史的 ${want.length} 筆,和 git log -i -F --grep 逐筆相同`, eq(await oids(), want));
  check('結果是平鋪清單(沒有線圖)', (await page.locator('#log .row[data-oid] svg').count()) === 0);
  check(`進度列寫出看過全部 ${total.toLocaleString('en-US')} 個、找到 ${want.length} 筆`, (await status()).includes(total.toLocaleString('en-US')) && (await status()).includes(`找到 ${want.length} 筆`), await status());
  check('搜尋時不顯示「未提交的變更」那一列', await page.isHidden('#wip-row'));
  await page.screenshot({ path: path.join(here, 'screenshots', '10-search-history.png') });
  // 點最早的一筆:展開說明
  await page.locator(`#log .row[data-oid="${want.at(-1)}"]`).click();
  await page.waitForSelector('.row-detail');
  check('點搜尋結果:展開 commit 說明', (await page.innerText('.row-detail')).includes(want.at(-1)));

  // 3. 清空搜尋框:回到分支線
  await page.fill('#log-filter', '');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid] svg').length === 400");
  check('清空搜尋框:回到分支線(400 筆、有線圖)、進度列隱藏', (await oids()).length === 400 && await page.isHidden('#search-status'));

  // 4. Enter + 載入更多(作者搜尋,超過 400 筆)
  const qa = 'alice';
  const wantA = expect(qa);
  await page.fill('#log-filter', qa);
  await page.press('#log-filter', 'Enter');
  await page.waitForSelector('.search-more-btn', { timeout: 60000 });
  check(`Enter:先列出 400 筆(作者名字 / email 也比對;共 ${wantA.length} 筆)`, eq(await oids(), wantA.slice(0, 400)));
  await page.evaluate(() => { const t = document.getElementById('timeline'); t.scrollTop = t.scrollHeight; });
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length >= 800", null, { timeout: 60000 });
  const scrolled = await oids();
  check(`捲到底自動載入下一批結果,順序和 git 相同(${scrolled.length} 筆)`, scrolled.length >= 800 && eq(scrolled, wantA.slice(0, scrolled.length)));

  // 5. 停止:進度列一出現「停止」就按,停在中途;再按「繼續搜尋」搜到底
  await page.fill('#log-filter', 'nothing-matches-this');
  await page.evaluate(() => {
    const ob = new MutationObserver(() => {
      const b = document.querySelector('#search-status .search-stop');
      if (b && /已看過 [1-9]/.test(document.getElementById('search-status').innerText)) { ob.disconnect(); b.click(); }
    });
    ob.observe(document.getElementById('search-status'), { childList: true, subtree: true, characterData: true });
  });
  await page.press('#log-filter', 'Enter');
  await waitStatus(/已停止/);
  const stopped = await status();
  const scanned = +(stopped.match(/看過 ([\d,]+)/) || [, '0'])[1].replace(/,/g, '');
  check(`按停止:停在中途(看過 ${scanned.toLocaleString('en-US')} / ${total.toLocaleString('en-US')})`, scanned > 0 && scanned < total, stopped);
  check('停止後有「繼續搜尋」,畫面可以操作', await page.isVisible('#search-status .search-resume') && await page.isEnabled('#log-filter'));
  await page.click('#search-status .search-resume');
  await waitStatus(/搜尋完成/);
  check('繼續搜尋:從停下的地方搜到底,找不到時說明', (await status()).includes(`全部 ${total.toLocaleString('en-US')} 個`) && (await page.innerText('#log')).includes('都找不到'), await status());

  // 6. 「清除搜尋」按鈕:清空搜尋框、回到分支線
  await page.click('#search-status .search-clear');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid] svg').length === 400");
  check('「清除搜尋」:搜尋框清空、回到分支線', (await page.inputValue('#log-filter')) === '' && await page.isHidden('#search-status'));

  // 7. 計時:瀏覽器裡搜完 20,000 個 commit(找不到 → 每個都看過)
  const ms = [];
  for (let i = 0; i < 3; i++) {
    await page.fill('#log-filter', `zz-none-${i}`);
    ms.push(await page.evaluate(() => new Promise((res) => {
      const el = document.getElementById('search-status');
      const t0 = performance.now();
      const ob = new MutationObserver(() => { if (el.innerText.includes('搜尋完成')) { ob.disconnect(); res(Math.round(performance.now() - t0)); } });
      ob.observe(el, { childList: true, subtree: true, characterData: true });
      document.getElementById('log-filter').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })));
  }
  console.log(`  ⏱ 瀏覽器(Chromium)搜完 ${total.toLocaleString('en-US')} 個 commit:${ms.join(' / ')} ms`);
  check('搜完 20,000 個 commit 在 10 秒內', Math.max(...ms) < 10000, JSON.stringify(ms));
  check('進度列沒有多餘的文字(例如 false)', !/false|undefined/.test(await status()), await status());
  check('沒有頁面錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
