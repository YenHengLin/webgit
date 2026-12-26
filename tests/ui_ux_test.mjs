// 體驗改善的瀏覽器測試(Node Playwright):本機資料夾模式(WASM 引擎),repo 複製進 OPFS 再從「最近開啟」開。
// 涵蓋:暫存只重算那幾個檔案、沒暫存時「全部暫存並 Commit」、復原(取代確認視窗)、commit 說明不重複、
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

  // ---------- 3. 會丟掉東西的動作:不再先問「確定嗎」,做完提示裡有「復原」;頂端的復原按鈕、Ctrl+Z、操作紀錄
  console.log('== 復原(取代確認視窗)');
  const pageWrite = async (p, t) => { await page.evaluate(([p, t]) => window.webgit.state.fs.write(p, new TextEncoder().encode(t)), [p, t]); await page.evaluate(() => window.webgit.refresh()); await idle(); };
  const pageRead = (p) => page.evaluate(async (p) => new TextDecoder().decode(await window.webgit.state.fs.read(p)), p);
  const opDone = async (fn) => { const seq = await page.evaluate(() => window.webgit.state.opSeq || 0); await fn(); await page.waitForFunction((s) => (window.webgit.state.opSeq || 0) > s, seq); await idle(); };
  await pageWrite('src/m5/f5.js', 'garbage\n');
  const discardBtn = () => page.locator('#files li[data-path="src/m5/f5.js"] button.danger');
  check('上一段的 commit 也記在操作紀錄:復原按鈕寫出要復原什麼', (await page.getAttribute('#btn-undo', 'title')).includes('Commit「一鍵 commit 全部」'), await page.getAttribute('#btn-undo', 'title'));
  await discardBtn().click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m5/f5.js"]')); await idle();
  check('捨棄修改:不跳確認視窗,直接還原', !(await page.isVisible('#dlg-op')) && (await pageRead('src/m5/f5.js')) === 'export const v5 = 5;\n');
  check('捨棄後:提示裡有「復原」按鈕', (await page.innerText('#toast')).includes('已捨棄') && (await page.locator('#toast .toast-act').innerText()) === '復原');
  check('頂端的復原按鈕可以按,提示寫出要復原什麼', (await page.isEnabled('#btn-undo')) && (await page.getAttribute('#btn-undo', 'title')).includes('捨棄 src/m5/f5.js 的修改'));
  await opDone(() => page.click('#toast .toast-act'));
  check('按提示裡的「復原」:修改回來了', (await pageRead('src/m5/f5.js')) === 'garbage\n' && (await page.locator('#files li[data-path="src/m5/f5.js"]').count()) === 1);
  await discardBtn().click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m5/f5.js"]')); await idle();
  await page.locator('#wip-row').focus();
  await opDone(() => page.keyboard.press('Control+z'));
  check('Ctrl+Z:修改回來了', (await pageRead('src/m5/f5.js')) === 'garbage\n');
  await discardBtn().click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m5/f5.js"]')); await idle();
  await page.evaluate(() => window.webgit.state.repo.createBranch('old-idea', window.webgit.state.head.oid));
  await page.evaluate(() => window.webgit.refresh()); await idle();
  await page.locator('#branches li[data-ref="refs/heads/old-idea"]').click({ button: 'right' });
  await page.locator('#menu .menu-item', { hasText: '刪除分支' }).click();
  await page.waitForFunction(() => !document.querySelector('#branches li[data-ref="refs/heads/old-idea"]')); await idle();
  check('刪除分支:不跳確認視窗,直接刪掉', !(await page.isVisible('#dlg-op')) && !(await page.evaluate(() => window.webgit.state.refs.some((r) => r.short === 'old-idea'))));
  await page.click('#btn-undo-list');
  await page.waitForSelector('#menu:not([hidden])');
  const rows = await page.locator('#menu .menu-item .menu-label').allInnerTexts();
  check('操作紀錄:新的在上面,列出做過的動作', rows[0] === '刪除分支 old-idea' && rows[1] === '捨棄 src/m5/f5.js 的修改', JSON.stringify(rows));
  await opDone(() => page.locator('#menu .menu-item').nth(1).click());
  check('操作紀錄點第二個「回到這之前」:分支回來、修改也回來', (await page.evaluate(() => window.webgit.state.refs.some((r) => r.short === 'old-idea'))) && (await pageRead('src/m5/f5.js')) === 'garbage\n');
  check('提示寫出回到哪裡', (await page.innerText('#toast')).includes('復原了 2 個動作'), await page.innerText('#toast'));
  // 收尾:回到這一段開始前的樣子
  await discardBtn().click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m5/f5.js"]')); await idle();
  await page.evaluate(() => window.webgit.state.repo.deleteBranch('old-idea'));
  await page.evaluate(() => window.webgit.refresh()); await idle();

  // ---------- 4. 點 commit:說明只在中間展開一份,左欄只列檔案
  console.log('== commit 說明不重複');
  const rowOf = (msg) => page.locator('#log .row[data-oid]', { hasText: msg }).first();
  // 檔案清單(上方的篩選列算在清單裡)
  const filesTop = () => page.evaluate(() => { const bar = document.getElementById('files-bar'); return (bar.hidden ? document.getElementById('files') : bar).getBoundingClientRect().top; });
  await rowOf('改第 30 次').click();
  await page.waitForSelector('.row-detail'); await idle();
  check('中間展開了完整說明與操作按鈕', (await page.innerText('.row-detail')).includes('第 30 次的說明') && (await page.locator('.row-detail .rd-acts button').count()) === 5);
  const paneTop = () => page.evaluate(() => document.querySelector('.files-pane').getBoundingClientRect().top);
  check('左欄不重複顯示 commit 的標題、說明和按鈕,只列檔案', !(await page.isVisible('#sel-head')) && !(await page.innerText('#files')).includes('第 30 次的說明')
    && (await page.innerText('#files .fsec-head h3')).startsWith('改過的檔案'));
  check('檔案清單(含篩選列)從左欄下半部的最上面開始', (await filesTop()) - (await paneTop()) < 4, JSON.stringify([await paneTop(), await filesTop()]));
  await rowOf('改第 30 次').click(); // 再點一次 = 收合
  await page.waitForFunction(() => !document.querySelector('.row-detail'));
  check('收合中間的說明:左欄仍然只列檔案', !(await page.isVisible('#sel-head')) && (await page.innerText('#files')).includes('src/'));

  // ---------- 5. 歷史清單用鍵盤移動
  console.log('== 歷史用鍵盤移動');
  const viewOid = () => page.evaluate(() => window.webgit.state.view?.oid || window.webgit.state.view?.kind);
  const focused = () => page.evaluate(() => document.activeElement.dataset.oid || document.activeElement.id);
  const settle = async () => { await page.waitForTimeout(250); await idle(); };
  const rowIds = await page.$$eval('#log .row[data-oid]', (rs) => rs.map((r) => r.dataset.oid));
  await page.locator(`#log .row[data-oid="${rowIds[1]}"]`).click(); await idle();
  await page.keyboard.press('ArrowDown'); await settle();
  check('↓:移到下一個 commit,右邊跟著換', (await focused()) === rowIds[2] && (await viewOid()) === rowIds[2], JSON.stringify([await focused(), await viewOid()]));
  check('↓ 換 commit 時照樣展開說明(和點的時候一樣)', (await page.locator('.row-detail').count()) === 1);
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
  await settle();
  check('↑ 到最上面:回到「未提交的變更」', (await focused()) === 'wip-row' && (await viewOid()) === 'wip', JSON.stringify([await focused(), await viewOid()]));
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
  await settle();
  check('按住 ↓ 連按:停下時選到第 6 個 commit', (await focused()) === rowIds[5] && (await viewOid()) === rowIds[5], JSON.stringify([await focused(), await viewOid()]));
  await page.keyboard.press('Enter'); await idle();
  check('Enter:收合說明', (await page.locator('.row-detail').count()) === 0);
  await page.keyboard.press('ArrowDown'); await settle();
  check('收合後再移動:保持收合', (await viewOid()) === rowIds[6] && (await page.locator('.row-detail').count()) === 0);
  await page.keyboard.press('End'); await settle();
  check('End:最後一個 commit,而且捲到看得見', (await focused()) === rowIds.at(-1) && await page.evaluate(() => { const r = document.activeElement.getBoundingClientRect(), t = document.getElementById('timeline').getBoundingClientRect(); return r.top >= t.top && r.bottom <= t.bottom; }));
  await page.keyboard.press('Home'); await settle();
  check('Home:回到「未提交的變更」', (await focused()) === 'wip-row' && (await viewOid()) === 'wip');

  // ---------- 6. 歡迎頁:「最近開啟」在最上面,每一項可以移除
  console.log('== 最近開啟');
  await page.evaluate(async () => {
    const opfs = await navigator.storage.getDirectory();
    const { rememberHandle } = await import('./fsa.js');
    await rememberHandle(await opfs.getDirectoryHandle('old-project', { create: true }));
    localStorage.setItem('webgit.ssh', JSON.stringify(['me@old-host:/srv/app']));
  });
  await page.click('#btn-switch-repo');
  await page.waitForSelector('#welcome:not([hidden]) #recent-wrap:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#recent .recent-item').length === 3);
  const tops = await page.evaluate(() => ['recent-wrap', 'btn-open', 'ssh-form'].map((id) => document.getElementById(id).getBoundingClientRect().top));
  check('「最近開啟」排在「開啟專案資料夾」和 SSH 表單上面', tops[0] < tops[1] && tops[1] < tops[2], JSON.stringify(tops));
  const items = () => page.$$eval('#recent .recent-open', (bs) => bs.map((b) => b.textContent.trim()));
  check('資料夾和 SSH 都列出來,每一項都有移除鈕', eq(await items(), ['old-project', 'ux', 'me@old-host:/srv/app']) && (await page.locator('#recent .recent-x').count()) === 3, JSON.stringify(await items()));
  await page.click('#recent .recent-x[aria-label="從最近開啟移除 old-project"]');
  await page.waitForFunction(() => document.querySelectorAll('#recent .recent-item').length === 2);
  await page.click('#recent .recent-x[aria-label="從最近開啟移除 me@old-host:/srv/app"]');
  await page.waitForFunction(() => document.querySelectorAll('#recent .recent-item').length === 1);
  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  check('移除後重新載入:只剩 ux(移除有存起來)', eq(await items(), ['ux']), JSON.stringify(await items()));
  check('移除不會動到資料夾本身', await page.evaluate(async () => { try { await (await navigator.storage.getDirectory()).getDirectoryHandle('old-project'); return true; } catch { return false; } }));
  await page.locator('#recent .recent-open', { hasText: 'ux' }).click();
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length > 0"); await idle();

  // ---------- 7. 新檔案可以刪除;已暫存的修改可以直接捨棄
  console.log('== 刪除新檔案、捨棄已暫存的修改');
  await page.locator('#wip-row').click(); await idle();
  await pageWrite('scratch/tmp.txt', 'tmp\n');
  const trash = page.locator('#files li[data-path="scratch/tmp.txt"] button[aria-label="刪除這個新檔案"]');
  check('新檔案有「刪除這個新檔案」按鈕', (await trash.count()) === 1);
  await trash.click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="scratch/tmp.txt"]')); await idle();
  check('刪除新檔案:不跳確認視窗,檔案刪掉了', !(await page.isVisible('#dlg-op')) && await page.evaluate(async () => !(await window.webgit.state.fs.stat('scratch/tmp.txt'))));
  await opDone(() => page.click('#toast .toast-act'));
  check('刪掉的新檔案可以復原(git 沒有它的紀錄也找得回來)', (await pageRead('scratch/tmp.txt')) === 'tmp\n');
  await trash.click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="scratch/tmp.txt"]')); await idle();
  await pageWrite('src/m6/f6.js', 'staged edit\n');
  await page.locator('#files li[data-path="src/m6/f6.js"] button[aria-label="暫存"]').click();
  await page.waitForSelector('.fsec.staged li[data-path="src/m6/f6.js"]'); await idle();
  await pageWrite('src/m6/f6.js', 'staged edit\nand more\n');
  await pageWrite('new-staged.txt', 'n\n');
  await page.locator('#files li[data-path="new-staged.txt"] button[aria-label="暫存"]').click();
  await page.waitForSelector('.fsec.staged li[data-path="new-staged.txt"]'); await idle();
  check('已暫存的新檔案:只有「取消暫存」(不會誤刪)', eq(await page.$$eval('.fsec.staged li[data-path="new-staged.txt"] button', (bs) => bs.map((b) => b.getAttribute('aria-label'))), ['取消暫存']));
  await page.locator('.fsec.staged li[data-path="src/m6/f6.js"] button.danger').click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="src/m6/f6.js"]')); await idle();
  check('捨棄後:檔案回到上一個 commit 的內容,兩區都沒有它', (await pageRead('src/m6/f6.js')) === 'export const v6 = 6;\n');
  const st7 = await page.evaluate(async () => { const s = await window.webgit.state.repo.status(); return [s.staged.map((x) => x.path), s.unstaged.map((x) => x.path)]; });
  check('git 的狀態也乾淨(只剩暫存的新檔)', eq(st7, [['new-staged.txt'], []]), JSON.stringify(st7));
  await page.locator('.fsec.staged li[data-path="new-staged.txt"] button[aria-label="取消暫存"]').click();
  await page.waitForSelector('.fsec.changes li[data-path="new-staged.txt"]'); await idle();
  await page.locator('#files li[data-path="new-staged.txt"] button[aria-label="刪除這個新檔案"]').click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path]')); await idle();

  // ---------- 8. 下一步按鈕:沒有遠端時是「發布到遠端…」(沒有 Fetch / Pull / Push);加了遠端變「同步」;有修改是「Commit N 個檔案」
  console.log('== 下一步按鈕');
  const nextLabel = () => page.innerText('#btn-sync .sync-label');
  check('沒有設定遠端、沒有修改:主要按鈕是「發布到遠端…」,沒有 Fetch / Pull / Push 的 ▾', (await nextLabel()) === '發布到遠端…' && await page.isHidden('#btn-sync-more'), await nextLabel());
  const cfg = await pageRead('.git/config');
  await pageWrite('.git/config', `${cfg}[remote "origin"]\n\turl = https://example.invalid/ux.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  check('命令列加了 remote 之後重新整理:變成「同步」,▾ 出現', (await nextLabel()) === '同步' && await page.isVisible('#btn-sync-more'), await nextLabel());
  await pageWrite('.git/config', cfg);
  check('拿掉 remote:又變回「發布到遠端…」', (await nextLabel()) === '發布到遠端…' && await page.isHidden('#btn-sync-more'));
  await pageWrite('notes.md', 'n\n');
  check('有修改:主要按鈕是「Commit 1 個檔案」', (await nextLabel()) === 'Commit 1 個檔案', await nextLabel());
  await page.click('#btn-sync');
  check('還沒寫訊息就按:帶到訊息框,先不 commit', (await page.evaluate(() => document.activeElement.id)) === 'commit-msg' && (await nextLabel()) === 'Commit 1 個檔案');
  await page.fill('#commit-msg', '加筆記');
  await page.click('#btn-sync');
  await page.waitForFunction(() => document.querySelector('#btn-sync .sync-label').textContent === '發布到遠端…'); await idle();
  check('寫好訊息再按:commit 完成,按鈕換成下一步「發布到遠端…」', (await page.evaluate(() => window.webgit.state.repo.readCommit(window.webgit.state.head.oid).then((c) => c.message.trim()))) === '加筆記');

  // ---------- 9. 很大的 diff:先畫 3,000 行,可以再多顯示或全部顯示
  console.log('== 大 diff 顯示全部');
  await pageWrite('big.txt', Array.from({ length: 8000 }, (_, i) => `row ${i} changed`).join('\n') + '\n'); // 8,000 行全改 = 16,000 行差異
  await page.locator('#files li[data-path="big.txt"]').click(); await idle();
  await page.click('#mode-unified');
  const lines = () => page.$$eval('#diff .diff-file tr', (rs) => rs.length);
  const more = () => page.innerText('#diff .diff-more');
  check('先畫前 3,000 行,底下說明共幾行', (await lines()) === 3000 && (await more()).includes('共 16,000 行'), JSON.stringify([await lines(), await more()]));
  await page.evaluate(() => { const d = document.getElementById('diff'); d.scrollTop = d.scrollHeight; });
  const scrolledTo = await page.evaluate(() => document.getElementById('diff').scrollTop);
  await page.locator('#diff .diff-more button', { hasText: '再顯示 3,000 行' }).click();
  check('「再顯示 3,000 行」:變成 6,000 行,捲動位置不變', (await lines()) === 6000 && (await page.evaluate(() => document.getElementById('diff').scrollTop)) === scrolledTo, JSON.stringify([await lines(), scrolledTo]));
  await page.locator('#diff .diff-more button', { hasText: '全部顯示' }).click();
  check('「全部顯示」:16,000 行都畫出來,說明消失', (await lines()) === 16000 && !(await page.locator('#diff .diff-more').count()), String(await lines()));
  await page.click('#mode-split');
  check('切回並排:仍然全部顯示', !(await page.locator('#diff .diff-more').count()));
  await page.locator('#files li[data-path="big.txt"] button.danger').click();
  await page.waitForFunction(() => !document.querySelector('#files li[data-path="big.txt"]')); await idle();

  // ---------- 10. 窄視窗:頂端的按鈕不換行(窄的時候只顯示圖示,滑鼠移上去和讀螢幕軟體仍有名稱)
  console.log('== 窄視窗');
  await pageWrite('.git/config', `${cfg}[remote "origin"]\n\turl = https://example.invalid/ux.git\n`); // 讓同步按鈕出現,最擠的情況
  await page.evaluate(async () => { const S = window.webgit.state; await S.repo.createBranch('feature/login-page-redesign-v2', S.head.oid); await S.repo.checkout('feature/login-page-redesign-v2'); });
  await page.evaluate(() => window.webgit.refresh()); await idle();
  const header = () => page.evaluate(() => {
    const bs = [...document.querySelectorAll('header.top button')].filter((b) => b.offsetParent);
    return {
      tallest: Math.max(...bs.map((b) => b.getBoundingClientRect().height)),
      headerH: document.querySelector('header.top').getBoundingClientRect().height,
      overflow: document.documentElement.scrollWidth > innerWidth,
      names: bs.map((b) => b.getAttribute('aria-label') || b.textContent.trim()),
    };
  });
  for (const w of [1400, 1024, 900, 800, 700]) {
    await page.setViewportSize({ width: w, height: 760 });
    await page.waitForTimeout(150);
    const r = await header();
    check(`${w}px:頂端按鈕都是一行、沒有水平捲軸`, r.tallest <= 34 && r.headerH <= 52 && !r.overflow, JSON.stringify(r));
    if (w === 900) await page.screenshot({ path: path.join(here, 'screenshots', '11-narrow-header.png'), clip: { x: 0, y: 0, width: 900, height: 120 } });
    if (w === 700) check('700px:只剩圖示的按鈕仍有名稱', ['同步', '重新整理', '設定'].every((n) => r.names.some((x) => x.includes(n))), JSON.stringify(r.names));
  }
  await page.setViewportSize({ width: 1400, height: 860 });
  await pageWrite('.git/config', cfg);

  // ---------- 11. 很多檔案:先列 2,000 個,底下可以「再顯示」或「全部列出」(變更 / stash 都一樣)
  console.log('== 很多檔案');
  const N = 4500;
  await page.evaluate(async (n) => {
    const fs = window.webgit.state.fs;
    for (let i = 0; i < n; i++) await fs.write(`many/d${i % 30}/g${i}.txt`, new TextEncoder().encode(`g${i}\n`));
  }, N);
  await page.evaluate(() => window.webgit.refresh()); await idle();
  await page.click('#wip-row'); await idle();
  const changesUl = '#files .fsec.changes ul.files';
  const listed = (sel) => page.$$eval(`${sel} > li[data-path]`, (x) => x.length);
  check('4,500 個新檔:標題寫 4500,先列 2,000 個', (await page.innerText('#files .fsec.changes .fsec-head .n')) === String(N) && (await listed(changesUl)) === 2000,
    JSON.stringify([await page.innerText('#files .fsec.changes .fsec-head .n'), await listed(changesUl)]));
  check('底下寫還有幾個沒列出,並有「再顯示」「全部列出」', (await page.innerText(`${changesUl} .more-files`)).includes('還有 2,500 個檔案沒有列出')
    && (await page.locator(`${changesUl} .more-files button`, { hasText: '再顯示 2,000 個' }).count()) === 1 && (await page.locator(`${changesUl} .more-files button`, { hasText: '全部列出' }).count()) === 1,
    await page.innerText(`${changesUl} .more-files`));
  await page.locator(`${changesUl} .more-files button`, { hasText: '再顯示' }).click();
  check('按「再顯示」:多列 2,000 個', (await listed(changesUl)) === 4000 && (await page.innerText(`${changesUl} .more-files`)).includes('還有 500 個'));
  check('剩不到一批時只有「再顯示 500 個」', (await page.locator(`${changesUl} .more-files button`).allInnerTexts()).join('|') === '再顯示 500 個');
  await page.locator(`${changesUl} .more-files button`).click();
  check('全部列完:沒有「還有…沒列出」', (await listed(changesUl)) === N && !(await page.locator(`${changesUl} .more-files`).count()));
  const lastPath = await page.$$eval(`${changesUl} > li[data-path]`, (x) => x.at(-1).dataset.path);
  await page.locator(`#files li[data-path="${lastPath}"]`).click(); await idle();
  check('最後一個檔案點得到、右邊顯示它的 diff', (await page.innerText('#diff-file')).includes(lastPath.split('/').pop()), [lastPath, await page.innerText('#diff-file')].join(' / '));
  await page.evaluate(() => window.webgit.refresh()); await idle();
  check('重新整理後保留已經展開的數量', (await listed(changesUl)) === N, JSON.stringify([await listed(changesUl), await page.innerText('#files .fsec.changes .fsec-head .n'), await page.evaluate(() => [window.webgit.state.view, window.webgit.state.fileShow])]));
  // stash 起來:stash 的檔案清單一樣可以展開
  await page.evaluate(() => window.webgit.state.repo.stashPush('很多檔案', { includeUntracked: true }));
  await page.evaluate(() => window.webgit.refresh()); await idle();
  const openStash = async () => {
    await page.locator('#stashes li').first().click();
    await page.waitForFunction(() => document.querySelector('#sel-head .sel-kicker')?.textContent.includes('stash@{0}')); await idle();
  };
  await openStash();
  check('看 stash:同樣先列 2,000 個', (await listed('#files ul.files')) === 2000 && (await page.innerText('#files .more-files')).includes('還有 2,500 個'), String(await listed('#files ul.files')));
  await page.locator('#files .more-files').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(here, 'screenshots', '13-many-files.png') });
  await page.locator('#files .more-files button', { hasText: '全部列出' }).click();
  check('stash 按「全部列出」:4,500 個都列出', (await listed('#files ul.files')) === N);
  await page.click('#wip-row'); await idle();
  await openStash();
  check('換去看別的再回來看 stash:回到只列 2,000 個', (await listed('#files ul.files')) === 2000);
  await page.evaluate(() => window.webgit.state.repo.stashDrop?.(0));

  // ---------- 12. 把資料夾拖進視窗就開啟
  console.log('== 拖曳開啟');
  const fire = (type, kind) => page.evaluate(async ([type, kind]) => {
    const opfs = await navigator.storage.getDirectory();
    const dir = await opfs.getDirectoryHandle('ux');
    const file = await dir.getFileHandle('new1.txt').catch(() => null);
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'dataTransfer', { value: { types: ['Files'], items: [{ kind: 'file', getAsFileSystemHandle: async () => (kind === 'dir' ? dir : file || dir) }] } });
    window.dispatchEvent(e);
  }, [type, kind]);
  await fire('dragenter', 'dir');
  check('拖進視窗:顯示「放開就開啟這個資料夾」', await page.isVisible('#drop-hint'));
  await fire('dragleave', 'dir');
  check('拖出去:提示消失', await page.isHidden('#drop-hint'));
  await page.evaluate(() => { window.webgit.state.name = '別的'; document.getElementById('repo-name').textContent = '別的'; });
  await fire('drop', 'dir');
  await page.waitForFunction(() => document.getElementById('repo-name').textContent === 'ux'); await idle();
  check('放開資料夾:開啟這個專案', (await page.textContent('#repo-name')) === 'ux' && (await page.isHidden('#drop-hint')));

  // ---------- 13. 別的程式改了檔案:畫面自己更新,而且只重新檢查變動的檔案(FileSystemObserver)
  console.log('== 監看檔案變動');
  const walks = () => page.evaluate(async () => ({ ...(await import('./git.js')).stats }));
  await page.click('#wip-row'); await idle();
  const w0 = await walks();
  // 用另一個 handle 寫檔(像編輯器存檔):不經過 WebGit,只能靠變動通知知道
  const extWrite = (p, t) => page.evaluate(async ([p, t]) => {
    let d = await (await navigator.storage.getDirectory()).getDirectoryHandle('ux');
    const parts = p.split('/');
    for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
    const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
    await w.write(t); await w.close();
  }, [p, t]);
  await extWrite('src/m7/f7.js', 'export const v7 = "edited outside";\n');
  await extWrite('outside/new.txt', 'hi\n');
  const seen = await page.waitForFunction(() => ['src/m7/f7.js', 'outside/new.txt'].every((p) => document.querySelector(`#files li[data-path="${p}"]`)), null, { timeout: 5000 }).then(() => true, () => false);
  await idle();
  const w1 = await walks();
  check('在別的程式改檔、建檔:不用按任何東西,變更清單自己出現', seen);
  check('自己更新時只重新檢查變動的檔案(沒有整個重掃)', w1.fullWalks === w0.fullWalks && w1.partialWalks > w0.partialWalks, JSON.stringify([w0, w1]));
  await page.evaluate(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('ux'); await d.removeEntry('outside', { recursive: true }); });
  const gone = await page.waitForFunction(() => !document.querySelector('#files li[data-path="outside/new.txt"]'), null, { timeout: 5000 }).then(() => true, () => false);
  check('在別的程式刪掉資料夾:清單自己拿掉', gone);
  await page.click('#btn-refresh'); await idle();
  const w2 = await walks();
  check('按「重新整理」:整個重新掃描(萬一漏了通知)', w2.fullWalks === w1.fullWalks + 1, JSON.stringify([w1, w2]));

  // ---------- 14. 有修改也能直接切分支:修改留在原本的分支上,切回來自動放回;「改成帶過去」
  console.log('== 有修改也能切分支');
  const opDone2 = async (fn) => { const seq = await page.evaluate(() => window.webgit.state.opSeq || 0); await fn(); await page.waitForFunction((s) => (window.webgit.state.opSeq || 0) > s, seq); await idle(); };
  const cur = () => page.evaluate(() => window.webgit.state.head.branch);
  const branchLi = (n) => page.locator(`#branches li[data-ref="refs/heads/${n}"]`);
  const home = await cur(); // 前面幾段切過分支,不一定在 main
  await page.evaluate(() => window.webgit.state.repo.createBranch('side', window.webgit.state.head.oid));
  await page.evaluate(() => window.webgit.refresh()); await idle();
  await opDone2(() => branchLi('side').dblclick());
  check('有修改時雙擊別的分支:直接切過去,不跳「請先 commit」', (await cur()) === 'side' && !(await page.innerText('#toast')).includes('請先'), await page.innerText('#toast'));
  check('切過去後變更區是乾淨的(修改留在 main)', (await page.locator('#files li[data-path="src/m7/f7.js"]').count()) === 0);
  check('main 旁邊標著「1 個修改」', (await branchLi(home).locator('.parked').innerText()) === '1 個修改');
  check('提示說明修改留在哪,並有「改成帶過去」', (await page.innerText('#toast')).includes(`留在 ${home} 上`) && (await page.locator('#toast .toast-act').innerText()) === '改成帶過去', await page.innerText('#toast'));
  await opDone2(() => branchLi(home).dblclick());
  check('雙擊切回 main:修改自動放回', (await cur()) === home && (await pageRead('src/m7/f7.js')).includes('edited outside') && (await branchLi(home).locator('.parked').count()) === 0);
  await opDone2(() => branchLi('side').dblclick());
  await opDone2(() => page.click('#toast .toast-act'));
  check('按「改成帶過去」:修改到了 side 上', (await cur()) === 'side' && (await page.locator('#files li[data-path="src/m7/f7.js"]').count()) === 1 && (await branchLi(home).locator('.parked').count()) === 0);
  // 收尾:修改帶回 main
  await opDone2(() => branchLi(home).dblclick());
  await opDone2(() => page.click('#toast .toast-act'));
  check('再帶回 main:修改回到 main,side 上不留東西', (await cur()) === home && (await pageRead('src/m7/f7.js')).includes('edited outside') && (await branchLi('side').locator('.parked').count()) === 0);

  // ---------- 15. 選到還沒用 git 的資料夾:「在這裡開始用 git」;沒有修改時變更區寫出下一步
  console.log('== 在這裡開始用 git');
  await page.evaluate(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('plain', { create: true });
    const w = await (await d.getFileHandle('hello.txt', { create: true })).createWritable(); await w.write('hello\n'); await w.close();
    window.webgit.openFolder(d); // 不等:它會等對話框關掉
  });
  await page.waitForSelector('#dlg-repos[open]');
  check('沒有 .git 的資料夾:說明還沒有用 git,預設停在「在這裡開始用 git」', (await page.innerText('#repos-title')) === '這個資料夾還沒有用 git' && (await page.evaluate(() => document.activeElement.id)) === 'repos-init', await page.innerText('#repos-title'));
  await page.click('#repos-init');
  await page.waitForFunction(() => document.getElementById('repo-name').textContent === 'plain' && !document.getElementById('app').hidden); await idle();
  check('按下去:開起來,提示下一步', (await page.innerText('#toast')).includes('開始用 git') && (await nextLabel()) === 'Commit 1 個檔案', `${await page.innerText('#toast')} / ${await nextLabel()}`);
  check('建好的 .git 有 HEAD(main)和 objects、refs', await page.evaluate(async () => {
    const fs = window.webgit.state.fs;
    return new TextDecoder().decode(await fs.read('.git/HEAD')) === 'ref: refs/heads/main\n' && (await fs.list('.git')).some((e) => e.name === 'objects') && (await fs.list('.git')).some((e) => e.name === 'refs');
  }));
  await page.click('#btn-sync'); await page.fill('#commit-msg', '第一個 commit'); await page.click('#btn-sync');
  await page.waitForFunction(() => document.querySelector('#btn-sync .sync-label').textContent === '發布到遠端…'); await idle();
  await page.click('#wip-row'); await idle();
  check('沒有修改時,變更區寫出下一步(發布)', (await page.innerText('#files')).includes('下一步是發布'), await page.innerText('#files'));

  check('沒有頁面錯誤、沒有瀏覽器內建的對話框', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
