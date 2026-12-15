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
    /** opts.stat:檔案順便帶回 {size, mtimeMs}(同一層的檔案一起取,比掃描時一個一個 stat 快很多) */
    async list(path, opts = {}) {
      const h = await dir(path);
      if (!h) return [];
      const out = [];
      for await (const [name, e] of h.entries()) out.push({ name, kind: e.kind === 'directory' ? 'dir' : 'file', handle: e });
      if (opts.stat) {
        await Promise.all(out.map(async (x) => {
          if (x.kind !== 'file') return;
          try { const f = await x.handle.getFile(); x.stat = { size: f.size, mtimeMs: f.lastModified }; } catch { /* 剛被刪掉:之後再 stat */ }
        }));
      }
      for (const x of out) delete x.handle;
      return out;
    },
    /** 只讀 [start, end):大專案的 .pack 有好幾 GB,不能整個讀進記憶體 */
    async readRange(path, start, end) {
      const f = await file(path);
      return f ? new Uint8Array(await f.slice(start, end).arrayBuffer()) : null;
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
/**
 * 記住開過的資料夾。用 isSameEntry 判斷是不是同一個資料夾(不能用名稱:不同位置的資料夾可能同名)。
 * 每筆有固定的 id(其他以資料夾為單位的設定,例如同步路徑,用它當 key)與 hint(例如 origin 的 owner/repo)。
 * extra 會合併進這一筆。回傳這一筆 { id, handle, hint, at }
 */
export async function rememberHandle(handle, extra = {}) {
  const list = await recentHandles();
  let old = null;
  for (const e of list) if (await e.handle.isSameEntry(handle).catch(() => false)) { old = e; break; }
  const entry = { ...old, id: old?.id || newId(), ...extra, handle, at: Date.now() };
  const rest = list.filter((e) => e !== old);
  await tx('readwrite', (s) => s.put([entry, ...rest].slice(0, 8), 'recent'));
  return entry;
}
/** 從「最近開啟」移除這個資料夾(只是不再列出,不會動到資料夾本身) */
export async function forgetHandle(handle) {
  const list = await recentHandles();
  const keep = [];
  for (const e of list) if (!(await e.handle.isSameEntry(handle).catch(() => false))) keep.push(e);
  await tx('readwrite', (s) => s.put(keep, 'recent'));
}
/** 最近開過的資料夾,新的在前。舊版只存 handle,讀出來時補成 { id: null, handle } */
export async function recentHandles() {
  let raw;
  try { raw = (await tx('readonly', (s) => s.get('recent'))) || []; } catch { return []; }
  return raw.map((x) => (x && x.handle ? x : { id: null, handle: x }));
}
const newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
export async function ensurePermission(handle) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  return (await handle.requestPermission(opts)) === 'granted';
}
