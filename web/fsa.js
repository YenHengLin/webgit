// File System Access API 介面卡:把使用者選的資料夾包成 git.js 需要的 fs 介面。
// 需 Chromium 系瀏覽器(Chrome / Edge / Opera / Brave)且在 https 或 localhost 下。

export function fsaFs(root) {
  const dirCache = new Map([['', root]]);

  // ---- 追蹤哪些路徑變了(FileSystemObserver,Chrome 133+):重新整理時只重新檢查這些路徑,不用整個工作目錄重掃
  // changed = null:沒在追蹤(瀏覽器不支援 / 監看出錯)→ git.js 每次整個掃
  let changed = null, observer = null;
  const selfWrites = new Map(); // 自己剛寫的路徑 → 時間:通知回來時不用再叫 App 重新整理
  const mark = (path) => {
    if (!changed || changed.all) return;
    if (path === '.git' || path.startsWith('.git/')) { if (path === '.git/info/exclude') changed.all = true; return; } // .git 由 git.js 自己讀
    changed.paths.add(path);
    if (changed.paths.size > 20000) changed.all = true;
  };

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

  /** 資料夾被刪掉 / 搬走後,快取的 handle 不能再用(之後同名資料夾重建時會讀到舊的) */
  function forgetDir(path) {
    for (const k of [...dirCache.keys()]) if (k === path || k.startsWith(path + '/')) dirCache.delete(k);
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
      mark(path); selfWrites.set(path, Date.now());
      const [d, name] = split(path);
      const h = await dir(d, true);
      const fh = await h.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    },
    /** 建資料夾(git init 用:git 要求 .git/objects、.git/refs 存在) */
    async mkdir(path) { await dir(path, true); },
    /** 刪檔案;資料夾連內容一起刪(例如 .git/rebase-merge) */
    async remove(path) {
      mark(path); selfWrites.set(path, Date.now());
      const [d, name] = split(path);
      const h = await dir(d);
      if (h) await h.removeEntry(name, { recursive: true });
      forgetDir(path); // 刪掉的資料夾不能再用舊的 handle,否則之後重建同名資料夾時會寫到已刪除的位置
    },
    /** opts.stat:檔案順便帶回 {size, mtimeMs}(同一層的檔案一起取,比掃描時一個一個 stat 快很多) */
    async list(path, opts = {}) {
      const entries = async () => {
        const h = await dir(path);
        if (!h) return [];
        const out = [];
        for await (const [name, e] of h.entries()) {
          // Chrome 寫檔時先寫到「檔名.crswap」再改名:正在寫的那一刻掃描會看到它,而 FileSystemObserver 不會通知它消失
          if (e.kind === 'file' && name.endsWith('.crswap')) continue;
          out.push({ name, kind: e.kind === 'directory' ? 'dir' : 'file', handle: e });
        }
        return out;
      };
      let out;
      // 別的程式刪掉 / 搬走了這個資料夾:快取的 handle 失效,重新找一次;還是找不到就當成空的
      try { out = await entries(); } catch { forgetDir(path); try { out = await entries(); } catch { out = []; } }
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
    /**
     * 開始監看資料夾。onChange({ work, git }):別的程式(編輯器、命令列的 git)改了工作檔 / .git 時呼叫。
     * 回傳 true = 之後 changes() 會回報變動的路徑
     */
    async watch(onChange) {
      if (typeof FileSystemObserver !== 'function' || observer) return !!observer;
      try {
        observer = new FileSystemObserver((records) => {
          let work = false, git = false;
          const now = Date.now();
          for (const r of records) {
            if (r.type === 'errored') { changed = null; observer?.disconnect(); observer = null; work = true; continue; } // 監看停了:之後每次整個掃
            if (r.type === 'unknown' || !r.relativePathComponents?.length) { if (changed) changed.all = true; work = true; continue; } // 漏了通知
            for (const comps of [r.relativePathComponents, r.relativePathMovedFrom]) {
              if (!comps?.length) continue;
              const path = comps.join('/');
              mark(path);
              if (r.type !== 'modified') forgetDir(path); // 刪掉、搬走、重建的資料夾:舊的 handle 不能用了
              if (now - (selfWrites.get(path) || 0) < 3000) continue; // 自己剛寫的
              if (comps[0] === '.git') { if (/^\.git\/(HEAD|index|refs\/|packed-refs|MERGE_HEAD|rebase-)/.test(path)) git = true; } else work = true;
            }
          }
          if (selfWrites.size > 1000) for (const [k, t] of selfWrites) if (now - t > 3000) selfWrites.delete(k);
          if (work || git) onChange?.({ work, git });
        });
        await observer.observe(root, { recursive: true });
        changed = { all: true, paths: new Set() }; // 第一次一定整個掃
        return true;
      } catch {
        observer = null; changed = null;
        return false;
      }
    },
    unwatch() { observer?.disconnect(); observer = null; changed = null; },
    /** 上次呼叫之後變動的路徑:{ all, paths };沒在追蹤時回傳 null */
    changes() {
      if (!changed) return null;
      const c = { all: changed.all, paths: [...changed.paths] };
      changed = { all: false, paths: new Set() };
      return c;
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
