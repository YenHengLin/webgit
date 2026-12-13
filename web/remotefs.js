// SSH 遠端:透過本機 serve.py(/api/run)在遠端的 repo 執行 git 指令,遠端只需要 git。
// openSsh() 回傳的 fs 有兩組功能:
//   git(args, input) -> {code, out: Uint8Array, err: string}   在遠端工作目錄執行 git
//   gitFiles(names) / gitWrite(name, data)                       讀寫 .git 裡的狀態檔(MERGE_HEAD 等)
//   read / write / stat / remove                                 和 fsa.js 相同,介面直接讀寫工作目錄的檔案用
// fs.cli = true 時,app.js 改用 gitcli.js 的 CliRepo(由遠端 git 計算),不用 WASM 引擎。

const H = { 'X-WebGit': '1' };
/** serve.py 的網址;瀏覽器裡用相對路徑,Node 測試設成 http://127.0.0.1:port/ */
export const remoteConfig = { base: '' };
const enc = new TextEncoder();
const dec = new TextDecoder();

async function api(path, json) {
  return fetch(remoteConfig.base + path, {
    method: json === undefined ? 'GET' : 'POST',
    headers: json !== undefined ? { ...H, 'Content-Type': 'application/json' } : H,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
}

/** 伺服器回的錯誤 → Error(code:needpw = 要輸入密碼、badpw = 密碼錯誤) */
async function errorOf(r) {
  let j = {};
  try { j = await r.json(); } catch { /* 不是 JSON */ }
  const e = new Error(j.error || `HTTP ${r.status}`);
  e.code = j.code || '';
  return e;
}

function b64(data) {
  if (data === undefined || data === null) return '';
  const u = typeof data === 'string' ? enc.encode(data) : data;
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** 請 serve.py 找出名稱是 name、HEAD 是 oid 的專案在電腦上的完整路徑(本機資料夾第一次同步用);找不到回傳 [] */
export async function findLocalRepo(name, oid) {
  try {
    const r = await api('/api/find-repo', { name, oid });
    return r.ok ? (await r.json()).paths || [] : [];
  } catch { return []; }
}

/** 這個頁面是不是由 serve.py 提供(才有 SSH 功能) */
export async function sshAvailable() {
  try {
    const r = await api('api/ping');
    return r.ok && (await r.json()).ssh;
  } catch {
    return false;
  }
}

/** 這個頁面是不是由 serve.py 提供(本機資料夾模式的同步橋接只需要 serve.py 與本機 git) */
export async function serveAvailable() {
  try {
    const r = await api('api/ping');
    return r.ok && !!(await r.json()).serve;
  } catch {
    return false;
  }
}

/**
 * 連線並回傳 {fs, name, root, keyInstalled?, warning?};失敗丟出帶說明的 Error(e.code 見 errorOf)。
 * opts.password:用密碼登入;opts.setupKey:登入後把這台電腦的公鑰加到主機,之後免密碼。
 * 密碼只送給本機的 serve.py;斷線重連時由 serve.py 用記在記憶體裡的密碼(或已設定好的金鑰)重連。
 */
export async function openSsh(target, opts = {}) {
  let sid, info;
  async function connect(first) {
    const body = { target };
    if (first && opts.password !== undefined) Object.assign(body, { password: opts.password, setupKey: !!opts.setupKey });
    const r = await api('api/ssh/open', body);
    if (!r.ok) throw await errorOf(r);
    info = await r.json();
    sid = info.sid;
  }
  await connect(true);
  const first = info;

  /** 送出一個請求,回傳 {code, out, err} */
  async function run(req, input) {
    const body = { ...req, input: b64(input) };
    let r = await api(`api/run?sid=${sid}`, body);
    if (r.status === 410) { await connect(false); r = await api(`api/run?sid=${sid}`, body); } // 斷線就重連一次
    if (!r.ok) throw await errorOf(r);
    const all = new Uint8Array(await r.arrayBuffer());
    const nl = all.indexOf(10);
    const head = JSON.parse(dec.decode(all.subarray(0, nl)));
    return { code: head.code, err: head.err, out: all.subarray(nl + 1) };
  }

  const fsOp = async (op, p, input) => {
    const r = await run({ fs: op, p }, input);
    if (r.code === 3) return null;
    if (r.code) throw new Error(r.err.trim() || `${op} ${p} 失敗`);
    return r;
  };

  const fs = {
    cli: true,
    remote: target,
    git: (args, input) => run({ git: args }, input),
    /** 讀 .git 裡的檔案:回傳 Map(名稱 → 文字);資料夾的名稱以 / 結尾、內容是空字串 */
    async gitFiles(names) {
      const r = await run({ gitfiles: names });
      if (r.code) throw new Error(r.err.trim() || '讀取 .git 失敗');
      const parts = dec.decode(r.out).split('\0');
      const m = new Map();
      for (let i = 0; i + 1 < parts.length; i += 2) m.set(parts[i], parts[i + 1]);
      return m;
    },
    async gitWrite(name, data) {
      const r = await run({ gitwrite: name }, data);
      if (r.code) throw new Error(r.err.trim() || `寫入 .git/${name} 失敗`);
    },
    async read(p) {
      const r = await fsOp('read', p);
      return r ? r.out : null;
    },
    async write(p, data) {
      await fsOp('write', p, data);
    },
    async stat(p) {
      return (await fsOp('stat', p)) ? {} : null;
    },
    async remove(p) {
      await fsOp('remove', p);
    },
  };
  return { fs, name: target, root: first.root, keyInstalled: first.keyInstalled, warning: first.warning };
}
