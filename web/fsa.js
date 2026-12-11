// File System Access API 介面卡:把使用者選的資料夾包成 git.js 需要的 fs 介面。
// 需 Chromium 系瀏覽器(Chrome / Edge / Opera / Brave)且在 https 或 localhost 下。

export function fsaFs(root) {
  const dirCache = new Map([['', root]]);

  async function dir(path, create = false) {
    if (dirCache.has(path)) return dirCache.get(path);
    const i = path.lastIndexOf('/');
    const parent = await dir(i < 0 ? '' : path.slice(0, i), create);
    if (!parent) return null;
    try {
      const h = await parent.getDirectoryHandle(path.slice(i + 1), { create });
      dirCache.set(path, h);
      return h;
    } catch {
      return null;
    }
  }

  function split(path) {
    const i = path.lastIndexOf('/');
    return [i < 0 ? '' : path.slice(0, i), path.slice(i + 1)];
  }

  async function file(path) {
    const [d, name] = split(path);
    const h = await dir(d);
    if (!h) return null;
    try {
      return await (await h.getFileHandle(name)).getFile();
    } catch {
      return null; // 不存在,或其實是資料夾
    }
  }

  return {
    async read(path) {
      const f = await file(path);
      return f ? new Uint8Array(await f.arrayBuffer()) : null;
    },
    async write(path, data) {
      const [d, name] = split(path);
      const h = await dir(d, true);
      const fh = await h.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    },
    /** 刪檔案;資料夾連內容一起刪(例如 .git/rebase-merge) */
    async remove(path) {
      const [d, name] = split(path);
      const h = await dir(d);
      if (h) await h.removeEntry(name, { recursive: true });
      // 刪掉的資料夾不能再用舊的 handle,否則之後重建同名資料夾時會寫到已刪除的位置
      for (const k of [...dirCache.keys()]) if (k === path || k.startsWith(path + '/')) dirCache.delete(k);
    },
    async list(path) {
      const h = await dir(path);
      if (!h) return [];
      const out = [];
      for await (const [name, e] of h.entries()) out.push({ name, kind: e.kind === 'directory' ? 'dir' : 'file' });
      return out;
    },
    async stat(path) {
      const f = await file(path);
      return f ? { size: f.size, mtimeMs: f.lastModified } : null;
    },
  };
}

// ---- 記住最近開啟的資料夾(handle 可存進 IndexedDB)
const DB = 'webgit', STORE = 'handles';
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  });
}
export async function rememberHandle(handle) {
  const list = (await recentHandles()).filter((h) => h.name !== handle.name);
  list.unshift(handle);
  await tx('readwrite', (s) => s.put(list.slice(0, 8), 'recent'));
}
export async function recentHandles() {
  try { return (await tx('readonly', (s) => s.get('recent'))) || []; } catch { return []; }
}
export async function ensurePermission(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  return (await handle.requestPermission(opts)) === 'granted';
}
