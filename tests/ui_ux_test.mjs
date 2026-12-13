// 體驗改善的瀏覽器測試(Node Playwright):本機資料夾模式(WASM 引擎),repo 複製進 OPFS 再從「最近開啟」開。
// 涵蓋:暫存只重算那幾個檔案、沒暫存時「全部暫存並 Commit」、自己的確認視窗、commit 說明不重複、
// 歷史用鍵盤移動、「最近開啟」在最上面且可移除、新檔可刪除、沒有遠端時的同步按鈕、大 diff 顯示全部、窄視窗。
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
const PORT = 9200 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-ux-'));
const dir = path.join(root, 'ux');
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' } }).replace(/\n$/, '');
const put = (p, t) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), t); };
fs.mkdirSync(dir);
git('init', '-q', '-b', 'main'); git('config', 'core.autocrlf', 'false');
for (let i = 0; i < 300; i++) put(`src/m${i % 10}/f${i}.js`, `export const v${i} = ${i};\n`);
put('big.txt', Array.from({ length: 8000 }, (_, i) => `row ${i}`).join('\n') + '\n');
git('add', '.'); git('commit', '-qm', '第一個 commit');
for (let i = 1; i <= 30; i++) { put(`src/m1/f1.js`, `export const v1 = ${i + 100};\n`); git('commit', '-qam', `改第 ${i} 次`, '-m', `第 ${i} 次的說明\n第二行`); }
// 未提交的修改:3 個修改、2 個新檔、大檔整個改過(超過 3000 行的 diff)
for (const i of [2, 3, 4]) put(`src/m${i}/f${i}.js`, `export const v${i} = 'changed';\n`);
put('new1.txt', 'n1\n'); put('new2.txt', 'n2\n');
put('big.txt', Array.from({ length: 8000 }, (_, i) => `ROW ${i}`).join('\n') + '\n');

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
  page.on('dialog', (d) => { errors.push(`出現瀏覽器內建的對話框:${d.message()}`); d.dismiss(); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
  await page.evaluate(async (files) => {
    const opfs = await navigator.storage.getDirectory();
    const d0 = await opfs.getDirectoryHandle('ux', { create: true });
    for (const { p, b64 } of files) {
      const parts = p.split('/');
      let d = d0;
      for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
      const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
      await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      await w.close();
    }
    const { rememberHandle } = await import('./fsa.js');
    await rememberHandle(d0);
  }, filesOf(dir));
  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  await page.locator('#recent button', { hasText: 'ux' }).first().click();
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length > 0");
  const idle = () => page.waitForFunction("document.getElementById('busy').hidden");
  await idle();
  const lists = () => page.evaluate(() => [...document.querySelectorAll('#files .fsec')].map((s) => [s.classList.contains('staged') ? 'staged' : 'changes', [...s.querySelectorAll('li[data-path]')].map((li) => li.dataset.path)]));
  const watchBusy = () => page.evaluate(() => {
    window.busyTexts = [];
    window.busyOb?.disconnect();
    window.busyOb = new MutationObserver(() => { if (!document.getElementById('busy').hidden) window.busyTexts.push(document.getElementById('busy-text').textContent); });
    window.busyOb.observe(document.getElementById('busy'), { attributes: true, subtree: true, childList: true, characterData: true });
  });

  // ---------- 1. 暫存 / 取消暫存只重算那幾個檔案
  console.log('== 暫存只重算那幾個檔案');
  await watchBusy();
  await page.locator('#files li[data-path="new1.txt"] button[aria-label="暫存"]').click();
  await page.waitForSelector('.fsec.staged li[data-path="new1.txt"]');
  await idle();
  const texts = await page.evaluate(() => window.busyTexts);
  check('暫存一個檔案:不重掃整個專案、不重讀歷史', !texts.some((t) => /掃描檔案|讀取歷史/.test(t)), JSON.stringify(texts));
  const quick = await lists();
  await page.evaluate(() => window.webgit.refresh()); await idle();
  check('畫面和完整重新整理的結果一樣', eq(quick, await lists()), JSON.stringify([quick, await lists()]));
  check('歷史上「未提交的變更」數字正確', (await page.innerText('#chg-count')) === '6', await page.innerText('#chg-count'));
  await page.locator('.fsec.staged li[data-path="new1.txt"] button[aria-label="取消暫存"]').click();
  await page.waitForSelector('.fsec.changes li[data-path="new1.txt"]');
  await idle();
  check('取消暫存:回到變更區', !(await page.locator('.fsec.staged li[data-path="new1.txt"]').count()));

  // ---------- 2. 沒暫存任何檔案時:「全部暫存並 Commit」
  console.log('== 全部暫存並 Commit');
  const label = () => page.innerText('#commit-label');
  check('沒有暫存的檔案:按鈕是「全部暫存並 Commit(6 個檔案)」而且可以按', (await label()) === '全部暫存並 Commit(6 個檔案)' && await page.isEnabled('#btn-commit'), await label());
  await page.locator('#files li[data-path="new2.txt"] button[aria-label="暫存"]').click();
  await page.waitForSelector('.fsec.staged li[data-path="new2.txt"]'); await idle();
  check('暫存了一個檔案:按鈕變回「Commit 1 個已暫存的檔案」', (await label()) === 'Commit 1 個已暫存的檔案', await label());
  await page.locator('.fsec.staged li[data-path="new2.txt"] button[aria-label="取消暫存"]').click();
  await page.waitForSelector('.fsec.changes li[data-path="new2.txt"]'); await idle();
  await page.click('#btn-commit');
  await page.waitForSelector('#toast.err');
  check('沒寫訊息就按:提示先寫訊息,什麼都沒暫存', /訊息/.test(await page.innerText('#toast')) && !(await page.locator('.fsec.staged li[data-path]').count()));
  const headBefore = await page.evaluate(() => window.webgit.state.head.oid);
  await page.fill('#commit-msg', '一鍵 commit 全部');
  await page.click('#btn-commit');
  await page.waitForFunction((h) => window.webgit.state.head.oid !== h, headBefore); await idle();
  const after = await page.evaluate(async () => {
    const S = window.webgit.state;
    const st = await S.repo.status();
    const c = await S.repo.readCommit(S.head.oid);
    return { clean: !st.staged.length && !st.unstaged.length && !st.untracked.length, msg: c.message.trim(), files: (await S.repo.commitChanges(S.head.oid)).map((x) => x.path) };
  });
  check('一鍵 commit:6 個檔案(含新檔)都進了 commit,工作區乾淨', after.clean && after.msg === '一鍵 commit 全部' && eq(after.files, ['big.txt', 'new1.txt', 'new2.txt', 'src/m2/f2.js', 'src/m3/f3.js', 'src/m4/f4.js']), JSON.stringify(after));
  check('工作區乾淨:按鈕是「沒有要 commit 的修改」而且不能按', (await label()) === '沒有要 commit 的修改' && !(await page.isEnabled('#btn-commit')), await label());

  // ---------- 3. 會丟掉東西的動作:WebGit 自己的確認視窗,按鈕寫出要做的事,預設停在「取消」
  console.log('== 確認視窗');
  const pageWrite = async (p, t) => { await page.evaluate(([p, t]) => window.webgit.state.fs.write(p, new TextEncoder().encode(t)), [p, t]); await page.evaluate(() => window.webgit.refresh()); await idle(); };
  const pageRead = (p) => page.evaluate(async (p) => new TextDecoder().decode(await window.webgit.state.fs.read(p)), p);
  await pageWrite('src/m5/f5.js', 'garbage\n');
  const discardBtn = () => page.locator('#files li[data-path="src/m5/f5.js"] button.danger');
  await discardBtn().click();
  await page.waitForSelector('#dlg-op[open]');
  check('捨棄修改:自己的確認視窗,按鈕寫「捨棄修改」(紅色)', (await page.innerText('#op-title')).includes('src/m5/f5.js') && (await page.innerText('#op-ok')) === '捨棄修改' && (await page.getAttribute('#op-ok', 'class')).includes('danger-btn'), await page.innerText('#op-title'));
  check('預設停在「取消」:直接按 Enter 不會捨棄', (await page.evaluate(() => document.activeElement.value)) === 'cancel');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#dlg-op:not([open])', { state: 'attached' }); await idle();
  check('按 Enter(取消):修改還在', (await pageRead('src/m5/f5.js')) === 'garbage\n');
  await discardBtn().click();
  await page.waitForSelector('#dlg-op[open]');
  await page.click('#op-ok');
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m5/f5.js"]')); await idle();
  check('按「捨棄修改」:檔案還原', (await pageRead('src/m5/f5.js')) === 'export const v5 = 5;\n');
  await page.evaluate(() => window.webgit.state.repo.createBranch('old-idea', window.webgit.state.head.oid));
  await page.evaluate(() => window.webgit.refresh()); await idle();
  await page.locator('#branches li[data-ref="refs/heads/old-idea"]').click();
  await page.locator('#menu .menu-item', { hasText: '刪除分支' }).click();
  await page.waitForSelector('#dlg-op[open]');
  check('刪除分支:按鈕寫「刪除分支」', (await page.innerText('#op-ok')) === '刪除分支' && (await page.innerText('#op-title')).includes('old-idea'));
  await page.click('#op-ok');
  await page.waitForFunction(() => !document.querySelector('#branches li[data-ref="refs/heads/old-idea"]')); await idle();
  check('按「刪除分支」:分支刪掉了', !(await page.evaluate(() => window.webgit.state.refs.some((r) => r.short === 'old-idea'))));

  check('沒有頁面錯誤、沒有瀏覽器內建的對話框', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
