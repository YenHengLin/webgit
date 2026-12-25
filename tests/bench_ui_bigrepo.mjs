// 大型真實專案在瀏覽器裡的操作計時(本機資料夾模式,經 File System Access API)。
// 用法: node tests/bench_ui_bigrepo.mjs <repo 路徑> [--keep]
//   先把 repo(含工作區)複製進 OPFS(和真的資料夾一樣是 FileSystemDirectoryHandle),再量使用者感受到的時間:
//   開啟到看到歷史、點 commit、點檔案看 diff、重新整理(掃描工作區)、搜尋整個歷史。
// 第一次複製要一點時間;--keep 不清 OPFS,下次直接量(同一個 Playwright profile 才有用,所以預設每次重新複製)。
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { serveFolder } from './bigrepo_helper.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir) { console.log('用法: node tests/bench_ui_bigrepo.mjs <repo 路徑>'); process.exit(1); }
const PORT = 9600 + Math.floor(Math.random() * 50);
const repoSrv = await serveFolder(path.resolve(dir));
const srv = spawn(process.platform === 'win32' ? 'python' : 'python3', [path.join(here, '..', 'serve.py'), String(PORT), '--no-browser'], { stdio: 'ignore' });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webgit-bench-profile-'));
const ctx = await chromium.launchPersistentContext(profile, { viewport: { width: 1500, height: 900 } });
const rows = [];
const row = (name, ms, note = '') => { rows.push([name, ms, note]); console.log(`  ${name.padEnd(24)} ${String(ms).padStart(7)} ms  ${note}`); };
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) break; } catch { /* 等 */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('pageerror', (e) => console.log('頁面錯誤', String(e)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction("document.getElementById('wasm-state').textContent.startsWith('已載入')");
  const name = path.basename(path.resolve(dir));
  const t0 = Date.now();
  const copied = await page.evaluate(async ([B, name]) => {
    const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
    const opfs = await navigator.storage.getDirectory();
    try { await opfs.removeEntry(name, { recursive: true }); } catch { /* 沒有 */ }
    const root = await opfs.getDirectoryHandle(name, { create: true });
    const files = [];
    const walk = async (rel, h) => {
      const es = await (await fetch(B + '/ls/' + enc(rel))).json();
      for (const e of es) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.kind === 'dir') await walk(p, await h.getDirectoryHandle(e.name, { create: true }));
        else files.push([p, h, e.name]);
      }
    };
    await walk('', root);
    let i = 0;
    const worker = async () => {
      while (i < files.length) {
        const [p, h, n] = files[i++];
        const r = await fetch(B + '/f/' + enc(p));
        const w = await (await h.getFileHandle(n, { create: true })).createWritable();
        await r.body.pipeTo(w);
      }
    };
    await Promise.all(Array.from({ length: 16 }, worker));
    return files.length;
  }, [repoSrv.url, name]);
  console.log(`== ${name}:複製 ${copied} 個檔案進 OPFS,${((Date.now() - t0) / 1000).toFixed(0)} 秒`);

  const idle = () => page.waitForFunction("document.getElementById('busy').hidden && !document.getElementById('app').hidden", null, { timeout: 600000 });
  const timed = async (fn) => { const s = Date.now(); await fn(); return Date.now() - s; };

  // 1. 開啟 → 看到歷史第一列;再等到全部讀完(變更清單)
  let firstRow = 0;
  const openMs = await timed(async () => {
    const s = Date.now();
    const p = page.evaluate(async (name) => { const opfs = await navigator.storage.getDirectory(); await window.webgit.openFolder(await opfs.getDirectoryHandle(name)); }, name);
    await page.waitForFunction("document.querySelectorAll('#log .row[data-oid]').length > 0", null, { timeout: 600000 });
    firstRow = Date.now() - s;
    await p; await idle();
  });
  row('開啟:看到歷史', firstRow);
  row('開啟:全部完成', openMs);

  if (process.argv.includes('--probe')) { // 拆開 refresh 的每一步
    const probe = await page.evaluate(async () => {
      const r = window.webgit.state.repo, out = {};
      const t = async (k, fn) => { const s = performance.now(); const v = await fn(); out[k] = Math.round(performance.now() - s); return v; };
      const head = await t('head', () => r.head());
      await t('listRefs', () => r.listRefs());
      const idx = await t('readIndex', () => r.readIndex());
      await t('flattenTree', async () => r.flattenTree((await r.readCommit(head.oid)).tree));
      await t('loadAttributes', () => r.loadAttributes(idx.entries));
      const tracked = new Set(idx.entries.map((e) => e.path));
      await t('walkWorktree', () => r.walkWorktree(tracked));
      await t('status', () => r.status());
      await t('opState', () => r.opState());
      await t('stashList', () => r.stashList());
      await t('log200', () => r.log([head.oid], 200));
      return out;
    });
    console.log('  probe', JSON.stringify(probe));
  }

  // 2. 點歷史第 30 個 commit
  const clickMs = await timed(async () => { await page.locator('#log .row[data-oid]').nth(30).click(); await idle(); });
  row('點 commit', clickMs, `${await page.locator('#files li[data-path]').count()} 個檔`);

  // 3. 點第一個檔案看 diff
  const diffMs = await timed(async () => { await page.locator('#files li[data-path]').first().click(); await idle(); });
  row('點檔案看 diff', diffMs);

  // 4. 重新整理(重新掃描工作區)
  const refMs = await timed(async () => { await page.evaluate(() => window.webgit.refresh()); await idle(); });
  row('重新整理', refMs);
  if (process.argv.includes('--probe')) {
    const pr = await page.evaluate(async () => {
      const S = window.webgit.state, r = S.repo, out = {};
      const t = async (k, fn) => { const s = performance.now(); const v = await fn(); out[k] = Math.round(performance.now() - s); return v; };
      await t('status', () => r.status());
      await t('listRefs', () => r.listRefs());
      await t('stashList', () => r.stashList());
      await t('opState', () => r.opState());
      await t('refresh', () => window.webgit.refresh());
      return out;
    });
    console.log('  probe2', JSON.stringify(pr));
  }

  // 4b. 別的程式(編輯器)改了一個檔:多久之後變更清單出現它(不按任何東西)
  await page.click('#wip-row'); await idle();
  const liveMs = await page.evaluate(async (name) => {
    let d = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
    d = await d.getDirectoryHandle('Documentation');
    const w = await (await d.getFileHandle('bench-edit.txt', { create: true })).createWritable();
    const t0 = performance.now();
    await w.write('edited\n'); await w.close();
    for (;;) {
      if (document.querySelector('#files li[data-path="Documentation/bench-edit.txt"]')) return Math.round(performance.now() - t0);
      if (performance.now() - t0 > 10000) return -1;
      await new Promise((r) => setTimeout(r, 10));
    }
  }, name);
  row('外部改檔 → 畫面自己更新', liveMs, liveMs < 0 ? '10 秒內沒有更新(要切換視窗或按重新整理)' : '');
  await idle();

  // 5. 搜尋整個歷史(找不到 → 每個 commit 都看過)
  const searchMs = await page.evaluate(() => new Promise((res) => {
    const el = document.getElementById('search-status'), t0 = performance.now();
    const inp = document.getElementById('log-filter');
    inp.value = 'nothing-matches-this'; inp.dispatchEvent(new Event('input', { bubbles: true }));
    const ob = new MutationObserver(() => { if (el.innerText.includes('搜尋完成')) { ob.disconnect(); res(Math.round(performance.now() - t0)); } });
    ob.observe(el, { childList: true, subtree: true, characterData: true });
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }));
  row('搜尋整個歷史(找不到)', searchMs);
  await page.screenshot({ path: path.join(here, 'screenshots', 'bench-bigrepo.png') });
  console.log(JSON.stringify(rows));
} finally {
  await ctx.close(); srv.kill(); repoSrv.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
