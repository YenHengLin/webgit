// 視覺品質檢查(Node Playwright):在真的瀏覽器裡量每個畫面上「看得到的文字」與「可以按的東西」。
//   1. 文字對比:每段文字和它實際的底色(往上疊半透明背景、乘上 opacity)比,WCAG AA:一般字 ≥ 4.5、大字 ≥ 3。
//   2. 字級:沒有小於 12px 的字。
//   3. 點擊目標:按鈕、勾選框、選單項目至少 24×24(WCAG 2.2 AA 2.5.8);拖曳分隔線、文字中的連結除外。
// 深色、淺色兩種主題,畫面:歡迎頁、「在這裡開始用 git」、變更 + diff、逐行還原、樹狀檔案清單(含篩選)、做完動作(復原提示)、操作紀錄、展開的 commit、右鍵選單、設定視窗、有修改時切換分支。截圖存到 tests/screenshots/design-*.png。
// 用法: node tests/ui_design_test.mjs [--report]   --report 只印數字不判定(改版前後對比用)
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
const REPORT = process.argv.includes('--report');
const PORT = 9300 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-design-'));
const dir = path.join(root, 'demo');
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Mei', GIT_AUTHOR_EMAIL: 'm@x', GIT_COMMITTER_NAME: 'Mei', GIT_COMMITTER_EMAIL: 'm@x' } }).replace(/\n$/, '');
const put = (p, t) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), t); };
fs.mkdirSync(dir);
git('init', '-q', '-b', 'main'); git('config', 'core.autocrlf', 'false');
put('src/app.js', 'let a = 1;\nlet b = 2;\nconsole.log(a + b);\n'); put('README.md', '# demo\n');
git('add', '.'); git('commit', '-qm', '第一個 commit');
git('checkout', '-qb', 'feature/login'); put('src/login.js', 'export const login = () => true;\n'); git('add', '.'); git('commit', '-qm', '新增登入');
git('checkout', '-q', 'main'); put('README.md', '# demo\n\n說明\n'); git('commit', '-qam', '補 README');
git('merge', '-q', '--no-ff', 'feature/login', '-m', 'Merge feature/login');
put('src/app.js', 'let a = 1;\nlet b = 3;\nconsole.log(a + b);\n'); git('commit', '-qam', '改 b', '-m', '把 b 改成 3,讓總和變 4');
git('tag', 'v0.1');
git('checkout', '-qb', 'feature/search'); put('src/search.js', 'export const search = (q) => q;\n'); git('add', '.'); git('commit', '-qm', '搜尋功能草稿');
git('checkout', '-q', 'main');
put('src/app.js', 'let a = 1;\nlet b = 3;\nlet c = a + b;\nconsole.log(c);\n'); put('notes.txt', 'todo\n');
put('README.md', '# demo\n\n說明文字\n'); git('add', 'README.md');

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

