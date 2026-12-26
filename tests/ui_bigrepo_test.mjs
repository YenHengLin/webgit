// 大專案的瀏覽器測試(Node Playwright):
// 1. 分支 / tag 非常多(Gitea 上常見):打得開、不會 Maximum call stack size exceeded、清單和每列的標籤有上限
// 2. pack 很大:只讀需要的部分,WASM 記憶體不會跟著 pack 變大;看過大檔案後換看別的 commit,記憶體會還回去
// 3. 選到沒有 .git 的資料夾(專案裡的子資料夾、放很多專案的上層):說明原因,列出底下的專案讓使用者點
// repo 由 Node 產生,透過 HTTP(支援 Range)提供給頁面,見 bigrepo_helper.mjs。
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { serveFolder, PAGE_FS } from './bigrepo_helper.mjs';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
  console.log('略過:找不到 Node 的 playwright。安裝:npm i -D playwright && npx playwright install chromium');
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 9500 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: ENV, maxBuffer: 1 << 28 }).replace(/\n$/, '');
const MB = 1 << 20;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-big-'));

// 1. 15 萬個分支 + 2 萬個 tag,全部指向同一個 commit(packed-refs)
const refsDir = path.join(root, 'manyrefs');
fs.mkdirSync(refsDir);
git(refsDir, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(refsDir, 'a.txt'), 'a\n');
git(refsDir, 'add', '-A'); git(refsDir, 'commit', '-qm', 'base');
const base = git(refsDir, 'rev-parse', 'HEAD');
const N_BRANCH = 150000, N_TAG = 20000;
const names = [];
for (let i = 0; i < N_BRANCH; i++) names.push(`refs/heads/feature/b${String(i).padStart(6, '0')}`);
for (let i = 0; i < N_TAG; i++) names.push(`refs/tags/v${String(i).padStart(6, '0')}`);
names.sort();
fs.writeFileSync(path.join(refsDir, '.git/packed-refs'), '# pack-refs with: peeled fully-peeled sorted \n' + names.map((n) => `${base} ${n}\n`).join(''));

// 2. pack 約 160 MB:幾個 32 MB 的隨機檔(壓不小)+ 300 個小 commit
const packDir = path.join(root, 'bigpack');
fs.mkdirSync(packDir);
git(packDir, 'init', '-q', '-b', 'main');
const BIG = 32 * MB, N_BIG = 5;
{
  const parts = [];
  let mark = 0, t = 1700000000;
  const blob = (buf) => { mark++; parts.push(Buffer.from(`blob\nmark :${mark}\ndata ${buf.length}\n`), buf, Buffer.from('\n')); return mark; };
  const commit = (msg, files) => {
    t += 60;
    parts.push(Buffer.from(`commit refs/heads/main\ncommitter T <t@x> ${t} +0800\ndata ${Buffer.byteLength(msg)}\n${msg}\n`));
    for (const [p, m] of files) parts.push(Buffer.from(`M 100644 :${m} ${p}\n`));
    parts.push(Buffer.from('\n'));
  };
  for (let i = 0; i < N_BIG; i++) commit(`add big file ${i}`, [[`big/file${i}.bin`, blob(crypto.randomBytes(BIG))]]);
  for (let i = 0; i < 300; i++) commit(`small change ${i}`, [['src/small.txt', blob(Buffer.from(`line ${i}\n`.repeat(i % 40 + 1)))]]);
  execFileSync('git', ['fast-import', '--quiet'], { cwd: packDir, input: Buffer.concat(parts), env: ENV, maxBuffer: 1 << 28 });
  git(packDir, 'checkout', '-q', '-f', 'main');
}
const packBytes = fs.readdirSync(path.join(packDir, '.git/objects/pack')).filter((f) => f.endsWith('.pack')).reduce((n, f) => n + fs.statSync(path.join(packDir, '.git/objects/pack', f)).size, 0);

// 3. 子資料夾:一個小 repo 的檔案,之後在頁面裡複製進 OPFS 的不同位置
const tiny = path.join(root, 'tiny');
fs.mkdirSync(tiny);
git(tiny, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(tiny, 'hello.txt'), 'hello\n');
git(tiny, 'add', '-A'); git(tiny, 'commit', '-qm', 'tiny');
git(tiny, 'gc', '-q'); // 物件放進 pack:在 OPFS 裡開啟時走 fsa.js 的 readRange
const tinyFiles = [];
const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), p); else tinyFiles.push([p, fs.readFileSync(path.join(d, e.name)).toString('base64')]); } };
walk(tiny, '');

