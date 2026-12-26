// 測試用 fs 介面卡(與瀏覽器版 web/fsa.js 相同介面)
import fs from 'node:fs/promises';
import path from 'node:path';

export function nodeFs(root) {
  const abs = (p) => path.join(root, ...p.split('/').filter(Boolean));
  return {
    async read(p) { try { return new Uint8Array(await fs.readFile(abs(p))); } catch { return null; } },
    async write(p, data) { await fs.mkdir(path.dirname(abs(p)), { recursive: true }); await fs.writeFile(abs(p), data); },
    async mkdir(p) { await fs.mkdir(abs(p), { recursive: true }); },
    async remove(p) { await fs.rm(abs(p), { recursive: true }); }, // 資料夾連內容一起刪
    async list(p) {
      try {
        const es = await fs.readdir(abs(p), { withFileTypes: true });
        return es.map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' }));
      } catch { return []; }
    },
    async readRange(p, start, end) {
      let fh;
      try {
        fh = await fs.open(abs(p), 'r');
        const buf = new Uint8Array(end - start);
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        return bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      } catch { return null; } finally { await fh?.close(); }
    },
    async stat(p) {
      try { const s = await fs.stat(abs(p)); return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null; } catch { return null; }
    },
  };
}
