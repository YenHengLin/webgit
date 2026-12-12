// Fetch / Pull / Push 的瀏覽器 UI 測試(Playwright,Node 版;Linux / macOS 用本機 sh 模擬 SSH 遠端)。
// 用法: node tests/ui_sync_test.mjs
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { startServe } from './remote_helper.mjs';
import { remoteConfig } from '../web/remotefs.js';

const { chromium } = createRequire(import.meta.url)('playwright');
let pass = 0, fail = 0;
const check = (name, cond, detail = '') => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, detail); } };
const sh = (cmd) => execFileSync('sh', ['-c', cmd], { encoding: 'utf8' }).replace(/\n$/, '');
const ENV = 'GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x';
const root = sh('mktemp -d /tmp/webgit-ui-sync-XXXXXX');
const A = `${root}/a`, B = `${root}/b`, O = `${root}/o.git`;
const G = (d, a) => sh(`cd '${d}' && ${ENV} git ${a}`);
const serve = await startServe({ ssh: 'local' });
const browser = await chromium.launch();
try {
  sh(`git init -q --bare -b main '${O}' && git clone -q '${O}' '${A}' 2>/dev/null && git clone -q '${O}' '${B}' 2>/dev/null`);
  for (const d of [A, B]) G(d, 'config user.name T'), G(d, 'config user.email t@x');
  sh(`cd '${A}' && echo 1 > f.txt && git add f.txt && ${ENV} git commit -qm c1 && git push -q -u origin main 2>&1`);
  G(B, 'pull -q origin main');

  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(remoteConfig.base);
  await page.waitForFunction("!document.querySelector('#ssh-target').disabled");
  await page.fill('#ssh-target', `local:${A}`);
  await page.press('#ssh-target', 'Enter');
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForSelector('#sync:not([hidden])');
  const settle = () => page.waitForSelector('#busy[hidden]', { state: 'attached' });
  const toastText = async () => (await page.locator('.toast, #toasts > *').last().innerText().catch(() => ''));
  await settle();
  check('同步區顯示 ✓(與 upstream 一致)', (await page.innerText('#sync-state')).trim() === '✓');

  // 別人推了一個 commit → Fetch → 落後 1
  sh(`cd '${B}' && echo 2 >> f.txt && ${ENV} git commit -qam c2 && git push -q origin main 2>&1`);
  await page.click('#btn-fetch');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('↓1')");
  check('Fetch 後顯示 ↓1', true);
  check('Pull 按鈕標示有東西可拉', await page.locator('#btn-pull.attn').count() === 1);

  // Pull(快轉)
  await page.click('#btn-pull');
  await page.waitForSelector('#dlg-op[open]');
  await page.click('#op-ok');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.trim() === '✓'");
  check('Pull 後本機 HEAD 與遠端相同', G(A, 'rev-parse HEAD') === G(O, 'rev-parse main'));

  // 本機 commit → ↑1 → Push
  sh(`cd '${A}' && echo 3 >> f.txt && ${ENV} git commit -qam c3`);
  await page.click('#btn-refresh');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('↑1')");
  check('本機 commit 後顯示 ↑1', true);
  await page.click('#btn-push');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.trim() === '✓'");
  check('Push 後遠端收到 commit', G(O, 'rev-parse main') === G(A, 'rev-parse HEAD'));

  // 被拒絕:別人先推,我也有新 commit → Push 顯示中文錯誤
  sh(`cd '${B}' && git pull -q origin main && echo b > b.txt && git add b.txt && ${ENV} git commit -qm cb && git push -q origin main 2>&1`);
  sh(`cd '${A}' && echo a > a.txt && git add a.txt && ${ENV} git commit -qm ca`);
  await page.click('#btn-refresh');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('↑1')");
  await page.click('#btn-push');
  await page.waitForFunction("document.body.innerText.includes('遠端有你還沒有的 commit')");
  check('push 被拒絕:顯示中文說明', true);
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('↓1')");
  check('被拒絕後自動 fetch,顯示 ↑1 ↓1', true);

  // 分岔 Pull(合併)
  await page.click('#btn-pull');
  await page.waitForSelector('#dlg-op[open]');
  check('分岔時對話框提供 Rebase 選項', await page.isVisible('#op-check-wrap'));
  await page.click('#op-ok');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('↑2') && !document.querySelector('#sync-state').textContent.includes('↓')");
  check('合併後 ↑2(含 merge commit)', G(A, 'rev-list --merges --count HEAD') === '1');
  await page.screenshot({ path: 'tests/screenshots/8-sync.png' });

  // 沒有 upstream 的新分支:Push 會詢問並設定 upstream
  sh(`cd '${A}' && git checkout -q -b feature`);
  await page.click('#btn-refresh');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.includes('未追蹤')");
  await page.click('#btn-push');
  await page.waitForSelector('#dlg-op[open]');
  await page.click('#op-ok');
  await page.waitForFunction("document.querySelector('#sync-state').textContent.trim() === '✓'");
  check('新分支推送並設定 upstream', G(O, 'rev-parse feature') === G(A, 'rev-parse HEAD') && G(A, 'rev-parse --abbrev-ref @{u}') === 'origin/feature');
  check('fsck', (() => { try { G(A, 'fsck --strict'); G(O, 'fsck --strict'); return true; } catch { return false; } })());
  check('頁面沒有 JS 錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  serve.stop();
  sh(`rm -rf '${root}'`);
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