/** 在頁面裡量:回傳 {texts, low:[...], small:[...], tiny:[...]} */
function audit(scope) {
  const base = scope ? document.querySelector(scope) : document.body;
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (s) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = s; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (top, bot) => { const a = top[3]; return [0, 1, 2].map((i) => top[i] * a + bot[i] * (1 - a)).concat(1); };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
    for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.visibility === 'hidden' || s.display === 'none' || +s.opacity === 0) return false; if (e.getAttribute('aria-hidden') === 'true') return false; }
    return true;
  };
  const bgOf = (el) => {
    const stack = [];
    for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3] > 0) stack.push(c); if (c[3] >= 1) break; }
    // dialog / 選單在最上層:它們自己有不透明底色,上面的迴圈已經停下來
    let bg = rgba(getComputedStyle(document.body).backgroundColor);
    for (const c of stack.reverse()) bg = over(c, bg);
    return bg;
  };
  const opacityOf = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) o *= +getComputedStyle(e).opacity; return o; };
  const disabled = (el) => !!el.closest('button:disabled, [aria-disabled="true"], input:disabled, select:disabled, textarea:disabled');
  const name = (el) => { const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 30); return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + [...el.classList].join('.') : ''} 「${t}」`; };
  const texts = [], low = [], small = [];
  const seen = new Set();
  const walker = document.createTreeWalker(base, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.textContent.trim()) continue;
    const el = n.parentElement;
    if (!el || seen.has(el) || el.closest('svg, script, style, noscript, option, .sr-only')) continue;
    seen.add(el);
    if (!visible(el) || disabled(el)) continue;
    const s = getComputedStyle(el);
    const size = parseFloat(s.fontSize), bold = +s.fontWeight >= 700;
    const bg = bgOf(el);
    const fg = rgba(s.color); fg[3] *= opacityOf(el);
    const r = ratio(over(fg, bg), bg);
    const large = size >= 24 || (bold && size >= 18.66);
    texts.push(r);
    if (r < (large ? 3 : 4.5) - 0.005) low.push(`${name(el)} ${r.toFixed(2)}`);
    if (size < 12 - 0.01) small.push(`${name(el)} ${size}px`);
  }
  const tiny = [];
  for (const el of base.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=menuitem], [role=checkbox], [tabindex="0"]')) {
    if (!visible(el) || el.matches('[role=separator]') || el.closest('p, .op-body')) continue;
    const r = el.getBoundingClientRect();
    if (Math.min(r.width, r.height) < 24 - 0.5) tiny.push(`${name(el)} ${Math.round(r.width)}×${Math.round(r.height)}`);
  }
  texts.sort((a, b) => a - b);
  return { n: texts.length, min: +(texts[0] ?? 0).toFixed(2), median: +(texts[texts.length >> 1] ?? 0).toFixed(2), low, small, tiny };
}

const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore' });
const browser = await chromium.launch();
const summary = [];
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
    await page.evaluate(() => document.fonts.ready);
    const shot = (n) => page.screenshot({ path: path.join(here, 'screenshots', `design-${theme}-${n}.png`) });
    const measure = async (screen, scope) => {
      await page.waitForTimeout(screen === 'welcome' ? 1800 : 250); // 等進場動畫(歡迎頁的線圖約 1.5 秒畫完)
      const m = await page.evaluate(audit, scope);
      summary.push({ theme, screen, ...m });
      await shot(screen);
    };
    await measure('welcome');

    // 選到還沒用 git 的資料夾:「在這裡開始用 git」對話框
    await page.evaluate(async () => {
      const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('plain', { create: true });
      window.webgit.openFolder(d);
    });
    await page.waitForSelector('#dlg-repos[open]');
    await measure('init', '#dlg-repos');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#dlg-repos:not([open])', { state: 'attached' });

    await page.evaluate(async (files) => {
      const opfs = await navigator.storage.getDirectory();
      const d0 = await opfs.getDirectoryHandle('demo', { create: true });
      for (const { p, b64 } of files) {
        const parts = p.split('/');
        let d = d0;
        for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
        const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
        await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        await w.close();
      }
      await window.webgit.openFolder(d0);
    }, filesOf(dir));
    await page.waitForSelector('#app:not([hidden])');
    await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length > 0 && document.getElementById('busy').hidden");
    const idle = () => page.waitForFunction("document.getElementById('busy').hidden");
    await page.locator('#files li[data-path="src/app.js"]').click(); await idle();
    await measure('changes');

    // 逐行還原:還原一行(劃掉、上面寫「已還原 1 行」),再選兩行(底下出現「已選 2 行」的工具列,還原和恢復都有)
    {
      const rows = page.locator('#diff tr.lr');
      await rows.first().hover();
      await rows.first().locator('.lr-btn').click();
      await page.waitForSelector('#diff tr.lr.rv'); await idle();
      await page.locator('#diff tr.lr').nth(0).locator('td.n').first().click();
      await page.locator('#diff tr.lr').nth(1).locator('td.n').first().click({ modifiers: ['Shift'] });
      await page.locator('#diff tr.lr').nth(1).hover();
      await page.waitForSelector('.lr-bar:not([hidden])');
      await measure('linerev');
      await page.click('#btn-undo');
      await page.waitForFunction(() => !document.querySelector('#diff tr.lr.rv')); await idle();
    }

    // 樹狀檔案清單:資料夾列(改動數、暫存 / 還原按鈕),篩選框有字;量完切回平鋪
    {
      await page.click('#mode-tree');
      await page.waitForSelector('#files li.dir');
      await page.locator('#files li.dir').first().hover();
      await measure('filetree');
      await page.fill('#file-filter', 'app');
      await page.waitForTimeout(200);
      await measure('filetree-filter');
      await page.fill('#file-filter', '');
      await page.click('#mode-flat');
      await page.waitForTimeout(200);
    }

    // 做了一個動作:提示裡有「復原」,頂端的復原按鈕可以按;▾ 打開操作紀錄
    await page.locator('#files li[data-path="src/app.js"] button.danger').click();
    await page.waitForSelector('#toast .toast-act');
    await idle();
    await measure('undo');
    await page.click('#btn-undo-list');
    await page.waitForSelector('#menu:not([hidden])');
    await measure('history');
    await page.keyboard.press('Escape');
    const seq = await page.evaluate(() => window.webgit.state.opSeq || 0);
    await page.click('#btn-undo');
    await page.waitForFunction((s) => (window.webgit.state.opSeq || 0) > s, seq); await idle();

    await page.locator('#log .row[data-oid]').nth(1).click(); await idle();
    await page.locator('#files li[data-path]').first().click(); await idle();
    await measure('commit');

    await page.locator('#log .row[data-oid]').nth(2).click({ button: 'right' });
    await page.waitForSelector('#menu:not([hidden])');
    await measure('menu');
    await page.keyboard.press('Escape');

    await page.click('#btn-settings');
    await page.waitForSelector('#dlg-settings[open]');
    await measure('settings', '#dlg-settings'); // 對話框開著時後面的畫面變暗、不能操作,只量對話框
    await page.keyboard.press('Escape');

    // 有修改時切到別的分支:提示裡有「改成帶過去」,main 旁邊標著「N 個修改」
    await page.waitForSelector('#dlg-settings:not([open])', { state: 'attached' });
    await page.locator('#branches li[data-ref="refs/heads/feature/search"]').dblclick();
    await page.waitForSelector('#branches li[data-ref="refs/heads/main"] .parked');
    await idle();
    await measure('switch');
    check(`${theme}:沒有頁面錯誤`, !errors.length, errors.join('\n'));
    await page.close();
  }

  console.log('\n畫面            文字數  最低對比  中位數  對比不足  小於12px  點擊目標<24');
  for (const s of summary) console.log(`${(s.theme + '/' + s.screen).padEnd(16)} ${String(s.n).padStart(5)}  ${s.min.toFixed(2).padStart(7)}  ${s.median.toFixed(2).padStart(6)}  ${String(s.low.length).padStart(7)}  ${String(s.small.length).padStart(8)}  ${String(s.tiny.length).padStart(10)}`);
  const all = (k) => [...new Set(summary.flatMap((s) => s[k].map((x) => `${s.theme}: ${x}`)))]; // 同一個元素出現在好幾個畫面只算一次
  const totals = { low: all('low'), small: all('small'), tiny: all('tiny') };
  console.log(`合計:對比不足 ${totals.low.length}、小於 12px ${totals.small.length}、點擊目標太小 ${totals.tiny.length}`);
  console.log(JSON.stringify({ min: Math.min(...summary.map((s) => s.min)), low: totals.low.length, small: totals.small.length, tiny: totals.tiny.length }));
  if (REPORT) {
    for (const [k, v] of Object.entries(totals)) if (v.length) console.log(`\n[${k}]\n  ` + v.join('\n  '));
  } else {
    check('所有文字對比達 WCAG AA(一般 4.5、大字 3)', !totals.low.length, '\n    ' + totals.low.slice(0, 40).join('\n    '));
    check('沒有小於 12px 的字', !totals.small.length, '\n    ' + totals.small.slice(0, 40).join('\n    '));
    check('按鈕、勾選框、選單項目至少 24×24', !totals.tiny.length, '\n    ' + totals.tiny.slice(0, 40).join('\n    '));
  }
} finally {
  await browser.close(); srv.kill();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
