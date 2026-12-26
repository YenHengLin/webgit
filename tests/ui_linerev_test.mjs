// 逐行還原(畫面):diff 每一行前面的按鈕點一下還原、再點一下恢復;拖曳行號、Shift 點選一次選好幾行;
// 頂端「復原」退回;已暫存的修改只改暫存區。每一步都用 git CLI 和檔案內容驗證。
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
const PORT = 9050 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-linerev-ui-'));
const me = path.join(root, 'proj');
const G = (...a) => execFileSync('git', a, { cwd: me, encoding: 'utf8', env: ENV }).replace(/\r?\n$/, '');
const read = (p) => fs.readFileSync(path.join(me, p), 'utf8');

const lines = (arr) => arr.map((x) => x + '\n').join('');
const OLD = lines(['const v1 = 1;', 'const v2 = 2;', 'const v3 = 3;', 'const v4 = 4;', 'const v5 = 5;', 'const v6 = 6;', 'const v7 = 7;', 'const v8 = 8;']);
// 改 v2、刪 v5、在最後加 v9
const NEW = lines(['const v1 = 1;', 'const v2 = 20;', 'const v3 = 3;', 'const v4 = 4;', 'const v6 = 6;', 'const v7 = 7;', 'const v8 = 8;', 'const v9 = 9;']);
fs.mkdirSync(me, { recursive: true });
G('init', '-q', '-b', 'main'); G('config', 'core.autocrlf', 'false');
fs.writeFileSync(path.join(me, 'app.js'), OLD);
fs.writeFileSync(path.join(me, 'b.txt'), 'b1\nb2\n');
G('add', '.'); G('commit', '-qm', 'c1');
fs.writeFileSync(path.join(me, 'app.js'), NEW);
fs.writeFileSync(path.join(me, 'b.txt'), 'b1\nB2\n'); G('add', 'b.txt');
const index0 = G('ls-files', '-s');

