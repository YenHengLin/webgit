// 「最近開過」的資料夾:兩個不同位置、同名的資料夾(x/app、y/app)要分開記住,
// 點了開的是對的那一個,同步路徑也不能共用。用瀏覽器的 OPFS 建真的資料夾 handle(資料夾選擇器無法自動化)。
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
const PORT = 9000 + Math.floor(Math.random() * 50);
let pass = 0, fail = 0;
const check = (n, c, d = '') => (c ? (pass++, console.log('  ✓', n)) : (fail++, console.log('  ✗', n, d)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' } }).trim();

// 兩個同名的 repo,內容與 origin 不同
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-recent-'));
const make = (sub, origin, file) => {
  const d = path.join(root, sub, 'app');
  fs.mkdirSync(d, { recursive: true });
  git(d, 'init', '-q', '-b', 'main'); git(d, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(d, file), `${file}\n`); git(d, 'add', '.'); git(d, 'commit', '-qm', `commit in ${sub}`);
  git(d, 'remote', 'add', 'origin', origin);
  return d;
};
const dirs = { x: make('x', 'git@github.com:alice/app.git', 'alice.txt'), y: make('y', 'https://github.com/bob/app', 'bob.txt') };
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
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");

  // 把兩個 repo 複製進 OPFS 的 x/app、y/app,再記進「最近開過」(= 用資料夾選擇器各開一次)
  await page.evaluate(async (all) => {
    const opfs = await navigator.storage.getDirectory();
    const { rememberHandle } = await import('./fsa.js');
    for (const [sub, files] of Object.entries(all)) {
      const app = await (await opfs.getDirectoryHandle(sub, { create: true })).getDirectoryHandle('app', { create: true });
      for (const { p, b64 } of files) {
        const parts = p.split('/');
        let d = app;
        for (const seg of parts.slice(0, -1)) d = await d.getDirectoryHandle(seg, { create: true });
        const w = await (await d.getFileHandle(parts.at(-1), { create: true })).createWritable();
        await w.write(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        await w.close();
      }
      await rememberHandle(app);
    }
  }, { x: filesOf(dirs.x), y: filesOf(dirs.y) });

  const recentButtons = () => page.locator('#recent button', { hasText: 'app' });
  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  check('兩個同名的資料夾都留在「最近開過」', (await recentButtons().count()) === 2, await page.innerText('#recent'));
  check('還沒開過、沒有 origin 資訊時,同名的附上次開啟時間來分辨', (await page.locator('#recent .recent-hint').count()) === 2, await page.innerText('#recent'));

  // 開第一個(最後記住的 y/app)→ 確認開的是 bob 的
  await recentButtons().first().click();
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction('window.webgit.state.status');
  const opened1 = await page.evaluate(() => ({ id: window.webgit.state.recentId, origin: window.webgit.state.repo.config['remote.origin.url'] }));
  check('點第一個:開的是 y/app(bob)', opened1.origin === 'https://github.com/bob/app', JSON.stringify(opened1));

  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  check('開過之後附上 origin 的 owner/repo', (await page.innerText('#recent')).includes('bob/app'), await page.innerText('#recent'));
  // 開另一個(x/app)
  await page.locator('#recent button', { hasNotText: 'bob/app' }).filter({ hasText: 'app' }).first().click();
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction('window.webgit.state.status');
  const opened2 = await page.evaluate(() => ({ id: window.webgit.state.recentId, origin: window.webgit.state.repo.config['remote.origin.url'] }));
  check('點另一個:開的是 x/app(alice)', opened2.origin === 'git@github.com:alice/app.git', JSON.stringify(opened2));
  check('兩個資料夾的 id 不同(同步路徑等設定不會共用)', opened1.id && opened2.id && opened1.id !== opened2.id, JSON.stringify([opened1.id, opened2.id]));

  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  const txt = await page.innerText('#recent');
  check('重新開啟同一個資料夾不會變成兩筆:仍然只有 2 個', (await recentButtons().count()) === 2 && txt.includes('alice/app') && txt.includes('bob/app'), txt);
  check('最近開的排第一個', (await recentButtons().first().innerText()).includes('alice/app'), await recentButtons().first().innerText());
  await page.screenshot({ path: path.join(here, 'screenshots', '9-recent-same-name.png') });

  // 舊版只存 handle 的資料:讀得出來,開過一次後補上 id
  await page.evaluate(async () => {
    const opfs = await navigator.storage.getDirectory();
    const old = await (await opfs.getDirectoryHandle('x')).getDirectoryHandle('app');
    const db = await new Promise((res, rej) => { const r = indexedDB.open('webgit', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res) => { const t = db.transaction('handles', 'readwrite'); t.objectStore('handles').put([old], 'recent'); t.oncomplete = res; });
  });
  await page.reload();
  await page.waitForSelector('#recent-wrap:not([hidden])');
  check('舊版格式(只存 handle)仍然顯示', (await recentButtons().count()) === 1);
  check('沒有頁面錯誤', errors.length === 0, errors.join('\n'));
} finally {
  await browser.close();
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已結束 */ } }
  else srv.kill();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${pass} 通過, ${fail} 失敗`);
process.exit(fail ? 1 : 0);
