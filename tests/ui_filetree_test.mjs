// 檔案清單的平鋪 / 樹狀、篩選、鍵盤操作,和整個資料夾暫存、取消暫存、還原(可以復原)。每一步都用 git CLI 驗證。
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
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-filetree-ui-'));
const me = path.join(root, 'proj');
const G = (...a) => execFileSync('git', a, { cwd: me, encoding: 'utf8', env: ENV }).replace(/\r?\n$/, '');
const read = (p) => fs.readFileSync(path.join(me, p), 'utf8');


const put = (p, s) => { fs.mkdirSync(path.dirname(path.join(me, p)), { recursive: true }); fs.writeFileSync(path.join(me, p), s); };
fs.mkdirSync(me, { recursive: true });
G('init', '-q', '-b', 'main'); G('config', 'core.autocrlf', 'false');
const FILES = ['README.md', 'docs/guide.md', 'src/components/Button.js', 'src/components/Card.js', 'src/util/a.js', 'src/util/b.js', 'pkg/core/lib/x.js'];
for (const f of FILES) put(f, `${f} v1\n`);
G('add', '.'); G('commit', '-qm', 'c1');
// 未暫存:README、Button、Card、a.js、x.js 改過,新檔 src/util/new.js;已暫存:docs/guide.md
for (const f of ['README.md', 'src/components/Button.js', 'src/components/Card.js', 'src/util/a.js', 'pkg/core/lib/x.js']) put(f, `${f} v2\n`);
put('src/util/new.js', 'new\n');
put('docs/guide.md', 'docs/guide.md v2\n'); G('add', 'docs/guide.md');
const index0 = G('ls-files', '-s');
const cached = () => G('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort().join(',');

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
  const openRepo = async () => {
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
  await page.waitForFunction("document.getElementById('busy').hidden");
  };
  await openRepo();
  const idle = () => page.waitForFunction("document.getElementById('busy').hidden");
  /** 等檔案(或 git 的狀態)變成預期的樣子,再等畫面重畫完 */
  const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { if (fn()) { await page.waitForTimeout(120); await idle(); return true; } await page.waitForTimeout(50); }
    console.log('    (等不到:', what, ')');
    return false;
  };
  const ch = (sel = '') => page.locator(`#files .fsec.changes li${sel}`);
  const dirRow = (area, dir) => page.locator(`#files li.dir[data-area="${area}"][data-dir="${dir}"]`);
  const visiblePaths = async (area) => page.$$eval(`#files li[data-area="${area}"][data-path]`, (ls) => ls.map((l) => l.dataset.path));
  const menuText = async () => { await page.click('#btn-undo-list'); await page.waitForSelector('#menu:not([hidden])'); const t = await page.innerText('#menu'); await page.keyboard.press('Escape'); return t; };

  await idle();
  // ---- 預設平鋪
  check('預設是平鋪:沒有資料夾列,「平鋪」按下', (await page.locator('#files li.dir').count()) === 0 && (await page.getAttribute('#mode-flat', 'aria-pressed')) === 'true');
  check('平鋪時列出完整路徑', (await ch('[data-path="src/components/Button.js"] .path').innerText()).includes('src/components/'));
  check('篩選框和切換鈕出現在清單上方', await page.isVisible('#file-filter') && await page.isVisible('#mode-tree'));

  // ---- 切成樹狀
  await page.click('#mode-tree');
  check('切成樹狀:有資料夾列', (await page.locator('#files li.dir').count()) > 0);
  check('只有一層的資料夾合併成一行:pkg/core/lib/', (await dirRow('changes', 'pkg/core/lib/').count()) === 1 && (await dirRow('changes', 'pkg/core/lib/').locator('.dname').innerText()) === 'pkg/core/lib/');
  check('有兩個子資料夾的 src/ 不合併,底下有 components/ 和 util/', (await dirRow('changes', 'src/').count()) === 1 && (await dirRow('changes', 'src/components/').locator('.dname').innerText()) === 'components/' && (await dirRow('changes', 'src/util/').count()) === 1);
  check('資料夾旁顯示改動數:src/ 4 個、components/ 2 個', (await dirRow('changes', 'src/').locator('.n').innerText()) === '4' && (await dirRow('changes', 'src/components/').locator('.n').innerText()) === '2');
  check('樹狀時檔案只寫檔名', (await ch('[data-path="src/components/Button.js"] .path').innerText()) === 'Button.js');
  check('已暫存區也是樹狀(docs/)', (await dirRow('staged', 'docs/').count()) === 1);
  check('記住選擇:localStorage = tree', (await page.evaluate(() => localStorage.getItem('webgit.fileTree'))) === 'tree');

  // ---- 收合 / 展開
  await dirRow('changes', 'src/').click();
  check('點 src/ 收合:底下的檔案不見了', (await dirRow('changes', 'src/').getAttribute('aria-expanded')) === 'false' && !(await visiblePaths('changes')).includes('src/util/a.js'));
  check('收合時改動數還是 4', (await dirRow('changes', 'src/').locator('.n').innerText()) === '4');

  // ---- 重新整理後還是樹狀
  await openRepo(); await idle();
  check('重新整理後還是樹狀', (await page.locator('#files li.dir').count()) > 0 && (await page.getAttribute('#mode-tree', 'aria-pressed')) === 'true');

  // ---- 篩選
  await dirRow('changes', 'src/').click(); // 先收合 src/
  await page.fill('#file-filter', 'card');
  await page.waitForTimeout(250);
  check('篩選 card:只剩 Card.js', JSON.stringify(await visiblePaths('changes')) === '["src/components/Card.js"]', JSON.stringify(await visiblePaths('changes')));
  check('篩選時自動展開符合的資料夾(src/ 原本收合;只剩一條路所以併成 src/components/)', (await dirRow('changes', 'src/components/').getAttribute('aria-expanded')) === 'true');
  check('標題寫出符合幾個:1 / 6', (await page.innerText('#files .fsec.changes h3')).includes('1 / 6'), await page.innerText('#files .fsec.changes h3'));
  check('篩選時按鈕改成「暫存這 1 個」', (await page.innerText('#files .fsec.changes .fsec-head button')) === '暫存這 1 個');
  await page.fill('#file-filter', 'UTIL/');
  await page.waitForTimeout(250);
  check('不分大小寫、可以打路徑:util/ 兩個', JSON.stringify((await visiblePaths('changes')).sort()) === '["src/util/a.js","src/util/new.js"]', JSON.stringify(await visiblePaths('changes')));
  await page.fill('#file-filter', 'zzz');
  await page.waitForTimeout(250);
  check('沒有符合的:說清楚', (await page.innerText('#files')).includes('沒有符合「zzz」的檔案'));
  await page.focus('#file-filter'); await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  check('Esc 清掉篩選,src/ 回到收合', (await page.inputValue('#file-filter')) === '' && (await dirRow('changes', 'src/').getAttribute('aria-expanded')) === 'false');

  // ---- 鍵盤
  await page.focus('#file-filter'); await page.keyboard.press('ArrowDown'); await idle();
  const focused = () => page.evaluate(() => { const a = document.activeElement; return a.dataset.dir || a.dataset.path || a.id; });
  check('篩選框按 ↓ 跳到第一列(已暫存的 docs/)', (await focused()) === 'docs/', await focused());
  await page.keyboard.press('ArrowDown'); await idle();
  check('↓ 到 docs/guide.md,並且選取它', (await focused()) === 'docs/guide.md' && (await page.locator('#files li.sel').getAttribute('data-path')) === 'docs/guide.md');
  for (let i = 0; i < 3; i++) { await page.keyboard.press('ArrowDown'); await idle(); }
  check('繼續 ↓ 到收合的 src/', (await focused()) === 'src/', await focused());
  await page.keyboard.press('ArrowRight'); await idle();
  check('→ 展開 src/', (await dirRow('changes', 'src/').getAttribute('aria-expanded')) === 'true' && (await focused()) === 'src/');
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await idle();
  check('↓↓ 到 Button.js', (await focused()) === 'src/components/Button.js', await focused());
  await page.keyboard.press('ArrowLeft');
  check('← 回到上一層資料夾 components/', (await focused()) === 'src/components/', await focused());
  await page.keyboard.press('ArrowLeft'); await idle();
  check('資料夾上按 ← 收合', (await dirRow('changes', 'src/components/').getAttribute('aria-expanded')) === 'false');
  await page.keyboard.press('ArrowRight'); await idle();
  await page.keyboard.press('ArrowDown'); await idle();
  await page.keyboard.press(' ');
  check('檔案上按空白鍵:暫存 Button.js', await until(() => cached() === 'docs/guide.md,src/components/Button.js', '暫存 Button'), cached());
  await page.locator('#files li[data-area="staged"][data-path="src/components/Button.js"]').focus();
  await page.keyboard.press(' ');
  check('已暫存的檔案上按空白鍵:取消暫存', await until(() => cached() === 'docs/guide.md', '取消暫存 Button'), cached());

  // ---- 整個資料夾暫存 / 取消暫存 / 還原,都能復原
  await dirRow('changes', 'src/components/').hover();
  await dirRow('changes', 'src/components/').locator('button[aria-label^="暫存"]').click();
  check('資料夾的「暫存」:components/ 兩個檔案一起暫存', await until(() => cached() === 'docs/guide.md,src/components/Button.js,src/components/Card.js', '暫存資料夾'), cached());
  check('操作紀錄:「暫存 src/components/ 的 2 個檔案」', (await menuText()).includes('暫存 src/components/ 的 2 個檔案'));
  await page.click('#btn-undo');
  check('「復原」:暫存區回到原本的樣子', await until(() => G('ls-files', '-s') === index0, '復原暫存'), cached());

  await dirRow('changes', 'src/').focus();
  await page.keyboard.press(' ');
  check('資料夾上按空白鍵:src/ 4 個檔案都暫存(含新檔)', await until(() => cached() === 'docs/guide.md,src/components/Button.js,src/components/Card.js,src/util/a.js,src/util/new.js', '空白鍵暫存資料夾'), cached());
  await dirRow('staged', 'src/').hover();
  await dirRow('staged', 'src/').locator('button[aria-label^="取消暫存"]').click();
  check('已暫存區資料夾的「取消暫存」', await until(() => cached() === 'docs/guide.md', '取消暫存資料夾'), cached());
  await page.click('#btn-undo');
  check('「復原」取消暫存:src/ 又回到暫存區', await until(() => cached().includes('src/util/new.js'), '復原取消暫存'), cached());
  await page.click('#btn-undo');
  check('再「復原」一次:回到最初', await until(() => G('ls-files', '-s') === index0, '復原到最初'), cached());

  await dirRow('changes', 'src/util/').hover();
  await dirRow('changes', 'src/util/').locator('button[aria-label^="還原"]').click();
  check('資料夾的「還原」:a.js 回到舊版、新檔刪掉', await until(() => read('src/util/a.js') === 'src/util/a.js v1\n' && !fs.existsSync(path.join(me, 'src/util/new.js')), '還原資料夾'));
  check('其他資料夾沒有被動到', read('src/components/Card.js') === 'src/components/Card.js v2\n');
  check('操作紀錄:「還原 src/util/ 的 2 個檔案」', (await menuText()).includes('還原 src/util/ 的 2 個檔案'));
  await page.click('#btn-undo');
  check('「復原」:a.js 的修改和新檔都回來了', await until(() => fs.existsSync(path.join(me, 'src/util/new.js')) && read('src/util/a.js') === 'src/util/a.js v2\n', '復原還原') && read('src/util/new.js') === 'new\n');

  // ---- commit 歷史的檔案清單也一樣
  await page.locator('#log .row').first().click(); await idle();
  check('commit 的檔案清單也是樹狀', (await page.locator('#files li.dir[data-area="commit"]').count()) > 0 && (await page.locator('#files li[data-area="commit"][data-path]').count()) === FILES.length);
  check('commit 的資料夾沒有暫存按鈕', (await page.locator('#files li.dir[data-area="commit"] button').count()) === 0);
  await page.fill('#file-filter', 'guide');
  await page.waitForTimeout(250);
  check('commit 清單也能篩選', JSON.stringify(await visiblePaths('commit')) === '["docs/guide.md"]');
  await page.fill('#file-filter', '');
  await page.click('#mode-flat');
  check('切回平鋪:commit 清單沒有資料夾列', (await page.locator('#files li.dir').count()) === 0 && (await page.evaluate(() => localStorage.getItem('webgit.fileTree'))) === 'flat');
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
