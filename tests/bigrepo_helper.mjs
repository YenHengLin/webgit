// 大專案測試共用:把一個本機資料夾用 HTTP 提供給瀏覽器(支援 Range 讀取),頁面裡包成 git.js 的 fs 介面。
// 用 HTTP 而不是 exposeFunction:幾百 MB 的 pack 轉成 base64 傳進頁面,會先把測試工具本身撐爆。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

/** 啟動伺服器:/f/<路徑> 讀檔(可帶 Range)、/ls/<路徑> 列目錄、/st/<路徑> stat。回傳 {url, close, stats} */
export function serveFolder(root) {
  const stats = { bytes: 0, reads: 0 };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const [, kind, ...rest] = u.pathname.split('/');
    const rel = decodeURIComponent(rest.join('/'));
    const abs = path.join(root, rel);
    if (!abs.startsWith(path.resolve(root))) { res.writeHead(403); res.end(); return; }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    try {
      if (kind === 'ls') {
        const out = fs.readdirSync(abs, { withFileTypes: true }).map((e) => {
          const x = { name: e.name, kind: e.isDirectory() ? 'dir' : 'file' };
          if (u.searchParams.has('stat') && !e.isDirectory()) { const s = fs.statSync(path.join(abs, e.name)); x.stat = { size: s.size, mtimeMs: s.mtimeMs }; }
          return x;
        });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); return;
      }
      const s = fs.statSync(abs);
      if (kind === 'st') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null)); return; }
      if (!s.isFile()) throw new Error('dir');
      if (s.size === 0) { res.writeHead(200, { 'content-length': 0 }); res.end(); return; } // 空檔案:createReadStream 的 end 會是 -1
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      const start = m ? +m[1] : 0, end = m ? Math.min(+m[2], s.size - 1) : s.size - 1;
      stats.reads++; stats.bytes += end - start + 1;
      res.writeHead(m ? 206 : 200, { 'content-length': end - start + 1, ...(m ? { 'content-range': `bytes ${start}-${end}/${s.size}` } : {}) });
      fs.createReadStream(abs, { start, end }).pipe(res);
    } catch {
      res.writeHead(404); res.end();
    }
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close(), stats })));
}

/** 在頁面裡建立 fs(window.httpFs),readRange 用 HTTP Range。withRange=false 模擬沒有 readRange 的 fs */
export const PAGE_FS = (base, withRange = true) => `(() => {
  const B = ${JSON.stringify(base)};
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const fs = {
    async read(p) { const r = await fetch(B + '/f/' + enc(p)); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; },
    async list(p, o = {}) { const r = await fetch(B + '/ls/' + enc(p) + (o.stat ? '?stat' : '')); return r.ok ? r.json() : []; },
    async stat(p) { const r = await fetch(B + '/st/' + enc(p)); return r.ok ? r.json() : null; },
    async write() { throw new Error('唯讀'); }, async remove() { throw new Error('唯讀'); },
  };
  if (${withRange}) fs.readRange = async (p, start, end) => {
    const r = await fetch(B + '/f/' + enc(p), { headers: { Range: 'bytes=' + start + '-' + (end - 1) } });
    if (!r.ok) return null;
    return new Uint8Array(await r.arrayBuffer());
  };
  window.httpFs = fs;
})()`;