const abs = (p) => (p ? path.join(me, p) : me);
const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore' });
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
    return window.webgit.openWithFs(window.bridgeFs, 'proj');
  });
  await page.waitForSelector('#app:not([hidden])');
  const idle = () => page.waitForFunction("document.getElementById('busy').hidden");
  /** 等檔案(或 git 的狀態)變成預期的樣子,再等畫面重畫完 */
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (fn()) { await page.waitForTimeout(120); await idle(); return true; } await page.waitForTimeout(50); }
    console.log('    (等不到:', what, ')');
    return false;
  };
  const row = (text) => page.locator('#diff tr.lr', { hasText: text });
  const rowBtn = async (text) => { await row(text).hover(); await row(text).locator('.lr-btn').click(); };
  const rv = async (text) => (await row(text).getAttribute('class')).split(' ').includes('rv');
  let clicks = 0;

  await idle();
  await page.locator('#files li[data-area="changes"][data-path="app.js"]').click(); await idle();
  check('未暫存的 app.js:3 列可以還原(改 v2、刪 v5、加 v9)', (await page.locator('#diff tr.lr').count()) === 3, String(await page.locator('#diff tr.lr').count()));
  check('每一列前面都有按鈕', (await page.locator('#diff tr.lr .lr-btn').count()) === 3);

  console.log('== 點一下還原、再點一下恢復');
  clicks = 0;
  await rowBtn('const v9 = 9;'); clicks++;
  check(`還原新增的 v9:${clicks} 下,檔案裡沒有 v9 了`, await until(() => read('app.js') === NEW.replace('const v9 = 9;\n', ''), 'v9 拿掉'), read('app.js'));
  check('那一列標成已還原(劃掉),上面寫「已還原 1 行」', (await rv('const v9 = 9;')) && (await page.innerText('#diff-file')).includes('已還原 1 行'));
  check('提示裡有「復原」', (await page.innerText('#toast')).includes('已還原 1 行') && (await page.locator('#toast .toast-act').count()) === 1);
  await rowBtn('const v9 = 9;');
  check('再點一下:恢復成新的,檔案和原本一模一樣', await until(() => read('app.js') === NEW, '恢復 v9'), read('app.js'));
  check('那一列不再是已還原', !(await rv('const v9 = 9;')));

  console.log('== 拖曳行號選好幾行');
  const nCell = (text) => row(text).locator('td.n').first();
  const box1 = await nCell('const v2 = 20;').boundingBox(), box2 = await nCell('const v5 = 5;').boundingBox();
  await page.mouse.move(box1.x + box1.width / 2, box1.y + box1.height / 2);
  await page.mouse.down();
  await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2, { steps: 5 });
  await page.mouse.up();
  check('拖曳:選了 2 行,底下出現「已選 2 行」', (await page.locator('#diff tr.lr.sel').count()) === 2 && (await page.innerText('.lr-bar')).includes('已選 2 行'), await page.innerText('.lr-bar').catch(() => ''));
  await page.locator('.lr-bar button', { hasText: '還原成舊的' }).click();
  check('一起還原:v2 改回 2、v5 放回來,v9 還在', await until(() => read('app.js') === OLD + 'const v9 = 9;\n', '還原 2 行'), read('app.js'));
  check('暫存區沒有被動到', G('ls-files', '-s') === index0);

  console.log('== 頂端「復原」');
  await page.click('#btn-undo-list');
  await page.waitForSelector('#menu:not([hidden])');
  const menu = await page.innerText('#menu');
  check('操作紀錄裡有「還原 app.js 的 2 行」', menu.includes('還原 app.js 的 2 行'), menu);
  await page.keyboard.press('Escape');
  await page.click('#btn-undo');
  check('按「復原」:回到還原之前,檔案和原本一模一樣', await until(() => read('app.js') === NEW, '復原'), read('app.js'));
  await idle();
  check('復原後還停在 app.js,三列都不是已還原', (await page.locator('#diff tr.lr').count()) === 3 && (await page.locator('#diff tr.lr.rv').count()) === 0);

  console.log('== Shift 點選、全部還原後再恢復一行');
  await nCell('const v2 = 20;').click();
  await nCell('const v9 = 9;').click({ modifiers: ['Shift'] });
  check('Shift 點選:選了 3 行', (await page.locator('#diff tr.lr.sel').count()) === 3);
  await page.locator('.lr-bar button', { hasText: '還原成舊的' }).click();
  check('全部還原:檔案和上次 commit 一模一樣,git 認為沒有修改', await until(() => read('app.js') === OLD, '全部還原') && G('status', '--porcelain', 'app.js') === '', G('status', '--porcelain', 'app.js'));
  check('檔案從清單裡消失,但 diff 還在,三列都是已還原', (await page.locator('#files li[data-area="changes"][data-path="app.js"]').count()) === 0 && (await page.locator('#diff tr.lr.rv').count()) === 3);
  await rowBtn('const v5 = 5;');
  check('再點 v5 那一列:只恢復那一行(v5 又被刪掉)', await until(() => read('app.js') === OLD.replace('const v5 = 5;\n', ''), '恢復 v5'), read('app.js'));
  await page.click('#btn-undo');
  await until(() => read('app.js') === OLD, '復原 1');
  await page.click('#btn-undo');
  check('連按兩次「復原」:回到最一開始的修改', await until(() => read('app.js') === NEW, '復原 2'), read('app.js'));
  check('從頭到尾暫存區都沒變', G('ls-files', '-s') === index0);

  console.log('== 鍵盤');
  await row('const v5 = 5;').locator('.lr-btn').focus();
  await page.keyboard.press('Enter');
  check('Tab 到按鈕按 Enter:還原 v5', await until(() => read('app.js') === NEW.replace('const v6', 'const v5 = 5;\nconst v6'), '鍵盤還原'), read('app.js'));
  await row('const v5 = 5;').locator('.lr-btn').focus();
  await page.keyboard.press('Enter');
  check('再按一次 Enter:恢復', await until(() => read('app.js') === NEW, '鍵盤恢復'), read('app.js'));

  console.log('== 已暫存的修改(單欄)');
  await page.locator('#files li[data-area="staged"][data-path="b.txt"]').click(); await idle();
  await page.click('#mode-unified'); await idle();
  check('單欄:刪除和新增各一列', (await page.locator('#diff tr.lr').count()) === 2);
  // hasText 用字串時不分大小寫(b2 也會比對到 B2),這裡用正規表示式
  const u1 = await row(/b2/).locator('td.n').first().boundingBox(), u2 = await row(/B2/).locator('td.n').first().boundingBox();
  await page.mouse.move(u1.x + 5, u1.y + u1.height / 2); await page.mouse.down();
  await page.mouse.move(u2.x + 5, u2.y + u2.height / 2, { steps: 4 }); await page.mouse.up();
  check('單欄選了刪除和新增兩列:算成改過的 1 行', (await page.innerText('.lr-bar')).includes('已選 1 行'), await page.innerText('.lr-bar'));
  await page.locator('.lr-bar button', { hasText: '還原成舊的' }).click();
  check('已暫存的 B2 還原:暫存區回到 b2', await until(() => G('show', ':b.txt') === 'b1\nb2', '暫存區'), G('show', ':b.txt'));
  check('工作檔沒有被動到,B2 變成未暫存的修改', read('b.txt') === 'b1\nB2\n' && G('status', '--porcelain', 'b.txt') === ' M b.txt', G('status', '--porcelain', 'b.txt'));
  await page.click('#btn-undo');
  check('「復原」:B2 又回到暫存區', await until(() => G('show', ':b.txt') === 'b1\nB2', '復原暫存區') && G('status', '--porcelain', 'b.txt') === 'M  b.txt', G('status', '--porcelain', 'b.txt'));
  check('git fsck 沒有問題', (() => { try { G('fsck', '--strict', '--no-progress'); return true; } catch { return false; } })());
  check('沒有頁面錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