const refsSrv = await serveFolder(refsDir);
const packSrv = await serveFolder(packDir);
const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore' });
const browser = await chromium.launch({ args: ['--js-flags=--expose-gc'] });
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.stack || String(e)));
  await page.addInitScript(() => { const ce = console.error; window.__errs = []; console.error = (...a) => { window.__errs.push(a.map((x) => x?.stack || String(x)).join(' ')); ce(...a); }; });
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
  const toastText = () => page.evaluate(() => (document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent));
  const wasm = () => page.evaluate('window.webgit.wasmBytes()');

  console.log(`== 分支 / tag 很多(${N_BRANCH.toLocaleString()} 個分支、${N_TAG.toLocaleString()} 個 tag)`);
  await page.evaluate(PAGE_FS(refsSrv.url));
  const t0 = Date.now();
  await page.evaluate(() => window.webgit.openWithFs(window.httpFs, 'manyrefs'));
  const openMs = Date.now() - t0;
  const errs = await page.evaluate('window.__errs');
  check('打得開,沒有 Maximum call stack size exceeded', !errs.some((e) => /call stack/.test(e)) && !/call stack/.test(await toastText()), errs.join('\n').slice(0, 300));
  check('歷史有畫出來', (await page.$$eval('#log .row[data-oid]', (x) => x.length)) === 1);
  check(`開啟不會太慢(${openMs} ms)`, openMs < 15000, openMs);
  const shown = await page.$$eval('#branches li[data-ref]', (x) => x.length);
  check('分支清單先只畫一部分', shown > 0 && shown <= 301, shown);
  check('目前分支一定在清單裡', await page.isVisible('#branches li.current'));
  check('分支總數寫在摺疊的標題上', (await page.textContent('#refs-summary')).replace(/\D/g, '') === String(N_BRANCH + 1));
  const more = page.locator('#branches li.more-refs');
  check('清單底下有「再顯示」並寫出還有多少', /還有 149,\d{3} 個/.test(await more.textContent()), await more.textContent());
  await more.click();
  check('按「再顯示」多畫一批', (await page.$$eval('#branches li[data-ref]', (x) => x.length)) === shown + 1000);
  const labels = await page.$$eval('#log .row[data-oid] .label:not(.here)', (x) => x.map((l) => l.textContent));
  check('commit 列上的標籤最多 4 個 + 「+N」', labels.length === 5 && labels[0] === 'main' && labels[4] === `+${(N_BRANCH + N_TAG + 1 - 4).toLocaleString('en-US')}`, JSON.stringify(labels));
  check('歷史區的元素數量正常(不是幾十萬個)', (await page.$$eval('#log *', (x) => x.length)) < 200);

  console.log(`== pack 很大(${(packBytes / MB).toFixed(0)} MB)`);
  await page.evaluate(PAGE_FS(packSrv.url));
  packSrv.stats.bytes = 0;
  await page.evaluate(() => window.webgit.openWithFs(window.httpFs, 'bigpack'));
  const w0 = await wasm();
  check('打開後 WASM 記憶體遠小於 pack(只放 idx)', w0 < 16 * MB && packBytes > 150 * MB, `${(w0 / MB).toFixed(1)} MB`);
  check('打開時沒有把整個 pack 讀進來', packSrv.stats.bytes < 40 * MB, `${(packSrv.stats.bytes / MB).toFixed(1)} MB`);
  check('歷史正常', (await page.$$eval('#log .row[data-oid]', (x) => x.length)) === 305);
  // 看有 32 MB 檔案的 commit:WASM 會變大;換看別的 commit 時換一個新的 instance,記憶體還回去
  await page.locator('#log .row[data-oid]', { hasText: 'add big file 2' }).click();
  await page.waitForFunction(() => /二進位/.test(document.getElementById('diff').textContent), null, { timeout: 30000 });
  const w1 = await wasm();
  check('看大檔案時 WASM 記憶體變大(對照組)', w1 > 64 * MB, `${(w1 / MB).toFixed(0)} MB`);
  await page.locator('#log .row[data-oid]', { hasText: 'small change 10' }).first().click();
  await page.waitForFunction(() => /line 10/.test(document.getElementById('diff').textContent), null, { timeout: 30000 });
  const w2 = await wasm();
  check('換看別的 commit 後 WASM 記憶體還回去', w2 < 16 * MB, `${(w2 / MB).toFixed(0)} MB`);
  check('換 instance 後照樣讀得到 pack 裡的物件', /line 10/.test(await page.textContent('#diff')));
  // 搜尋整個歷史:跨很多頁讀 commit
  await page.fill('#log-filter', 'small change 7'); await page.press('#log-filter', 'Enter');
  await page.waitForFunction(() => /搜尋完成/.test(document.querySelector('.search-status')?.textContent || ''), null, { timeout: 60000 });
  check('搜尋整個歷史正常', (await page.$$eval('#log .row[data-oid]', (x) => x.length)) === 11, await page.textContent('.search-status'));

  console.log('== 選到沒有 .git 的資料夾');
  await page.evaluate(async (files) => {
    const opfs = await navigator.storage.getDirectory();
    try { await opfs.removeEntry('outer', { recursive: true }); } catch { /* 沒有 */ }
    const outer = await opfs.getDirectoryHandle('outer', { create: true });
    const put = async (dir, rel, b64) => {
      const parts = rel.split('/');
      let d = outer;
      for (const seg of [...dir.split('/'), ...parts.slice(0, -1)]) d = await d.getDirectoryHandle(seg, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
      await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))); await w.close();
    };
    for (const where of ['proj-a', 'group/proj-b', 'node_modules/dep', 'proj-a/sub-should-not-list']) for (const [p, b] of files) await put(where, p, b);
    const plain = await (await outer.getDirectoryHandle('plain', { create: true })).getFileHandle('x.txt', { create: true });
    await (await plain.createWritable()).close();
  }, tinyFiles);
  await page.evaluate(() => { window.__open = (async () => window.webgit.openFolder(await (await navigator.storage.getDirectory()).getDirectoryHandle('outer')))(); });
  await page.waitForSelector('#dlg-repos[open]');
  const body = await page.textContent('#repos-body');
  check('說明這不是專案的最上層、瀏覽器不能往上找,也可以在這裡開始用 git', /沒有 \.git/.test(body) && /往上一層/.test(body) && /開始用 git/.test(body), body);
  const listed = await page.$$eval('#repos-list .repo-path', (x) => x.map((e) => e.textContent));
  check('列出底下的專案(略過 node_modules,不往專案裡面找)', listed.join(',') === 'group/proj-b,proj-a', listed.join(','));
  await page.locator('#repos-list .repo-pick', { hasText: 'group/proj-b' }).click();
  await page.evaluate('window.__open');
  check('點一個就開啟那個專案(物件在 pack 裡,經 File System Access 只讀需要的部分)', (await page.textContent('#repo-name')) === 'proj-b' && (await page.textContent('#log .row[data-oid] .msg')).includes('tiny') && (await page.evaluate(() => window.webgit.state.repo.packs.length)) === 1);
  await page.evaluate(() => { window.__open = (async () => window.webgit.openFolder(await (await (await navigator.storage.getDirectory()).getDirectoryHandle('outer')).getDirectoryHandle('plain')))(); });
  await page.waitForSelector('#dlg-repos[open]');
  check('底下也沒有專案:說明找不到,主要按鈕是「在這裡開始用 git」', /也沒有 git 專案/.test(await page.textContent('#repos-body')) && !(await page.isVisible('#repos-list')) && (await page.isVisible('#repos-init')));
  await page.keyboard.press('Escape');
  await page.evaluate('window.__open');
  const recent = await page.evaluate(async () => { const r = await (await import('./fsa.js')).recentHandles(); return r.map((e) => e.handle.name); });
  check('不是專案的資料夾不會加進「最近開啟」', recent.includes('proj-b') && !recent.includes('outer') && !recent.includes('plain'), recent.join(','));
  check('沒有頁面錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  srv.kill(); refsSrv.close(); packSrv.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
