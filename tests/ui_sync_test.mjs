// SSH 遠端模式的 Fetch / Pull / Push 瀏覽器測試(Node Playwright)。
// Linux / macOS 直接用本機 sh;Windows 用 WSL(WEBGIT_WSL=發行版名稱,預設 Ubuntu22.04),比照 tests/remote_git.mjs。
// 流程:bare 「伺服器」+ 兩份 clone → 在 UI 看 ahead/behind、按 Push / Fetch / Pull,最後用 git CLI 驗證。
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
const PORT = 8890 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
// Windows 用 WSL;Linux / macOS 直接用本機的 sh(serve.py 的 WEBGIT_SSH_CMD=local)
const native = process.platform !== 'win32' && !process.env.WEBGIT_WSL;
const distro = process.env.WEBGIT_WSL || 'Ubuntu22.04';
const sh = (cmd) => (native
  ? execFileSync('sh', ['-c', cmd], { encoding: 'utf8' })
  : execFileSync('wsl', ['-d', distro, '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, WSLENV: '' } })).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const G = (d, a) => sh(`cd '${d}' && ${ENV} git ${a} 2>&1`);
const commit = (d, f, t, m) => { sh(`printf '${t}\\n' > '${d}/${f}'`); G(d, `add '${f}'`); G(d, `commit -qm '${m}'`); };

const root = sh('mktemp -d /tmp/webgit-uisync-XXXXXX');
const bare = `${root}/server.git`, me = `${root}/me`, peer = `${root}/peer`;
sh(`git init -q --bare -b main '${bare}' && git clone -q '${bare}' '${peer}' 2>/dev/null`);
G(peer, 'config user.name P'); G(peer, 'config user.email p@x');
commit(peer, 'a.txt', 'a', 'base'); G(peer, 'push -q -u origin main');
sh(`git clone -q '${bare}' '${me}' 2>/dev/null`); G(me, 'config user.name M'); G(me, 'config user.email m@x');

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
  await page.fill('#ssh-target', `${native ? 'local' : 'wsl'}:${me}`);
  await page.click('#btn-ssh');
  await page.waitForSelector('#repo-info:not([hidden])');
  const badge = async () => (await page.textContent('#sync-badge')).trim();
  const syncMenu = async (label) => { await page.click('#btn-sync-more'); await page.locator('#menu .menu-item', { hasText: label }).click(); };
  // 每個同步操作做完會把 state.opSeq 加一;refresh 用 busy 結束判斷
  const seq = () => page.evaluate('window.webgit.state.opSeq || 0');
  let last = 0;
  const settle = async () => { await page.waitForFunction(`(window.webgit.state.opSeq || 0) > ${last}`, null, { timeout: 30000 }); last = await seq(); await page.waitForTimeout(100); };
  // Fetch 會先跳出選分支的對話框(upstream 預設勾著),按「抓取勾選的分支」
  const doFetch = async () => { await syncMenu('Fetch'); await page.waitForSelector('#dlg-fetch[open]'); await page.click('#fetch-ok'); await settle(); };
  const refreshNow = async () => { await page.click('#btn-refresh'); await page.waitForTimeout(600); };

  await page.waitForFunction("document.querySelector('#sync-badge').textContent.trim() !== ''");
  last = await seq();
  check('SSH 模式顯示「同步」按鈕(Fetch / Pull / Push 收在 ▾)', await page.isVisible('#btn-sync') && await page.isVisible('#btn-sync-more'));
  await page.click('#btn-sync-more');
  check('▾ 選單有 Fetch / Pull / Push', /Fetch/.test(await page.innerText('#menu')) && /Pull/.test(await page.innerText('#menu')) && /Push/.test(await page.innerText('#menu')), await page.innerText('#menu'));
  await page.keyboard.press('Escape');
  check('剛 clone:標記 ↑0 ↓0', (await badge()) === '↑0 ↓0', await badge());

  commit(me, 'm1.txt', 'm1', 'mine 1');
  await refreshNow();
  check('本機多一個 commit:↑1 ↓0', (await badge()) === '↑1 ↓0', await badge());
  await syncMenu('Push'); await settle();
  check('按 Push:遠端收到、標記回到 ↑0', G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD') && (await badge()) === '↑0 ↓0', await badge());
  check('Push 後出現成功提示', /Push 完成/.test(await page.textContent('#toast')), await page.textContent('#toast'));

  G(peer, 'pull -q --no-rebase'); commit(peer, 'p1.txt', 'p1', 'peer 1'); G(peer, 'push -q');
  await doFetch();
  check('按 Fetch:標記 ↓1', (await badge()) === '↑0 ↓1', await badge());
  await syncMenu('Pull'); await settle();
  check('按 Pull:快轉到遠端、標記 ↑0 ↓0', G(me, 'rev-parse HEAD') === G(bare, 'rev-parse main') && (await badge()) === '↑0 ↓0', await badge());

  // Push 被拒:同事先推了,我 Fetch 前就 Push
  G(peer, 'pull -q --no-rebase'); commit(peer, 'p2.txt', 'p2', 'peer 2'); G(peer, 'push -q');
  commit(me, 'm2.txt', 'm2', 'mine 2');
  await refreshNow();
  await syncMenu('Push'); await settle();
  const t = await page.textContent('#toast');
  check('Push 被拒:顯示中文說明', /被拒絕/.test(t) && /Pull/.test(t), t);

  // 分岔 → Pull 跳出選擇對話框(合併)
  await doFetch();
  check('分岔:標記 ↑1 ↓1', (await badge()) === '↑1 ↓1', await badge());
  await syncMenu('Pull');
  await page.waitForSelector('#dlg-op[open]');
  check('分岔時 Pull 有選擇對話框', /分岔/.test(await page.textContent('#op-title')));
  await page.click('#op-ok'); await settle();
  check('合併後:merge commit、↑2 ↓0', G(me, 'log -1 --format=%P').split(' ').length === 2 && (await badge()) === '↑2 ↓0', await badge());
  await syncMenu('Push'); await settle();
  check('再 Push:遠端 = 本機', G(bare, 'rev-parse main') === G(me, 'rev-parse HEAD'));

  // 新分支:未推送 → Push 建立 upstream
  G(me, 'checkout -qb topic'); commit(me, 't.txt', 't', 'topic 1');
  await refreshNow();
  check('新分支標記「未推送」', (await badge()) === '未推送', await badge());
  await syncMenu('Push'); await settle();
  check('Push 建立 upstream', G(me, 'rev-parse --abbrev-ref topic@{u}') === 'origin/topic' && (await badge()) === '↑0 ↓0', await badge());

  // ---------- 一鍵「同步」:抓取 → 合併 → 推送
  const toastText = async () => (await page.textContent('#toast')).trim();
  const sync = async () => { await page.click('#btn-sync'); await settle(); };
  commit(me, 't2.txt', 't2', 'topic 2');
  await refreshNow();
  await sync();
  check('同步(只有本機新 commit):推上去', G(bare, 'rev-parse topic') === G(me, 'rev-parse HEAD') && (await badge()) === '↑0 ↓0' && /同步完成/.test(await toastText()) && /推送了 1 個 commit/.test(await toastText()), await toastText());
  sh(`cd '${peer}' && git fetch -q origin && git checkout -q -b topic origin/topic`);
  commit(peer, 'pt.txt', 'pt', 'peer topic'); G(peer, 'push -q origin topic');
  await sync();
  check('同步(遠端有新 commit,不用先 Fetch):拿進來', G(me, 'rev-parse HEAD') === G(bare, 'rev-parse topic') && (await badge()) === '↑0 ↓0' && /拿到 1 個新的 commit/.test(await toastText()), await toastText());
  commit(peer, 'pt2.txt', 'pt2', 'peer topic 2'); G(peer, 'push -q origin topic');
  commit(me, 't3.txt', 't3', 'topic 3');
  await refreshNow();
  await page.click('#btn-sync');
  await page.waitForSelector('#dlg-op[open]');
  check('同步(分岔):先問要合併還是 rebase', /分岔/.test(await page.textContent('#op-title')) && (await page.textContent('#op-ok')).includes('合併並同步'), await page.textContent('#op-title'));
  await page.click('#op-ok'); await settle();
  check('同步(分岔):合併後自動推上去', G(me, 'log -1 --format=%P').split(' ').length === 2 && G(bare, 'rev-parse topic') === G(me, 'rev-parse HEAD') && (await badge()) === '↑0 ↓0', [await badge(), await toastText()].join(' / '));
  check('同步(分岔):提示拿到和推送的數量', /拿到 1 個新的 commit/.test(await toastText()) && /推送了 2 個 commit/.test(await toastText()), await toastText());
  await sync();
  check('同步(已經是最新):說明沒有要同步的', /已經是最新的/.test(await toastText()), await toastText());
  G(me, 'checkout -qb topic2'); commit(me, 'u.txt', 'u', 'topic2 1');
  await refreshNow();
  await sync();
  check('同步(新分支):推上去並建立 upstream', G(me, 'rev-parse --abbrev-ref topic2@{u}') === 'origin/topic2' && (await badge()) === '↑0 ↓0', await badge());
  // 有衝突:停下來,不推送
  G(me, 'checkout -q topic');
  sh(`cd '${peer}' && git pull -q --no-rebase origin topic`);
  commit(peer, 'c.txt', 'peer', 'peer c'); G(peer, 'push -q origin topic');
  commit(me, 'c.txt', 'mine', 'mine c');
  await refreshNow();
  const remoteBefore = G(bare, 'rev-parse topic');
  await page.click('#btn-sync');
  await page.waitForSelector('#dlg-op[open]');
  await page.click('#op-ok'); await settle();
  check('同步(有衝突):停下來讓你處理,沒有推送', G(bare, 'rev-parse topic') === remoteBefore && /衝突/.test(await toastText()) && (await page.isVisible('#merge-banner')), await toastText());
  G(me, 'merge --abort');
  await refreshNow();

  check('頁面沒有 JS 錯誤', errors.length === 0, errors.join('\n'));
  await page.screenshot({ path: path.join(here, 'screenshots', 'sync.png') }).catch(() => {});
  check('本機 fsck', (() => { try { G(me, 'fsck --strict'); return true; } catch { return false; } })());
} finally {
  await browser.close();
  srv.kill();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
