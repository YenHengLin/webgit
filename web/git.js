// Git 儲存庫邏輯層(本機資料夾用;SSH 遠端改用 gitcli.js,由遠端的 git 計算)。透過「fs 介面卡」存取檔案,瀏覽器用 File System Access API,
// 測試用 Node fs。物件解壓 / 雜湊 / pack / index / diff 都交給 WASM 核心。
//
// fs 介面卡須提供(路徑皆以 '/' 分隔、相對於工作目錄根):
//   read(path) -> Uint8Array | null
//   write(path, bytes)            自動建立上層目錄
//   remove(path)
//   list(dir) -> [{name, kind:'file'|'dir', stat?}]   目錄不存在回 [];可順便附上檔案的 stat
//   stat(path) -> {size, mtimeMs} | null
//   readRange(path, start, end) -> Uint8Array   只讀檔案的 [start, end)(建議提供:大專案的 .pack 才不用整個讀進記憶體)
// 選用(Linux 檔案系統的介面卡):posix = true 時 stat 另回 mode:'file'|'exec'|'link',
//   write(path, bytes, {exec}) 設定可執行權限,symlink(path, target) 建立 symlink

import { parseIgnore, isIgnored } from './ignore.js';
import { PackReader } from './pack.js';
import { parseAttributes, attrsFor, eolPolicy, textStats, statsBinary } from './attributes.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const ZERO = '0'.repeat(40);
const GITLINK = 0o160000;
const PARK = 'refs/webgit/parked/'; // 切換分支時留在原本分支上的修改
const PARK_MAX_FILES = 1000, PARK_MAX_BYTES = 20 * 1048576; // 新檔案超過這些就不跟著留下(照 git 的做法留在原地)
const WALK_PARALLEL = 16; // 掃描工作目錄時同時讀幾個資料夾
/** 掃描次數(測試用:確認重新整理時真的只看變動的檔案) */
export const stats = { fullWalks: 0, partialWalks: 0 };
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
/** 這些路徑的所有上層資料夾 */
function dirsOf(paths) {
  const out = new Set();
  for (const p of paths) for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) out.add(p.slice(0, i));
  return out;
}

export class GitError extends Error {}

export class Repo {
  constructor(fs, core) {
    this.fs = fs;
    this.core = core;
    this.git = '.git';
    this.packs = [];
    this.objCache = new Map();
    this.config = {};
  }

  /**
   * opts.autocrlf:'true'|'input'|'false' 覆寫(瀏覽器讀不到系統/全域 gitconfig)
   * opts.extraIgnore:全域忽略規則文字(對應 ~/.config/git/ignore)
   */
  static async open(fs, core, opts = {}) {
    const r = new Repo(fs, core);
    r.opts = opts;
    const head = await fs.read('.git/HEAD');
    if (!head) {
      const gitFile = await fs.read('.git');
      if (gitFile) throw new GitError('.git 是檔案(worktree / submodule),瀏覽器無法存取資料夾外的路徑,請改開主儲存庫');
      throw new GitError('這個資料夾不是 git 儲存庫(找不到 .git/HEAD)');
    }
    await r.loadConfig();
    await r.loadAttributes();
    await r.loadPacks();
    return r;
  }

  /**
   * git init:在還沒用 git 的資料夾建立 .git(預設分支 main),檔案不會變動。
   * 瀏覽器不能設定執行權限,所以 core.filemode = false。HEAD 最後寫:中途失敗不會留下被當成 git 專案的半成品。
   */
  static async init(fs) {
    if (await fs.read('.git/HEAD')) throw new GitError('這個資料夾已經是 git 專案了');
    if (!fs.mkdir) throw new GitError('這種資料夾不能建立 git 專案');
    for (const d of ['.git/objects/info', '.git/objects/pack', '.git/refs/heads', '.git/refs/tags', '.git/info']) await fs.mkdir(d);
    await fs.write('.git/config', enc.encode('[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = false\n\tlogallrefupdates = true\n'));
    await fs.write('.git/info/exclude', enc.encode('# 這個專案自己要忽略、但不想寫進 .gitignore 的檔案(git ls-files --exclude-from=.git/info/exclude)\n'));
    await fs.write('.git/HEAD', enc.encode('ref: refs/heads/main\n'));
  }

  close() {
    for (const p of this.packs) p.close();
    this.packs = [];
  }

  /** 換一個新的 WASM instance(舊的記憶體才能回收);pack 的 idx 在 WASM 裡,要重新載入 */
  async setCore(core) {
    this.packs = []; // 舊 instance 整個丟掉,不用一個一個 packClose
    this.core = core;
    await this.loadPacks();
  }

  // ------------------------------------------------------------ config
  async loadConfig() {
    const txt = await this.readText('.git/config');
    const cfg = {};
    let section = '';
    for (const raw of (txt || '').split(/\r?\n/)) {
      const line = raw.replace(/[#;].*$/, '').trim();
      if (!line) continue;
      const m = line.match(/^\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]$/);
      if (m) { section = m[1].toLowerCase() + (m[2] !== undefined ? '.' + m[2] : ''); continue; }
      const kv = line.match(/^([A-Za-z0-9-]+)\s*(?:=\s*(.*))?$/);
      if (kv) cfg[section + '.' + kv[1].toLowerCase()] = kv[2] === undefined ? 'true' : kv[2].replace(/^"(.*)"$/, '$1');
    }
    this.config = cfg;
    const ac = (cfg['core.autocrlf'] || this.opts?.autocrlf || 'false').toLowerCase();
    this.crlfIn = ac === 'true' || ac === 'input';
    this.crlfOut = ac === 'true';
    this.eolOpts = {
      autocrlf: ac, eol: (cfg['core.eol'] || 'native').toLowerCase(),
      // core.eol=native:和 Git for Windows 一樣,Windows 上取出時用 CRLF
      nativeCrlf: this.opts?.nativeEol ? this.opts.nativeEol === 'crlf'
        : /^win/i.test(globalThis.navigator?.platform || globalThis.process?.platform || ''),
    };
    // 檔案系統分得出可執行檔 / symlink 時,和 git 一樣把它們記進 index(core.filemode / core.symlinks)
    this.filemode = !!this.fs.posix && (cfg['core.filemode'] || 'true').toLowerCase() !== 'false';
    this.symlinks = !!this.fs.posix && (cfg['core.symlinks'] || 'true').toLowerCase() !== 'false';
  }

  /** 工作目錄檔案在 git 裡應該的 mode(數字);分不出來時用 fallback */
  workMode(st, fallback = 0o100644) {
    if (st?.mode === 'link' && this.symlinks) return 0o120000;
    if (this.filemode && st?.mode) return st.mode === 'exec' ? 0o100755 : 0o100644;
    return fallback;
  }

  /**
   * 讀 .gitattributes 的換行規則:根目錄 → 巢狀目錄(由淺到深)→ .git/info/attributes,後面的優先。
   * 巢狀的只找 index 裡有的(未追蹤的 .gitattributes 不算)。status / stage 開始時重新讀。
   */
  async loadAttributes(entries) {
    if (!entries) entries = (await this.readIndex().catch(() => ({ entries: [] }))).entries;
    const paths = entries.filter((e) => e.stage === 0 && e.path.endsWith('/.gitattributes')).map((e) => e.path);
    await this._setAttributes(['.gitattributes', ...paths], (p) => this.readText(p));
  }

  /**
   * checkout / 合併結果寫進工作目錄之前:改用「目標版本」的 .gitattributes(和 git 一樣),
   * 否則從沒有 .gitattributes 的分支切過去時,換行會照舊分支的規則寫。files:路徑 → { oid }
   */
  async loadAttributesFrom(files) {
    const paths = [...files.keys()].filter((p) => p === '.gitattributes' || p.endsWith('/.gitattributes'));
    await this._setAttributes(paths, async (p) => (files.get(p)?.oid ? dec.decode(await this.blobBytes(files.get(p).oid)) : null));
  }

  async _setAttributes(paths, readText) {
    const rules = [];
    const sorted = [...new Set(paths)].sort((a, b) => a.split('/').length - b.split('/').length);
    for (const p of sorted) {
      const t = await readText(p).catch(() => null);
      if (t) for (const x of parseAttributes(t, p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')) rules.push(x);
    }
    const info = await this.readText('.git/info/attributes');
    if (info) for (const x of parseAttributes(info, '')) rules.push(x);
    this.attrRules = rules;
  }

  /** 這個檔案存入 / 取出時的換行轉換:{ in, out },值為 false | 'auto' | 'text' */
  eolFor(path) {
    return eolPolicy(attrsFor(this.attrRules || [], path), this.eolOpts);
  }

  /**
   * 存入時要不要把 CRLF 轉成 LF。symlink 不轉;'auto'(text=auto 或 core.autocrlf)和 git 一樣:
   * 二進位檔、有單獨 CR 的檔案、index 裡的舊版本本來就有 CR 時都不轉。
   */
  async crlfInFor(path, st, data, indexOid) {
    if (st?.mode === 'link') return false;
    const mode = this.eolFor(path).in;
    if (mode !== 'auto') return !!mode;
    const s = textStats(data);
    if (!s.crlf || statsBinary(s)) return false;
    if (indexOid) {
      const old = await this.blobBytes(indexOid).catch(() => null);
      if (old && old.includes(13)) return false;
    }
    return true;
  }

  /** 取出時要不要把 LF 轉成 CRLF;'auto' 時檔案已經有 CR 或是二進位檔就不動(和 git 一樣) */
  crlfOutFor(path, data) {
    const mode = this.eolFor(path).out;
    if (mode !== 'auto') return !!mode;
    const s = textStats(data);
    return s.lonelf > 0 && !s.crlf && !statsBinary(s);
  }

  /** 工作目錄檔案的 blob oid(indexOid:index 裡目前的版本,給 text=auto 的判斷用) */
  async hashWork(path, st, indexOid) {
    const data = await this.fs.read(path);
    return this.core.hashObject('blob', data, await this.crlfInFor(path, st, data, indexOid));
  }

  // ------------------------------------------------------------ 物件
  /**
   * 開啟 .git/objects/pack 裡的 pack(只讀 .idx;.pack 依需要讀,見 pack.js)。
   * 已經開著的不重開,已經不在的(git gc / repack 換掉了)關掉。回傳有沒有變動
   */
  async loadPacks() {
    const dir = '.git/objects/pack';
    const names = new Set();
    for (const e of await this.fs.list(dir)) if (e.kind === 'file' && e.name.endsWith('.idx')) names.add(e.name.slice(0, -4));
    let changed = false;
    for (const p of this.packs) if (!names.has(p.name)) { p.close(); changed = true; }
    this.packs = this.packs.filter((p) => names.has(p.name));
    for (const name of names) {
      if (this.packs.some((p) => p.name === name)) continue;
      const r = await PackReader.open(this.core, this.fs, `${dir}/${name}`);
      if (r) { r.name = name; this.packs.push(r); changed = true; }
    }
    return changed;
  }

  async readObject(oid) {
    const hit = this.objCache.get(oid);
    if (hit) return hit;
    let obj = await this.findObject(oid);
    // 找不到:可能命令列 / 同步剛做過 fetch 或 git gc,pack 換了,重新看一次 pack 資料夾
    if (!obj && await this.loadPacks()) obj = await this.findObject(oid);
    if (!obj) throw new GitError(`找不到物件 ${oid}`);
    if (obj.type !== 'blob') {
      if (this.objCache.size > 5000) this.objCache.clear();
      this.objCache.set(oid, obj);
    }
    return obj;
  }

  /** 先查 pack(只查 idx,很快);找不到才讀 loose 檔。瀏覽器裡讀不存在的檔案很慢,走訪上萬個 commit 時差很多 */
  async findObject(oid) {
    for (const p of this.packs) {
      if (!p.has(oid)) continue;
      try {
        return await p.get(oid);
      } catch (e) {
        // pack 被換掉了(git gc):重新看 pack 資料夾,物件應該在新的 pack 裡
        if (await this.loadPacks()) return this.findObject(oid);
        throw e;
      }
    }
    const loose = await this.fs.read(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
    return loose ? this.core.decodeLoose(loose) : null;
  }

  async hasObject(oid) {
    if (await this.fs.stat(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`)) return true;
    return this.packs.some((p) => p.has(oid));
  }

  async writeObject(type, data, crlf = false) {
    const { oid, compressed } = this.core.encodeLoose(type, data, crlf);
    if (!(await this.hasObject(oid))) {
      await this.fs.write(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`, compressed);
    }
    return oid;
  }

  async readCommit(oid) {
    const o = await this.readObject(oid);
    if (o.type === 'tag') return this.readCommit(peelTag(o.data));
    if (o.type !== 'commit') throw new GitError(`${oid} 不是 commit 而是 ${o.type}`);
    if (!o.parsed) o.parsed = { oid, ...this.core.parseCommit(o.data) };
    return o.parsed;
  }

  async readTree(oid) {
    const o = await this.readObject(oid);
    if (o.type !== 'tree') throw new GitError(`${oid} 不是 tree`);
    if (!o.parsed) o.parsed = this.core.parseTree(o.data);
    return o.parsed;
  }

  /** tree -> Map(path -> {oid, mode}),只含檔案 */
  async flattenTree(treeOid, prefix = '', out = new Map()) {
    for (const e of await this.readTree(treeOid)) {
      const p = prefix + e.name;
      if (e.mode === '040000') await this.flattenTree(e.oid, p + '/', out);
      else out.set(p, { oid: e.oid, mode: e.mode }); // 含 160000 gitlink(submodule 指標)
    }
    return out;
  }

  async readText(path) {
    const b = await this.fs.read(path);
    return b ? dec.decode(b) : null;
  }

  // ------------------------------------------------------------ refs
  /** packed-refs 解析結果;檔案大小與修改時間沒變就沿用(分支多的專案這個檔有十幾 MB,一次重新整理會用到好幾次) */
  async packedRefs() {
    const st = await this.fs.stat('.git/packed-refs');
    const key = st ? `${st.size}:${st.mtimeMs}` : '-';
    if (this._packed?.key === key) return this._packed.refs;
    const txt = st ? await this.readText('.git/packed-refs') : null;
    const refs = new Map();
    let last = null;
    for (const line of (txt || '').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('^')) { if (last) refs.get(last).peeled = line.slice(1); continue; }
      const [oid, name] = line.split(' ');
      refs.set(name, { oid });
      last = name;
    }
    this._packed = { key, refs };
    return refs;
  }

  /** 解析 ref 名稱(HEAD / refs/heads/x / 分支短名 / oid)到 commit oid */
  async resolve(name, depth = 0) {
    if (depth > 10) throw new GitError('symbolic ref 迴圈');
    if (/^[0-9a-f]{40}$/.test(name)) return name;
    const candidates = name === 'HEAD' || name.startsWith('refs/')
      ? [name]
      : [`refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, `refs/${name}`];
    const packed = await this.packedRefs();
    for (const ref of candidates) {
      const txt = await this.readText(`.git/${ref}`);
      if (txt !== null) {
        const t = txt.trim();
        if (t.startsWith('ref: ')) return this.resolve(t.slice(5), depth + 1);
        return t;
      }
      if (packed.has(ref)) return packed.get(ref).oid;
    }
    return null;
  }

  async head() {
    const t = (await this.readText('.git/HEAD')).trim();
    if (t.startsWith('ref: ')) {
      const ref = t.slice(5);
      const branch = ref.replace(/^refs\/heads\//, '');
      return { ref, branch, detached: false, oid: await this.resolve(ref) };
    }
    return { ref: null, branch: null, detached: true, oid: t };
  }

  /** 回傳 [{name, short, type:'branch'|'remote'|'tag', oid}] */
  async listRefs() {
    const refs = new Map();
    for (const [name, v] of await this.packedRefs()) refs.set(name, v.peeled || v.oid);
    const walk = async (dir) => {
      for (const e of await this.fs.list(`.git/${dir}`)) {
        const p = `${dir}/${e.name}`;
        if (e.kind === 'dir') await walk(p);
        else {
          const t = (await this.readText(`.git/${p}`) || '').trim();
          if (/^[0-9a-f]{40}$/.test(t)) refs.set(p, t);
          else if (t.startsWith('ref: ')) refs.set(p, 'symref:' + t.slice(5));
        }
      }
    };
    await walk('refs');
    const out = [];
    for (const [name, oid] of refs) {
      let type, short;
      if (name.startsWith('refs/heads/')) { type = 'branch'; short = name.slice(11); }
      else if (name.startsWith('refs/remotes/')) { type = 'remote'; short = name.slice(13); }
      else if (name.startsWith('refs/tags/')) { type = 'tag'; short = name.slice(10); }
      else continue;
      if (oid.startsWith('symref:')) continue; // origin/HEAD 之類
      out.push({ name, short, type, oid });
    }
    // tag 物件剝到 commit
    for (const r of out) {
      if (r.type === 'tag') {
        try {
          const o = await this.readObject(r.oid);
          if (o.type === 'tag') r.oid = peelTag(o.data);
        } catch { /* 物件不存在就保持原樣 */ }
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async updateRef(ref, newOid, oldOid, message) {
    await this.fs.write(`.git/${ref}`, enc.encode(newOid + '\n'));
    await this.appendReflog(ref, oldOid || ZERO, newOid, message);
  }

  async appendReflog(ref, oldOid, newOid, message) {
    const who = this.identity();
    const line = `${oldOid} ${newOid} ${who.name} <${who.email}> ${nowStamp()}\t${message}\n`;
    for (const p of [`.git/logs/${ref}`, ...(ref === 'HEAD' ? [] : ['.git/logs/HEAD'])]) {
      if (p === '.git/logs/HEAD' && ref !== 'HEAD' && !(await this.headPointsTo(ref))) continue;
      const prev = (await this.fs.read(p)) || new Uint8Array();
      const add = enc.encode(line);
      const all = new Uint8Array(prev.length + add.length);
      all.set(prev);
      all.set(add, prev.length);
      await this.fs.write(p, all);
    }
  }

  async headPointsTo(ref) {
    const h = await this.head();
    return h.ref === ref;
  }

  identity() {
    return this.author || {
      name: this.config['user.name'] || 'WebGit User',
      email: this.config['user.email'] || 'webgit@localhost',
    };
  }

  // ------------------------------------------------------------ log
  /**
   * 從多個起點走訪歷史(類似 git log --date-order):
   * 先依 committer 時間收集最多 limit 筆,再做拓撲排序,保證 child 一定排在 parent 前面
   * (同一秒內的 commit 只靠時間排序會亂)。
   */
  async log(starts, limit = 200) {
    const seen = new Set();
    const queue = [];
    for (const s of starts) {
      if (!s || seen.has(s)) continue;
      seen.add(s);
      queue.push(await this.readCommit(s));
    }
    const picked = [];
    while (queue.length && picked.length < limit) {
      queue.sort((a, b) => b.committer.time - a.committer.time);
      const c = queue.shift();
      picked.push(c);
      for (const p of c.parents) {
        if (seen.has(p)) continue;
        seen.add(p);
        try { queue.push(await this.readCommit(p)); } catch { /* shallow clone 缺物件 */ }
      }
    }
    // 拓撲排序:只有當所有(在集合內的)child 都輸出後,parent 才可輸出
    const inSet = new Map(picked.map((c, i) => [c.oid, i]));
    const pendingChildren = new Map(picked.map((c) => [c.oid, 0]));
    for (const c of picked) for (const p of c.parents) if (inSet.has(p)) pendingChildren.set(p, pendingChildren.get(p) + 1);
    const ready = picked.filter((c) => pendingChildren.get(c.oid) === 0);
    const out = [];
    while (ready.length) {
      ready.sort((a, b) => b.committer.time - a.committer.time || inSet.get(a.oid) - inSet.get(b.oid));
      const c = ready.shift();
      out.push(c);
      for (const p of c.parents) {
        if (!inSet.has(p)) continue;
        const n = pendingChildren.get(p) - 1;
        pendingChildren.set(p, n);
        if (n === 0) ready.push(picked[inSet.get(p)]);
      }
    }
    return out;
  }

  /**
   * 搜尋整個歷史:從 starts 一路走到最早的 commit,找出符合 commitMatcher(query) 的 commit(新到舊)。
   * 一次最多回傳 limit 筆;cursor 傳回上次的 cursor 就從停下的地方繼續(「載入更多」、停止後「繼續搜尋」)。
   * 每看 256 個 commit 呼叫 onProgress({scanned, found}),並定時讓出主執行緒,畫面不會卡住;signal 中止時回傳 aborted。
   * 回傳 {commits, cursor, done, scanned, aborted}
   */
  async searchLog(starts, query, { limit = 400, cursor = null, signal = null, onProgress = null } = {}) {
    const match = commitMatcher(query);
    const st = cursor || { heap: new CommitHeap(), seen: new Set(), scanned: 0, started: false };
    if (!match) return { commits: [], cursor: st, done: true, scanned: 0, aborted: false };
    if (!st.started) {
      st.started = true;
      for (const s of starts) {
        if (!s || st.seen.has(s)) continue;
        st.seen.add(s);
        const c = await this.readCommit(s);
        if (st.seen.has(c.oid) && c.oid !== s) continue; // tag 剝開後是已經放進來的 commit
        st.seen.add(c.oid);
        st.heap.push(c);
      }
    }
    const found = [];
    let lastYield = Date.now();
    while (st.heap.size && found.length < limit && !signal?.aborted) {
      const c = st.heap.pop();
      st.scanned++;
      if (match(c)) found.push(c);
      for (const p of c.parents) {
        if (st.seen.has(p)) continue;
        st.seen.add(p);
        try { st.heap.push(await this.readCommit(p)); } catch { /* shallow clone 缺物件 */ }
      }
      if ((st.scanned & 255) === 0) {
        onProgress?.({ scanned: st.scanned, found: found.length, commits: found });
        if (Date.now() - lastYield > 25) { await new Promise((r) => setTimeout(r, 0)); lastYield = Date.now(); }
      }
    }
    return { commits: found, cursor: st, done: !st.heap.size, scanned: st.scanned, aborted: !!signal?.aborted && !!st.heap.size };
  }

  /** commit 與第一個 parent 的檔案差異 */
  async commitChanges(oid) {
    const c = await this.readCommit(oid);
    const after = await this.flattenTree(c.tree);
    const before = c.parents.length ? await this.flattenTree((await this.readCommit(c.parents[0])).tree) : new Map();
    return diffMaps(before, after);
  }

  async blobBytes(oid) {
    if (!oid) return new Uint8Array();
    return (await this.readObject(oid)).data;
  }

  // ------------------------------------------------------------ index / status
  async readIndex() {
    const b = await this.fs.read('.git/index');
    if (!b) return { version: 2, entries: [], unsupported: [] };
    return { ...this.core.parseIndex(b), checksum: b.slice(-20).join() };
  }

  async writeIndex(entries) {
    if (await this.fs.stat('.git/index.lock')) throw new GitError('.git/index.lock 存在,可能有其他 git 程序正在執行');
    const cur = await this.readIndex();
    if (cur.unsupported.length) throw new GitError(`index 使用了不支援的擴充 (${cur.unsupported.join(',')}),為安全起見拒絕寫入`);
    await this.fs.write('.git/index', this.core.buildIndex(entries));
  }

  async loadIgnoreRules() {
    const rules = this.opts?.extraIgnore ? parseIgnore(this.opts.extraIgnore, '') : [];
    const add = async (path, base) => {
      const t = await this.readText(path);
      if (t) for (const x of parseIgnore(t, base)) rules.push(x); // 規則很多時不能展開成參數
    };
    await add('.git/info/exclude', '');
    return { rules, add };
  }

  /**
   * 走訪工作目錄,回傳 Map(path -> {size, mtimeMs}) 的非忽略檔案。
   *
   * 大專案的關鍵:瀏覽器要一個檔案一個檔案 getFile() 才拿得到時間,git/git(4,900 個檔)掃一次就要一秒多,
   * 而每次切回視窗都要重新整理。fs 介面卡能告訴我們「上次之後哪些路徑變了」(fs.changes(),
   * 瀏覽器用 FileSystemObserver)時,只重新檢查那些路徑,其餘沿用上次的結果。
   * 不確定的情況(介面卡說全部重掃、.gitignore 變了、submodule 變了、變動太多)一律整個重掃。
   */
  async walkWorktree(tracked, gitlinks = new Set(), cap = 20000) {
    const ch = this.fs.changes?.() ?? null; // null:介面卡不會追蹤變動 → 每次都整個掃
    const c = this._work;
    this._work = null; // 掃到一半出錯時不能留下舊的結果
    if (ch && !ch.all && c && c.cap === cap && sameSet(c.gitlinks, gitlinks)
        && !ch.paths.some((x) => x === '.gitignore' || x.endsWith('/.gitignore'))) {
      const files = await this._walkChanged(c, ch.paths, tracked);
      if (files) return new Map(files);
    }
    const { rules, add } = await this.loadIgnoreRules();
    const files = new Map(), ignDirs = new Set();
    await this._walker(files, rules, add, ignDirs, tracked, gitlinks, cap)('');
    if (ch && files.size < cap) this._work = { files, rules, add, ignDirs, tracked: new Set(tracked), gitlinks, cap };
    stats.fullWalks++;
    return new Map(files);
  }

  /** 下次 status() 整個重新掃描工作目錄(使用者按「重新整理」時:萬一漏了變動通知,按一下就會對) */
  forgetWorktree() { this._work = null; }

  /** 只重新檢查變動過的路徑(與 tracked 有增減的檔案),更新上次的結果;變動太多回傳 null(改成整個重掃) */
  async _walkChanged(c, paths, tracked) {
    const dirty = new Set(paths);
    // 暫存新檔、取消暫存、在命令列 git rm…:要不要套用 .gitignore 會跟著變
    for (const x of tracked) if (!c.tracked.has(x)) dirty.add(x);
    for (const x of c.tracked) if (!tracked.has(x)) dirty.add(x);
    if (dirty.size > 5000) return null;
    const { files, rules, add, ignDirs, gitlinks, cap } = c;
    // 刪掉 / 搬走的資料夾裡有 .gitignore:它的規則已經不算數了,整個重掃(.gitignore 本身改了的話,通知裡會有它的路徑,上面就整個重掃了)
    for (const d of ignDirs) {
      if (![...dirty].some((x) => d === x || d.startsWith(x + '/'))) continue;
      if (!(await this.fs.stat(d ? d + '/.gitignore' : '.gitignore'))) return null;
    }
    // 拿掉變動路徑(與底下)的舊紀錄;巢狀 repo 的紀錄是 "dir/"
    const hit = (k) => {
      for (let q = k.endsWith('/') ? k.slice(0, -1) : k; ; q = q.slice(0, q.lastIndexOf('/'))) {
        if (dirty.has(q)) return true;
        if (q.lastIndexOf('/') < 0) return false;
      }
    };
    for (const k of [...files.keys()]) if (hit(k)) files.delete(k);
    const walk = this._walker(files, rules, add, ignDirs, tracked, gitlinks, cap);
    const trackedDirs = dirsOf(tracked);
    // 上層是 .git、submodule、巢狀 repo、被忽略的資料夾:整個掃描時根本不會走進去,這裡也跳過
    const skipped = (x) => {
      const parts = x.split('/');
      if (parts.includes('.git') || parts.some((_, i) => gitlinks.has(parts.slice(0, i + 1).join('/')))) return true;
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (files.has(d + '/') || (!trackedDirs.has(d) && isIgnored(rules, d, true))) return true;
      }
      return false;
    };
    // 上層也在清單裡的路徑不用另外看(掃上層時會走到)
    const tops = [...dirty].filter((x) => x && !x.split('/').slice(0, -1).some((_, i, a) => dirty.has(a.slice(0, i + 1).join('/'))));
    await Promise.all(tops.map(async (x) => {
      if (skipped(x)) return;
      if (x.endsWith('.crswap') && !tracked.has(x)) return; // Chrome 寫檔用的暫存檔(見 fsa.js list)
      const st = await this.fs.stat(x);
      if (st) { if (tracked.has(x) || !isIgnored(rules, x, false)) files.set(x, st); return; }
      // 不是檔案:新的(或搬來的)資料夾就往下掃,已經不存在就什麼都不用做(list 回傳空的)
      if (trackedDirs.has(x) || !isIgnored(rules, x, true)) await walk(x, !trackedDirs.has(x));
    }));
    if (files.size >= cap) return null;
    c.tracked = new Set(tracked);
    this._work = c;
    stats.partialWalks++;
    return files;
  }

  /**
   * 回傳 walk(dir, untrackedDir):把 dir 底下的非忽略檔案放進 files;讀過 .gitignore 的資料夾記在 ignDirs。
   * 同時讀好幾個資料夾(瀏覽器的檔案 API 每次呼叫都要來回等一下);.gitignore 只在資料夾清單裡有它時才讀。
   * untrackedDir:沒有追蹤檔案的資料夾,裡面有 .git 的話是巢狀 repo(例如切到沒有該 submodule 的分支後留下的目錄),git 只列出 "dir/"
   */
  _walker(files, rules, add, ignDirs, tracked, gitlinks, cap) {
    const trackedDirs = dirsOf(tracked); // 有追蹤檔案的資料夾(含上層):先算好,不用每個資料夾都掃一遍 index
    let active = 0;
    const waiting = [];
    const listDir = async (dir) => {
      if (active >= WALK_PARALLEL) await new Promise((r) => waiting.push(r));
      active++;
      try { return await this.fs.list(dir, { stat: true }); } finally { active--; waiting.shift()?.(); }
    };
    const walk = async (dir, untrackedDir = false) => {
      const prefix = dir ? dir + '/' : '';
      const list = await listDir(dir);
      if (untrackedDir && list.some((x) => x.name === '.git')) { files.set(prefix, null); return; }
      // 讀過的不再讀:規則重複加在後面,會蓋過子資料夾的規則(後面的優先)
      if (!ignDirs.has(dir) && list.some((x) => x.name === '.gitignore' && x.kind === 'file')) { ignDirs.add(dir); await add(prefix + '.gitignore', dir); }
      const subs = [];
      for (const e of list) {
        if (files.size >= cap) break;
        const p = prefix + e.name;
        if (e.kind === 'dir') {
          if (e.name === '.git' || gitlinks.has(p)) continue; // submodule 目錄不屬於本 repo
          const hasTracked = trackedDirs.has(p);
          if (!hasTracked && isIgnored(rules, p, true)) continue;
          subs.push(walk(p, !hasTracked));
        } else {
          if (!tracked.has(p) && isIgnored(rules, p, false)) continue;
          files.set(p, e.stat || null); // 介面卡 list 時順便帶回 stat,省掉逐檔查詢
        }
      }
      await Promise.all(subs);
    };
    return walk;
  }

  /**
   * 回傳 {staged:[{path,status}], unstaged:[...], untracked:[path], conflicts:[path]}
   * status: A 新增 / M 修改 / D 刪除
   */
  async status() {
    const head = await this.head();
    const headFiles = head.oid ? await this.flattenTree((await this.readCommit(head.oid)).tree) : new Map();
    const idx = await this.readIndex();
    await this.loadAttributes(idx.entries);
    const index = new Map();
    const conflicts = new Set();
    for (const e of idx.entries) {
      if (e.stage !== 0) conflicts.add(e.path);
      else index.set(e.path, e);
    }
    // 衝突中的檔案在 index 只有 stage 1-3,沒有 stage 0;不能拿來和 HEAD 比,否則會被當成「已暫存的刪除」
    const headNoConflict = new Map([...headFiles].filter(([p]) => !conflicts.has(p)));
    const staged = diffMaps(headNoConflict, new Map([...index].map(([p, e]) => [p, { oid: e.oid, mode: modeStr(e.mode) }])));

    const tracked = new Set(index.keys());
    const gitlinks = new Set([...index].filter(([, e]) => e.mode === GITLINK).map(([p]) => p));
    const work = await this.walkWorktree(tracked, gitlinks);
    const unstaged = [];
    const fresh = new Map(); // 內容沒變、只有時間變了的檔案:更新 index 裡的時間(= git status 的 refresh)
    const racy = Date.now() - 2000; // 剛改過的檔案不更新,否則同一秒內再改、大小又一樣時會看不出來
    for (const [path, e] of index) {
      // submodule 的內容不在本 repo 物件庫內,不比對工作區(與 git status 預設的 ignore=none 不同,但不會誤報/誤刪)
      if (e.mode === GITLINK) continue;
      if (!work.has(path)) { unstaged.push({ path, status: 'D', oldOid: e.oid }); continue; }
      const st = work.get(path) || (await this.fs.stat(path));
      const modeChanged = st && this.workMode(st, e.mode) !== e.mode; // chmod +x 也算修改(和 git 一樣)
      if (st && !modeChanged && st.size === e.size && Math.floor(st.mtimeMs / 1000) === e.mtimeS) continue; // stat 沒變,視為未修改
      const oid = await this.hashWork(path, st, e.oid);
      if (oid !== e.oid || modeChanged) unstaged.push({ path, status: 'M', oldOid: e.oid });
      else if (st && st.mtimeMs < racy) fresh.set(path, st);
    }
    if (fresh.size) await this.refreshIndexStat(idx, fresh);
    const untracked = [...work.keys()].filter((p) => !index.has(p) && !conflicts.has(p)).sort();
    return { head, staged, unstaged: unstaged.sort(byPath), untracked, conflicts: [...conflicts].sort() };
  }

  /**
   * 只看這幾個檔案的 status(暫存、取消暫存、捨棄之後用,不用掃整個工作目錄);
   * 回傳格式同 status(),用 mergeStatus() 併回完整的結果。
   */
  async statusPaths(paths) {
    const want = new Set(paths);
    const head = await this.head();
    const headFiles = head.oid ? await this.flattenTree((await this.readCommit(head.oid)).tree) : new Map();
    const idx = await this.readIndex();
    await this.loadAttributes(idx.entries);
    const index = new Map();
    const conflicts = new Set();
    for (const e of idx.entries) {
      if (!want.has(e.path)) continue;
      if (e.stage !== 0) conflicts.add(e.path);
      else index.set(e.path, e);
    }
    const sub = (m) => new Map([...m].filter(([p]) => want.has(p) && !conflicts.has(p)));
    const staged = diffMaps(sub(headFiles), new Map([...index].map(([p, e]) => [p, { oid: e.oid, mode: modeStr(e.mode) }])));
    const unstaged = [], untracked = [];
    let ignore = null;
    for (const path of [...want].sort()) {
      if (conflicts.has(path)) continue;
      const e = index.get(path);
      if (path.endsWith('/')) { if ((await this.fs.list(path.slice(0, -1))).length) untracked.push(path); continue; } // 未追蹤的巢狀 repo
      const st = await this.fs.stat(path);
      if (!e) {
        if (!st) continue;
        ignore ||= await this.loadIgnoreRules();
        if (!(await this.ignoredPath(ignore, path))) untracked.push(path);
        continue;
      }
      if (e.mode === GITLINK) continue;
      if (!st) { unstaged.push({ path, status: 'D', oldOid: e.oid }); continue; }
      const modeChanged = this.workMode(st, e.mode) !== e.mode;
      if (!modeChanged && st.size === e.size && Math.floor(st.mtimeMs / 1000) === e.mtimeS) continue;
      const oid = await this.hashWork(path, st, e.oid);
      if (oid !== e.oid || modeChanged) unstaged.push({ path, status: 'M', oldOid: e.oid });
    }
    return { head, staged, unstaged, untracked, conflicts: [...conflicts].sort() };
  }

  /** 未追蹤的檔案是否被忽略:沿路讀各層的 .gitignore(和 walkWorktree 的順序相同),上層資料夾被忽略也算 */
  async ignoredPath(ig, path) {
    ig.loaded ||= new Set();
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!ig.loaded.has(dir)) { ig.loaded.add(dir); await ig.add((dir ? dir + '/' : '') + '.gitignore', dir); }
      if (isIgnored(ig.rules, parts.slice(0, i + 1).join('/'), i < parts.length - 1)) return true;
    }
    return false;
  }

  /** 把 index 裡這些檔案的時間與大小更新成工作檔的;寫不了(index.lock、不支援的擴充)就算了,下次再比對內容 */
  async refreshIndexStat(idx, fresh) {
    if (idx.unsupported.length || !idx.checksum || (await this.fs.stat('.git/index.lock'))) return;
    // 掃描途中 index 被改過(例如剛暫存了檔案):不能用舊的內容蓋回去
    if ((await this.fs.read('.git/index'))?.slice(-20).join() !== idx.checksum) return;
    const entries = idx.entries.map((e) => {
      const st = e.stage === 0 && fresh.get(e.path);
      if (!st) return e;
      const s = Math.floor(st.mtimeMs / 1000), ns = Math.floor((st.mtimeMs % 1000) * 1e6);
      return { ...e, ctimeS: s, ctimeNs: ns, mtimeS: s, mtimeNs: ns, size: st.size };
    });
    try { await this.fs.write('.git/index', this.core.buildIndex(entries)); } catch { /* 唯讀或被占用:下次再比對內容 */ }
  }

  async indexEntryFor(path, oid, mode = 0o100644) {
    // 檔案不存在(例如取消暫存一個已刪除的檔案)或是 gitlink 目錄時 stat 為 null:
    // 用全零 stat,git 會因 stat 不符而重新比對內容,不會誤判為未修改
    const st = (await this.fs.stat(path)) || { mtimeMs: 0, size: 0 };
    const s = Math.floor(st.mtimeMs / 1000);
    const ns = Math.floor((st.mtimeMs % 1000) * 1e6);
    return { path, oid, mode, ctimeS: s, ctimeNs: ns, mtimeS: s, mtimeNs: ns, dev: 0, ino: 0, uid: 0, gid: 0, size: st.size, stage: 0, assumeValid: false, extFlags: 0 };
  }

  /** git add <paths>(檔案不存在則從 index 移除,即 git add 對刪除的行為) */
  async stage(paths) {
    const idx = await this.readIndex();
    await this.loadAttributes(idx.entries);
    const map = new Map(idx.entries.map((e) => [e.path + ':' + e.stage, e]));
    for (const path of paths) {
      if (map.get(path + ':0')?.mode === GITLINK || path.endsWith('/')) continue; // gitlink / 巢狀 repo 不以檔案方式加入
      // 解決衝突:沿用衝突版本的檔案權限(例如可執行檔),再刪掉 stage 1-3
      const conflictMode = (map.get(path + ':2') || map.get(path + ':3'))?.mode;
      for (const s of [1, 2, 3]) map.delete(path + ':' + s);
      const data = await this.fs.read(path);
      if (!data) { map.delete(path + ':0'); continue; }
      const st = this.fs.posix ? await this.fs.stat(path) : null;
      const old = map.get(path + ':0');
      const oid = await this.writeObject('blob', data, await this.crlfInFor(path, st, data, old?.oid));
      map.set(path + ':0', await this.indexEntryFor(path, oid, this.workMode(st, old ? old.mode : conflictMode ?? 0o100644)));
    }
    await this.writeIndex([...map.values()]);
  }

  /**
   * 衝突檔在 index 裡的三個版本(都可能不存在):
   * base = 共同祖先(stage 1)、ours = 目前分支(stage 2)、theirs = 傳入的(stage 3)
   */
  async conflictVersions(path) {
    const idx = await this.readIndex();
    const out = { base: null, ours: null, theirs: null };
    for (const e of idx.entries) {
      if (e.path === path && e.stage) out[['', 'base', 'ours', 'theirs'][e.stage]] = e.oid;
    }
    return out;
  }

  /**
   * 整個檔案選一邊來解衝突(= git checkout --ours/--theirs <path> 後 git add)。
   * 選到的那一邊如果是「已刪除」,就刪掉檔案並從 index 移除(= git rm)。
   */
  async resolveConflict(path, side) {
    if (side !== 'ours' && side !== 'theirs') throw new GitError(`未知的選擇 ${side}`);
    const v = await this.conflictVersions(path);
    if (!v.base && !v.ours && !v.theirs) throw new GitError(`${path} 不在衝突中`);
    const oid = v[side];
    if (oid) await this.writeWorkFile(path, oid, await this.conflictMode(path, side));
    else if (await this.fs.stat(path)) await this.fs.remove(path);
    await this.stage([path]);
  }

  /** git restore --staged <paths>:index 回到 HEAD 的版本 */
  async unstage(paths) {
    const head = await this.head();
    const headFiles = head.oid ? await this.flattenTree((await this.readCommit(head.oid)).tree) : new Map();
    const idx = await this.readIndex();
    const map = new Map(idx.entries.filter((e) => e.stage === 0).map((e) => [e.path, e]));
    for (const path of paths) {
      const h = headFiles.get(path);
      if (!h) { map.delete(path); continue; }
      const cur = map.get(path);
      if (cur && cur.oid === h.oid) continue;
      // 保留 stat 但改 oid;stat 與工作檔相符時 git 會把它當未修改,因此把 size 歸零強迫重新比對
      map.set(path, { ...(cur || (await this.indexEntryFor(path, h.oid))), oid: h.oid, mode: parseInt(h.mode, 8), size: 0 });
    }
    const others = idx.entries.filter((e) => e.stage !== 0);
    await this.writeIndex([...map.values(), ...others]);
  }

  /**
   * 直接把暫存區裡某個檔案換成這些內容(逐行還原已暫存的修改用;工作檔不動)。
   * data = null:從暫存區拿掉這個檔案。mode:暫存區原本沒有這個檔案時用的權限。
   */
  async setIndexBlob(path, data, mode = 0o100644) {
    const idx = await this.readIndex();
    const map = new Map(idx.entries.filter((e) => e.stage === 0).map((e) => [e.path, e]));
    if (data === null) map.delete(path);
    else {
      const oid = await this.writeObject('blob', data);
      const cur = map.get(path);
      // size 歸零:stat 和工作檔一樣也要重新比對內容(工作檔沒變,但暫存區的內容變了)
      map.set(path, { ...(cur || (await this.indexEntryFor(path, oid, mode))), oid, size: 0 });
    }
    await this.writeIndex([...map.values(), ...idx.entries.filter((e) => e.stage !== 0)]);
  }

  /** git restore <path>:把工作檔還原成 index 版本(會丟掉修改!) */
  async discard(paths) {
    const idx = await this.readIndex();
    const map = new Map(idx.entries.filter((e) => e.stage === 0).map((e) => [e.path, e]));
    for (const path of paths) {
      const e = map.get(path);
      if (!e || e.mode === GITLINK) continue;
      await this.writeWorkFile(path, e.oid, e.mode);
      map.set(path, await this.indexEntryFor(path, e.oid, e.mode));
    }
    await this.writeIndex([...map.values(), ...idx.entries.filter((e) => e.stage !== 0)]);
  }

  /** 把 blob 寫到工作目錄;mode 可以是數字或 '100755' 這種字串 */
  async writeWorkFile(path, oid, mode = 0o100644) {
    const m = typeof mode === 'string' ? parseInt(mode, 8) : mode;
    let data = await this.blobBytes(oid);
    if (m === 0o120000 && this.symlinks) return this.fs.symlink(path, dec.decode(data));
    if (m !== 0o120000 && this.crlfOutFor(path, data)) data = this.core.lfToCrlf(data);
    if (this.filemode) await this.fs.write(path, data, { exec: m === 0o100755 });
    else await this.fs.write(path, data);
  }

  /** 衝突檔某一邊在 index 裡的 mode */
  async conflictMode(path, side) {
    const stage = { base: 1, ours: 2, theirs: 3 }[side];
    return (await this.readIndex()).entries.find((e) => e.path === path && e.stage === stage)?.mode ?? 0o100644;
  }

  /** 由 index 建 tree 物件,回傳根 tree oid */
  async writeTreeFromIndex(entries) {
    const root = { files: [], dirs: new Map() };
    for (const e of entries) {
      const parts = e.path.split('/');
      let node = root;
      for (const d of parts.slice(0, -1)) {
        if (!node.dirs.has(d)) node.dirs.set(d, { files: [], dirs: new Map() });
        node = node.dirs.get(d);
      }
      node.files.push({ mode: modeStr(e.mode), name: parts.at(-1), oid: e.oid });
    }
    const write = async (node) => {
      const list = [...node.files];
      for (const [name, sub] of node.dirs) list.push({ mode: '040000', name, oid: await write(sub) });
      return this.writeObject('tree', this.core.buildTree(list));
    };
    return write(root);
  }

  async commit(message, author) {
    if (!message.trim()) throw new GitError('commit 訊息不能空白');
    const op = await this.opState();
    if (op && (op.kind === 'rebase' || op.kind === 'cli')) {
      throw new GitError(op.kind === 'rebase' ? 'rebase 進行中:解決衝突並暫存後,請按「繼續 rebase」' : 'repo 正在進行命令列的 rebase / am,請用命令列完成或中止');
    }
    const idx = await this.readIndex();
    if (idx.entries.some((e) => e.stage !== 0)) throw new GitError('還有未解決的衝突,請先處理');
    const head = await this.head();
    const merge = op?.kind === 'merge' ? op : null;
    const tree = await this.writeTreeFromIndex(idx.entries);
    // merge 進行中:即使 tree 與 HEAD 相同(例如 -s ours)也要能產生 merge commit
    if (head.oid && !merge) {
      const parent = await this.readCommit(head.oid);
      if (parent.tree === tree) throw new GitError('沒有任何已暫存(staged)的變更可以 commit');
    }
    const parents = [...(head.oid ? [head.oid] : []), ...(merge ? merge.heads : [])];
    // cherry-pick 解完衝突後的 commit 沿用原作者(和 git 一樣)
    const who = author || (op?.kind === 'cherry-pick' ? (await this.readCommit(op.oid)).author : null);
    const oid = await this._writeCommit(tree, parents, message, who);
    const first = message.split('\n')[0];
    const kind = merge ? 'commit (merge)' : op?.kind === 'cherry-pick' ? 'commit (cherry-pick)' : head.oid ? 'commit' : 'commit (initial)';
    await this._moveHead(head, oid, `${kind}: ${first}`);
    // 與 git commit 相同:完成後清掉狀態檔
    if (op) await this._clearOpFiles();
    return oid;
  }

  /** 寫 commit 物件。author / committer 可帶原本的時間(cherry-pick、rebase 保留作者時間) */
  async _writeCommit(tree, parents, message, author = null, committer = null) {
    const me = this.identity();
    const sig = (w) => `${w.name} <${w.email}> ${w.time !== undefined ? `${w.time} ${w.tz}` : nowStamp()}`;
    const body = [`tree ${tree}`, ...parents.map((p) => `parent ${p}`), `author ${sig(author || me)}`, `committer ${sig(committer || me)}`, '',
      message.replace(/\s+$/, '') + '\n'].join('\n');
    return this.writeObject('commit', enc.encode(body));
  }

  /** HEAD 往前移(在分支上就移分支) */
  async _moveHead(head, oid, msg) {
    if (head.detached) await this.updateRef('HEAD', oid, head.oid, msg);
    else await this.updateRef(head.ref, oid, head.oid, msg);
  }

  async _clearOpFiles() {
    for (const f of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'MERGE_RR', 'AUTO_MERGE', 'SQUASH_MSG', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
      if (await this.fs.stat(`.git/${f}`)) await this.fs.remove(`.git/${f}`);
    }
  }

  /** merge 進行中時回傳 {heads:[oid...], message},否則 null */
  async mergeState() {
    const txt = await this.readText('.git/MERGE_HEAD');
    if (txt === null) return null;
    const heads = txt.split(/\s+/).filter((x) => /^[0-9a-f]{40}$/.test(x));
    if (!heads.length) return null;
    const raw = (await this.readText('.git/MERGE_MSG')) || `Merge ${heads.map((h) => h.slice(0, 7)).join(', ')}`;
    // 去掉 git 加的 # 註解行(衝突清單等)
    const message = raw.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n').trim();
    return { heads, message };
  }

  // ------------------------------------------------------------ 進行中的操作
  /**
   * 目前進行到一半的操作(通常是有衝突停下來):
   * {kind:'merge', heads, message} / {kind:'cherry-pick'|'revert', oid, message}
   * {kind:'rebase', onto, origHead, headName, step, total, stopped, message} / {kind:'cli'}(命令列的 rebase-apply / am)
   */
  async opState() {
    if (await this.fs.stat('.git/rebase-merge/head-name')) return this.rebaseState();
    if ((await this.fs.list('.git/rebase-apply')).length) return { kind: 'cli' };
    const merge = await this.mergeState();
    if (merge) return { kind: 'merge', ...merge };
    for (const [file, kind] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']]) {
      const oid = (await this.readText(`.git/${file}`))?.trim();
      if (oid && /^[0-9a-f]{40}$/.test(oid)) {
        const raw = (await this.readText('.git/MERGE_MSG')) || '';
        return { kind, oid, message: raw.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n').trim() };
      }
    }
    return null;
  }

  async _checkClean(what) {
    const op = await this.opState();
    if (op) throw new GitError(`${OP_NAME[op.kind] || '其他操作'}還沒完成,請先完成或中止再${what}`);
    const st = await this.status();
    if (st.conflicts.length) throw new GitError(`還有衝突沒解決,不能${what}`);
    if (st.staged.length || st.unstaged.length) throw new GitError(`有還沒 commit 的修改,請先 commit 或 stash 再${what}`);
    if (!st.head.oid) throw new GitError(`還沒有任何 commit,不能${what}`);
    return st;
  }

  /** 把 ref 名稱(分支短名、origin/x、tag、oid)解析成 commit,並給 merge 訊息用的描述 */
  async _target(name) {
    for (const [ref, kind] of [[`refs/heads/${name}`, 'branch'], [`refs/remotes/${name}`, 'remote-tracking branch'], [`refs/tags/${name}`, 'tag']]) {
      const oid = await this.resolve(ref);
      if (oid) return { oid: (await this.readCommit(oid)).oid, kind, name };
    }
    const oid = await this.resolve(name);
    if (!oid) throw new GitError(`找不到 ${name}`);
    return { oid: (await this.readCommit(oid)).oid, kind: 'commit', name: oid.slice(0, 7) };
  }

  // ------------------------------------------------------------ 合併引擎(merge / cherry-pick / revert / rebase / stash 共用)
  /** oid 的所有祖先(含自己) */
  async ancestors(oid) {
    const seen = new Set();
    const stack = [oid];
    while (stack.length) {
      const o = stack.pop();
      if (seen.has(o)) continue;
      seen.add(o);
      try { stack.push(...(await this.readCommit(o)).parents); } catch { /* shallow clone 缺物件 */ }
    }
    return seen;
  }

  /**
   * 共同祖先(git merge-base)。共同祖先裡「不是別的共同祖先的 parent」的就是最近的;
   * 交叉合併時可能有好幾個,取最新的一個(git 會先把它們合併,這裡簡化)
   */
  async mergeBase(a, b) {
    const A = await this.ancestors(a);
    const common = [...(await this.ancestors(b))].filter((x) => A.has(x));
    if (!common.length) return null;
    const notBest = new Set();
    for (const c of common) for (const p of (await this.readCommit(c)).parents) notBest.add(p);
    const best = await Promise.all(common.filter((c) => !notBest.has(c)).map((c) => this.readCommit(c)));
    best.sort((x, y) => y.committer.time - x.committer.time);
    return best[0].oid;
  }

  /**
   * 三方合併兩個 tree(以檔案為單位,不偵測改名):
   * 只有一邊改 → 用那一邊;兩邊都改同一個文字檔 → 用 WASM 逐行合併;合不起來就是衝突。
   * 回傳 {clean: Map(path → {oid, mode}), conflicts: Map(path → {base, ours, theirs, work})}
   * work = 寫進工作目錄的內容(含衝突標記);null 表示保留其中一邊的檔案(二進位、修改/刪除)
   */
  async mergeTrees(baseTree, oursTree, theirsTree, labels) {
    const B = baseTree ? await this.flattenTree(baseTree) : new Map();
    const O = await this.flattenTree(oursTree);
    const T = await this.flattenTree(theirsTree);
    const same = (x, y) => (!x && !y) || (!!x && !!y && x.oid === y.oid && x.mode === y.mode);
    const isFile = (x) => x && (x.mode === '100644' || x.mode === '100755');
    const diff3 = /^z?diff3$/i.test(this.config['merge.conflictstyle'] || '');
    const clean = new Map();
    const conflicts = new Map();
    for (const p of new Set([...B.keys(), ...O.keys(), ...T.keys()])) {
      const b = B.get(p), o = O.get(p), t = T.get(p);
      let r;
      if (same(o, t)) r = o;
      else if (same(b, o)) r = t;
      else if (same(b, t)) r = o;
      else if (isFile(o) && isFile(t) && (!b || isFile(b))) {
        const [bb, ob, tb] = [b ? await this.blobBytes(b.oid) : new Uint8Array(), await this.blobBytes(o.oid), await this.blobBytes(t.oid)];
        const mode = b && o.mode === b.mode ? t.mode : o.mode;
        if (isBinary(bb) || isBinary(ob) || isBinary(tb)) { conflicts.set(p, { base: b, ours: o, theirs: t, work: null }); continue; }
        const m = this.core.merge3(bb, ob, tb, labels, diff3);
        if (m.conflicts) { conflicts.set(p, { base: b, ours: o, theirs: t, work: m.data }); continue; }
        r = { oid: await this.writeObject('blob', m.data), mode };
      } else {
        // 修改/刪除、submodule 指標不同、符號連結等:無法逐行合併
        conflicts.set(p, { base: b, ours: o, theirs: t, work: null });
        continue;
      }
      if (r) clean.set(p, r);
    }
    const all = new Set([...clean.keys(), ...conflicts.keys()]);
    for (const p of all) {
      for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
        if (all.has(p.slice(0, i))) throw new GitError(`${p.slice(0, i)} 一邊是檔案、另一邊是資料夾,這種衝突請用命令列處理`);
      }
    }
    return { clean, conflicts };
  }

  async _treeFromMap(map) {
    return this.writeTreeFromIndex([...map].map(([path, f]) => ({ path, oid: f.oid, mode: parseInt(f.mode, 8) })));
  }

  async writeWorkBytes(path, data) {
    await this.fs.write(path, this.crlfOutFor(path, data) ? this.core.lfToCrlf(data) : data);
  }

  /**
   * 把合併結果寫進工作目錄與 index。from = 目前 HEAD 的檔案(工作目錄應該和它一樣);
   * force = 不管 index 怎麼說都要重寫的路徑(中止時的衝突檔、已暫存的檔案)
   */
  async _applyResult(st, from, clean, conflicts = new Map(), force = new Set()) {
    const untracked = new Set(st.untracked);
    const clobber = [...clean.keys(), ...conflicts.keys()].filter((p) => !from.has(p) && untracked.has(p));
    if (clobber.length) throw new GitError(`以下未追蹤檔案會被覆蓋,請先移走或刪除:\n${clobber.slice(0, 10).join('\n')}`);
    await this.loadAttributesFrom(clean);
    const idx = await this.readIndex();
    const old = new Map(idx.entries.filter((e) => e.stage === 0).map((e) => [e.path, e]));
    const gone = (p) => !clean.has(p) && !conflicts.has(p);
    const removed = new Set();
    for (const [p, f] of from) {
      if (gone(p) && f.mode !== '160000' && (await this.fs.stat(p))) { await this.fs.remove(p); removed.add(p); }
    }
    // index 裡有、HEAD 沒有、結果也沒有的(例如中止合併時傳入的新檔案)
    for (const e of idx.entries) {
      if (!from.has(e.path) && gone(e.path) && !removed.has(e.path) && e.mode !== GITLINK && (await this.fs.stat(e.path))) {
        await this.fs.remove(e.path);
        removed.add(e.path);
      }
    }
    const entries = [];
    for (const [p, f] of clean) {
      const o = old.get(p);
      const mode = parseInt(f.mode, 8);
      if (f.mode === '160000') { entries.push(o && o.oid === f.oid ? o : await this.indexEntryFor(p, f.oid, GITLINK)); continue; }
      const keep = !force.has(p) && from.get(p)?.oid === f.oid && from.get(p)?.mode === f.mode && o && o.oid === f.oid;
      if (!keep) await this.writeWorkFile(p, f.oid, f.mode);
      entries.push(keep ? { ...o, mode } : await this.indexEntryFor(p, f.oid, mode));
    }
    for (const [p, c] of conflicts) {
      if (c.work) await this.writeWorkBytes(p, c.work);
      else {
        // 二進位 / 修改刪除:工作目錄留目前的版本;目前的已刪除就留傳入的
        const keep = c.ours || c.theirs;
        if (keep.mode !== '160000' && !(c.ours && from.get(p)?.oid === c.ours.oid && !force.has(p))) await this.writeWorkFile(p, keep.oid, keep.mode);
      }
      for (const [stage, x] of [[1, c.base], [2, c.ours], [3, c.theirs]]) {
        if (x) entries.push({ ...(await this.indexEntryFor(p, x.oid, parseInt(x.mode, 8))), stage });
      }
    }
    await this.writeIndex(entries);
  }

  /**
   * 工作目錄與 index 回到某個 commit(= git reset --hard,但只動「已暫存 / 衝突」的檔案;
   * 只在工作目錄改過、和這次操作無關的檔案保留,與 git merge --abort 相同)
   */
  async _resetTo(targetOid, { all = false } = {}) {
    const st = await this.status();
    const from = st.head.oid ? await this.flattenTree((await this.readCommit(st.head.oid)).tree) : new Map();
    const to = await this.flattenTree((await this.readCommit(targetOid)).tree);
    const force = new Set([...st.conflicts, ...st.staged.map((x) => x.path), ...(all ? st.unstaged.map((x) => x.path) : [])]);
    await this._applyResult({ untracked: [] }, from, to, new Map(), force);
  }

  async _writeConflictState(files, msg, conflictPaths) {
    for (const [f, v] of Object.entries(files)) await this.fs.write(`.git/${f}`, enc.encode(v));
    const note = conflictPaths.length ? `\n# Conflicts:\n${conflictPaths.map((p) => `#\t${p}`).join('\n')}\n` : '';
    await this.fs.write('.git/MERGE_MSG', enc.encode(msg.replace(/\s+$/, '') + '\n' + note));
  }

  // ------------------------------------------------------------ merge
  /**
   * 把 name 合併進目前分支。
   * 回傳 {type:'up-to-date'} / {type:'ff', oid} / {type:'merge', oid} / {type:'conflict', paths}
   */
  async merge(name, { noFF = false } = {}) {
    const st = await this._checkClean('合併');
    const head = st.head;
    const t = await this._target(name);
    const base = await this.mergeBase(head.oid, t.oid);
    if (base === t.oid) return { type: 'up-to-date' };
    const cur = await this.readCommit(head.oid);
    const other = await this.readCommit(t.oid);
    const from = await this.flattenTree(cur.tree);
    if (base === head.oid && !noFF) {
      await this._applyResult(st, from, await this.flattenTree(other.tree));
      await this._moveHead(head, t.oid, `merge ${t.name}: Fast-forward`);
      return { type: 'ff', oid: t.oid };
    }
    const into = head.detached || ['main', 'master'].includes(head.branch) ? '' : ` into ${head.branch}`;
    const msg = `Merge ${t.kind} '${t.name}'${into}`;
    const baseTree = base ? (await this.readCommit(base)).tree : null;
    const r = await this.mergeTrees(baseTree, cur.tree, other.tree, { ours: 'HEAD', theirs: t.name, base: base ? base.slice(0, 7) : 'empty tree' });
    await this._applyResult(st, from, r.clean, r.conflicts);
    if (r.conflicts.size) {
      const paths = [...r.conflicts.keys()].sort();
      await this._writeConflictState({ MERGE_HEAD: t.oid + '\n', MERGE_MODE: noFF ? 'no-ff' : '', ORIG_HEAD: head.oid + '\n' }, msg, paths);
      return { type: 'conflict', paths };
    }
    const oid = await this._writeCommit(await this._treeFromMap(r.clean), [head.oid, t.oid], msg);
    await this.fs.write('.git/ORIG_HEAD', enc.encode(head.oid + '\n'));
    await this._moveHead(head, oid, `merge ${t.name}: Merge made by the 'ort' strategy.`);
    return { type: 'merge', oid };
  }

  /** 中止 merge / cherry-pick / revert:回到開始前的樣子 */
  async abortOp() {
    const op = await this.opState();
    if (!op) throw new GitError('目前沒有進行中的操作');
    if (op.kind === 'rebase') return this.rebaseAbort();
    if (op.kind === 'cli') throw new GitError('這是命令列開始的 rebase / am,請用命令列中止');
    const head = await this.head();
    await this._resetTo(head.oid);
    await this._clearOpFiles();
    if ((await this.fs.list('.git/sequencer')).length) await this.fs.remove('.git/sequencer');
  }

  // ------------------------------------------------------------ cherry-pick / revert
  async _pickLike(oid, kind) {
    const st = await this._checkClean(kind === 'revert' ? 'revert' : 'cherry-pick');
    const head = st.head;
    const c = await this.readCommit(oid);
    if (c.parents.length !== 1) throw new GitError(c.parents.length ? '這是 merge commit,目前不支援對它 cherry-pick / revert' : '這是第一個 commit,沒有上一版可以比較');
    const subject = c.message.split('\n')[0];
    const cur = await this.readCommit(head.oid);
    const parent = await this.readCommit(c.parents[0]);
    const short = `${oid.slice(0, 7)} (${subject})`;
    const [base, theirs, msg, author, labels] = kind === 'revert'
      ? [c.tree, parent.tree, `Revert "${subject}"\n\nThis reverts commit ${oid}.\n`, null, { ours: 'HEAD', theirs: `parent of ${short}`, base: short }]
      : [parent.tree, c.tree, c.message, c.author, { ours: 'HEAD', theirs: short, base: `parent of ${short}` }];
    const r = await this.mergeTrees(base, cur.tree, theirs, labels);
    const from = await this.flattenTree(cur.tree);
    if (r.conflicts.size) {
      await this._applyResult(st, from, r.clean, r.conflicts);
      const paths = [...r.conflicts.keys()].sort();
      await this._writeConflictState({ [kind === 'revert' ? 'REVERT_HEAD' : 'CHERRY_PICK_HEAD']: oid + '\n', ORIG_HEAD: head.oid + '\n' }, msg, paths);
      return { type: 'conflict', paths };
    }
    const tree = await this._treeFromMap(r.clean);
    if (tree === cur.tree) throw new GitError(kind === 'revert' ? '這個 commit 的變更已經不在目前分支裡了,沒有東西可以 revert' : '這個 commit 的變更已經在目前分支裡了,沒有東西可以 cherry-pick');
    await this._applyResult(st, from, r.clean);
    const newOid = await this._writeCommit(tree, [head.oid], msg, author);
    await this._moveHead(head, newOid, `${kind}: ${kind === 'revert' ? msg.split('\n')[0] : subject}`);
    return { type: 'done', oid: newOid };
  }

  /** 把某個 commit 的變更複製一份到目前分支(保留原作者) */
  cherryPick(oid) { return this._pickLike(oid, 'cherry-pick'); }
  /** 新增一個「反向」commit,抵銷某個 commit 的變更 */
  revert(oid) { return this._pickLike(oid, 'revert'); }

  // ------------------------------------------------------------ rebase
  /** head 有、exclude 沒有的 commit,舊的在前(略過 merge commit,和 git rebase 預設一樣) */
  async _commitsToReplay(headOid, exclude) {
    const found = new Map();
    const stack = [headOid];
    while (stack.length) {
      const o = stack.pop();
      if (exclude.has(o) || found.has(o)) continue;
      const c = await this.readCommit(o);
      found.set(o, c);
      stack.push(...c.parents);
    }
    // 拓撲排序:parent 一定在 child 前面
    const out = [];
    const done = new Set();
    const visit = (c) => {
      const todo = [[c, 0]];
      while (todo.length) {
        const [x, i] = todo.pop();
        if (done.has(x.oid)) continue;
        const ps = x.parents.filter((p) => found.has(p) && !done.has(p));
        if (i < ps.length) { todo.push([x, i + 1]); todo.push([found.get(ps[i]), 0]); continue; }
        done.add(x.oid);
        out.push(x);
      }
    };
    [...found.values()].sort((a, b) => a.committer.time - b.committer.time).forEach(visit);
    return out.filter((c) => c.parents.length === 1);
  }

  /**
   * 把目前分支「搬到」upstream 的最新 commit 後面,一個一個重新套用。
   * 回傳 {type:'up-to-date'} / {type:'ff'} / {type:'done', count} / {type:'conflict', paths, step, total, commit}
   * 狀態寫在 .git/rebase-merge(和 git 相同位置與格式,命令列也能 git rebase --abort)
   */
  async rebase(upstream) {
    const st = await this._checkClean('rebase');
    const head = st.head;
    if (head.detached) throw new GitError('目前不在任何分支上,不能 rebase');
    const t = await this._target(upstream);
    const base = await this.mergeBase(head.oid, t.oid);
    if (base === t.oid) return { type: 'up-to-date' };
    const from = await this.flattenTree((await this.readCommit(head.oid)).tree);
    if (base === head.oid) {
      await this._applyResult(st, from, await this.flattenTree((await this.readCommit(t.oid)).tree));
      await this.updateRef(head.ref, t.oid, head.oid, `rebase (finish): ${head.ref} onto ${t.oid}`);
      return { type: 'ff' };
    }
    const list = await this._commitsToReplay(head.oid, await this.ancestors(t.oid));
    const R = '.git/rebase-merge';
    const files = {
      'head-name': head.ref, onto: t.oid, 'orig-head': head.oid, interactive: '',
      'git-rebase-todo': list.map((c) => `pick ${c.oid} ${c.message.split('\n')[0]}`).join('\n') + '\n',
      done: '', msgnum: '0', end: String(list.length),
    };
    for (const [f, v] of Object.entries(files)) await this.fs.write(`${R}/${f}`, enc.encode(v + (v && !v.endsWith('\n') ? '\n' : '')));
    await this.fs.write('.git/ORIG_HEAD', enc.encode(head.oid + '\n'));
    // 先把 HEAD 移到 upstream(不在分支上),再一個一個 commit 疊上去
    await this._applyResult(st, from, await this.flattenTree((await this.readCommit(t.oid)).tree));
    await this.fs.write('.git/HEAD', enc.encode(t.oid + '\n'));
    await this.appendReflog('HEAD', head.oid, t.oid, `rebase (start): checkout ${t.name}`);
    return this._rebaseRun();
  }

  async rebaseState() {
    const R = '.git/rebase-merge';
    const rd = async (f) => ((await this.readText(`${R}/${f}`)) ?? '').trim();
    const todo = (await rd('git-rebase-todo')).split('\n').filter((l) => l && !l.startsWith('#'));
    const stopped = await rd('stopped-sha');
    const raw = (await this.readText(`${R}/message`)) ?? (await this.readText('.git/MERGE_MSG')) ?? '';
    return {
      kind: 'rebase', headName: await rd('head-name'), onto: await rd('onto'), origHead: await rd('orig-head'),
      todo, step: +(await rd('msgnum')) || 0, total: +(await rd('end')) || 0, stopped: /^[0-9a-f]{40}$/.test(stopped) ? stopped : null,
      message: raw.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n').trim(),
    };
  }

  async _rebaseRun() {
    const R = '.git/rebase-merge';
    let s = await this.rebaseState();
    while (s.todo.length) {
      const [line, ...rest] = s.todo;
      const m = line.match(/^(pick|p)\s+([0-9a-f]{40})\b/);
      if (!m) throw new GitError(`不支援的 rebase 指令「${line}」(可能是命令列開始的互動式 rebase),請用命令列繼續`);
      const c = await this.readCommit(m[2]);
      const subject = c.message.split('\n')[0];
      const head = await this.head();
      const cur = await this.readCommit(head.oid);
      const parent = await this.readCommit(c.parents[0]);
      const short = `${c.oid.slice(0, 7)} (${subject})`;
      const r = await this.mergeTrees(parent.tree, cur.tree, c.tree, { ours: 'HEAD', theirs: short, base: `parent of ${short}` });
      const from = await this.flattenTree(cur.tree);
      const st = await this.status();
      const step = s.step + 1;
      const doneTxt = ((await this.readText(`${R}/done`)) || '') + line + '\n';
      await this.fs.write(`${R}/git-rebase-todo`, enc.encode(rest.map((x) => x + '\n').join('')));
      await this.fs.write(`${R}/done`, enc.encode(doneTxt));
      await this.fs.write(`${R}/msgnum`, enc.encode(step + '\n'));
      if (r.conflicts.size) {
        await this._applyResult(st, from, r.clean, r.conflicts);
        const paths = [...r.conflicts.keys()].sort();
        const a = c.author;
        const q = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
        await this.fs.write(`${R}/stopped-sha`, enc.encode(c.oid + '\n'));
        await this.fs.write(`${R}/message`, enc.encode(c.message));
        await this.fs.write(`${R}/author-script`, enc.encode(`GIT_AUTHOR_NAME=${q(a.name)}\nGIT_AUTHOR_EMAIL=${q(a.email)}\nGIT_AUTHOR_DATE=${q(`@${a.time} ${a.tz}`)}\n`));
        await this.fs.write('.git/REBASE_HEAD', enc.encode(c.oid + '\n'));
        await this._writeConflictState({}, c.message, paths);
        return { type: 'conflict', paths, step, total: s.total, commit: c.oid };
      }
      const tree = await this._treeFromMap(r.clean);
      if (tree !== cur.tree) {
        // 已經在 upstream 裡的變更(套用後沒有差異)就略過,和 git 一樣
        await this._applyResult(st, from, r.clean);
        const oid = await this._writeCommit(tree, [head.oid], c.message, c.author);
        await this.updateRef('HEAD', oid, head.oid, `rebase (pick): ${subject}`);
      }
      s = await this.rebaseState();
    }
    return this._rebaseFinish(s);
  }

  async _rebaseFinish(s) {
    const head = await this.head();
    await this.updateRef(s.headName, head.oid, s.origHead, `rebase (finish): ${s.headName} onto ${s.onto}`);
    await this.fs.write('.git/HEAD', enc.encode(`ref: ${s.headName}\n`));
    await this.appendReflog('HEAD', head.oid, head.oid, `rebase (finish): returning to ${s.headName}`);
    await this._clearRebaseFiles();
    return { type: 'done', count: s.total };
  }

  async _clearRebaseFiles() {
    await this.fs.remove('.git/rebase-merge');
    for (const f of ['REBASE_HEAD', 'MERGE_MSG', 'AUTO_MERGE']) if (await this.fs.stat(`.git/${f}`)) await this.fs.remove(`.git/${f}`);
  }

  /** 衝突解決(都暫存)後繼續:先 commit 停下來的那個,再套用剩下的 */
  async rebaseContinue(message) {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有衝突沒解決,請先解決並暫存');
    if (st.unstaged.length) throw new GitError('還有沒暫存的修改。解決好的檔案要先暫存，才能繼續 rebase');
    if (s.stopped) {
      const c = await this.readCommit(s.stopped);
      const idx = await this.readIndex();
      const tree = await this.writeTreeFromIndex(idx.entries);
      const head = await this.head();
      if (tree !== (await this.readCommit(head.oid)).tree) {
        const msg = message?.trim() ? message : c.message;
        const oid = await this._writeCommit(tree, [head.oid], msg, c.author);
        await this.updateRef('HEAD', oid, head.oid, `rebase (continue): ${msg.split('\n')[0]}`);
      }
      for (const f of ['stopped-sha', 'message', 'author-script']) if (await this.fs.stat(`.git/rebase-merge/${f}`)) await this.fs.remove(`.git/rebase-merge/${f}`);
      for (const f of ['REBASE_HEAD', 'MERGE_MSG']) if (await this.fs.stat(`.git/${f}`)) await this.fs.remove(`.git/${f}`);
    }
    return this._rebaseRun();
  }

  /** 略過停下來的這個 commit */
  async rebaseSkip() {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    await this._resetTo((await this.head()).oid);
    for (const f of ['stopped-sha', 'message', 'author-script']) if (await this.fs.stat(`.git/rebase-merge/${f}`)) await this.fs.remove(`.git/rebase-merge/${f}`);
    for (const f of ['REBASE_HEAD', 'MERGE_MSG']) if (await this.fs.stat(`.git/${f}`)) await this.fs.remove(`.git/${f}`);
    return this._rebaseRun();
  }

  /** 放棄 rebase:分支回到開始前的 commit */
  async rebaseAbort() {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    const head = await this.head();
    await this._resetTo(s.origHead);
    await this.fs.write('.git/HEAD', enc.encode(`ref: ${s.headName}\n`));
    await this.appendReflog('HEAD', head.oid, s.origHead, `rebase (abort): returning to ${s.headName}`);
    await this._clearRebaseFiles();
  }

  // ------------------------------------------------------------ stash
  /** [{index, name:'stash@{0}', oid, message}],最新的在前 */
  async stashList() {
    const top = await this.resolve('refs/stash');
    if (!top) return [];
    const txt = await this.readText('.git/logs/refs/stash');
    const lines = (txt || '').split('\n').filter(Boolean);
    const list = lines.length
      ? lines.map((l) => ({ oid: l.split(' ')[1], message: l.split('\t')[1] || '' })).reverse()
      : [{ oid: top, message: (await this.readCommit(top)).message.split('\n')[0] }];
    return list.map((x, i) => ({ ...x, index: i, name: `stash@{${i}}` }));
  }

  /**
   * 把目前的修改收起來(git stash push),工作目錄回到乾淨狀態。
   * 格式與 git 相同:W(工作目錄)commit 的 parent = [HEAD, I(暫存區), U(未追蹤,可選)]
   */
  async stashPush(message = '', { includeUntracked = false } = {}) {
    if (await this.opState()) throw new GitError('有進行到一半的操作,不能 stash');
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有衝突沒解決,不能 stash');
    if (!st.head.oid) throw new GitError('還沒有任何 commit,不能 stash');
    const untracked = includeUntracked ? st.untracked.filter((p) => !p.endsWith('/')) : [];
    if (!st.staged.length && !st.unstaged.length && !untracked.length) throw new GitError(st.untracked.length ? '只有未追蹤的新檔案；要一起收起來，請勾選「包含未追蹤的新檔案」' : '沒有可以 stash 的修改');
    const { oid, msg } = await this._stashCommit(st, message, untracked);
    await this.updateRef('refs/stash', oid, await this.resolve('refs/stash'), msg);
    return oid;
  }

  /** 建 stash commit(格式和 git stash 相同),並讓工作目錄回到乾淨狀態;不動 refs/stash。回傳 {oid, msg} */
  async _stashCommit(st, message, untracked) {
    const head = st.head;
    const hc = await this.readCommit(head.oid);
    const where = head.detached ? '(no branch)' : head.branch;
    const desc = `${where}: ${head.oid.slice(0, 7)} ${hc.message.split('\n')[0]}`;
    const entries = (await this.readIndex()).entries.filter((e) => e.stage === 0);
    const iCommit = await this._writeCommit(await this.writeTreeFromIndex(entries), [head.oid], `index on ${desc}`);
    // 工作目錄的版本 = 暫存區 + 未暫存的修改
    const w = new Map(entries.map((e) => [e.path, e]));
    for (const u of st.unstaged) {
      if (u.status === 'D') w.delete(u.path);
      else {
        const st = this.fs.posix ? await this.fs.stat(u.path) : null;
        const prev = w.get(u.path);
        const data = await this.fs.read(u.path);
        w.set(u.path, { ...prev, oid: await this.writeObject('blob', data, await this.crlfInFor(u.path, st, data, prev?.oid)), mode: this.workMode(st, prev?.mode) });
      }
    }
    const parents = [head.oid, iCommit];
    if (untracked.length) {
      const ue = [];
      for (const p of untracked) {
        const st = this.fs.posix ? await this.fs.stat(p) : null;
        const data = await this.fs.read(p);
        ue.push({ path: p, oid: await this.writeObject('blob', data, await this.crlfInFor(p, st, data)), mode: this.workMode(st) });
      }
      parents.push(await this._writeCommit(await this.writeTreeFromIndex(ue), [], `untracked files on ${desc}`));
    }
    const msg = message.trim() ? `On ${where}: ${message.trim()}` : `WIP on ${desc}`;
    const oid = await this._writeCommit(await this.writeTreeFromIndex([...w.values()]), parents, msg);
    await this._resetTo(head.oid, { all: true });
    for (const p of untracked) await this.fs.remove(p);
    return { oid, msg };
  }

  /**
   * 把 stash 套回目前的工作目錄(git stash apply / pop)。和 git 一樣:修改放在「未暫存」,
   * 新檔案會被暫存;有衝突時 stash 不會被刪掉。回傳 {conflicts:[path]}
   */
  async stashApply(index = 0, { pop = false } = {}) {
    const s = (await this.stashList())[index];
    if (!s) throw new GitError(`找不到 stash@{${index}}`);
    const st = await this._checkClean('套用 stash');
    const conflicts = await this._applyStash(st, s.oid);
    if (pop && !conflicts.length) await this.stashDrop(index);
    return { conflicts };
  }

  /** 把 stash commit 合併進目前的工作目錄(git stash apply 的做法),回傳衝突的檔案 */
  async _applyStash(st, oid) {
    const w = await this.readCommit(oid);
    const base = await this.readCommit(w.parents[0]);
    const cur = await this.readCommit(st.head.oid);
    const r = await this.mergeTrees(base.tree, cur.tree, w.tree, { ours: 'Updated upstream', theirs: 'Stashed changes', base: 'Stash base' });
    const ufiles = w.parents[2] ? await this.flattenTree((await this.readCommit(w.parents[2])).tree) : new Map();
    const exist = [];
    for (const p of ufiles.keys()) if (await this.fs.stat(p)) exist.push(p);
    if (exist.length) throw new GitError(`這些檔案已經存在,會被 stash 裡的新檔案覆蓋,請先移走:\n${exist.slice(0, 10).join('\n')}`);
    const from = await this.flattenTree(cur.tree);
    await this._applyResult(st, from, r.clean, r.conflicts);
    // 改過的檔案:index 退回 HEAD 的版本(= 未暫存的修改);刪除的檔案:index 保留(= 未暫存的刪除)
    const idx = await this.readIndex();
    const entries = [];
    const zero = { size: 0, mtimeS: 0, mtimeNs: 0 }; // stat 對不上,git 才會重新比對內容
    for (const e of idx.entries) {
      const h = from.get(e.path);
      entries.push(e.stage === 0 && h && (h.oid !== e.oid || parseInt(h.mode, 8) !== e.mode) ? { ...e, oid: h.oid, mode: parseInt(h.mode, 8), ...zero } : e);
    }
    for (const [p, h] of from) {
      if (!r.clean.has(p) && !r.conflicts.has(p)) entries.push({ ...(await this.indexEntryFor(p, h.oid, parseInt(h.mode, 8))), ...zero });
    }
    await this.writeIndex(entries);
    for (const [p, f] of ufiles) await this.writeWorkFile(p, f.oid, f.mode);
    return [...r.conflicts.keys()].sort();
  }

  /** 刪掉一個 stash(reflog 刪一行,refs/stash 指向剩下最新的) */
  async stashDrop(index = 0) {
    const txt = (await this.readText('.git/logs/refs/stash')) || '';
    const lines = txt.split('\n').filter(Boolean);
    const k = lines.length - 1 - index;
    if (k < 0 || k >= lines.length) {
      if (index === 0 && (await this.resolve('refs/stash'))) { await this.fs.remove('.git/refs/stash'); return; }
      throw new GitError(`找不到 stash@{${index}}`);
    }
    lines.splice(k, 1);
    if (!lines.length) {
      await this.fs.remove('.git/logs/refs/stash');
      if (await this.fs.stat('.git/refs/stash')) await this.fs.remove('.git/refs/stash');
      return;
    }
    await this.fs.write('.git/logs/refs/stash', enc.encode(lines.join('\n') + '\n'));
    await this.fs.write('.git/refs/stash', enc.encode(lines.at(-1).split(' ')[1] + '\n'));
  }

  // ------------------------------------------------------------ 分支
  async createBranch(name, startOid) {
    if (!isValidBranchName(name)) throw new GitError(`分支名稱不合法: ${name}`);
    if (await this.resolve(`refs/heads/${name}`)) throw new GitError(`分支 ${name} 已存在`);
    const oid = startOid || (await this.head()).oid;
    if (!oid) throw new GitError('目前沒有任何 commit,無法建立分支');
    await this.updateRef(`refs/heads/${name}`, oid, null, `branch: Created from ${oid.slice(0, 7)}`);
  }

  async deleteBranch(name) {
    const head = await this.head();
    if (head.branch === name && !head.detached) throw new GitError('不能刪除目前所在的分支');
    if (!(await this._deleteRef(`refs/heads/${name}`))) throw new GitError(`分支 ${name} 不存在`);
  }

  /** 刪掉一個 ref(loose 檔、packed-refs 裡的那一行、reflog);不存在回傳 false */
  async _deleteRef(ref) {
    const loose = await this.fs.stat(`.git/${ref}`);
    if (loose) await this.fs.remove(`.git/${ref}`);
    const txt = await this.readText('.git/packed-refs');
    let packed = false;
    if (txt && txt.includes(' ' + ref)) {
      const lines = txt.split('\n');
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].endsWith(' ' + ref)) { packed = true; if (lines[i + 1]?.startsWith('^')) i++; continue; }
        out.push(lines[i]);
      }
      this._packed = null;
      if (packed) await this.fs.write('.git/packed-refs', enc.encode(out.join('\n')));
    }
    const log = `.git/logs/${ref}`;
    if (await this.fs.stat(log)) await this.fs.remove(log);
    return !!loose || packed;
  }

  // ------------------------------------------------------------ 有修改也能切分支
  /**
   * 切換分支;有還沒 commit 的修改時,修改留在原本的分支上(存成 stash 格式的 commit,
   * 放在 refs/webgit/parked/<分支>,不會出現在 stash 清單),切回來時自動放回。
   * 回傳 {parked:{branch, count}|null, restored:{count, conflicts}|null}
   */
  async switchBranch(target) {
    const op = await this.opState();
    if (op) throw new GitError(`${OP_NAME[op.kind] || '其他操作'}還沒完成,請先完成或中止再切換分支`);
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有衝突沒解決,不能切換分支');
    const from = st.head;
    const tracked = st.staged.length + st.unstaged.length;
    // 新檔案也跟著留在原本的分支;太多或太大(多半是忘了加進 .gitignore 的產出檔)就照 git 的做法留在原地
    let untracked = st.untracked.filter((p) => !p.endsWith('/'));
    let size = 0;
    for (const p of untracked) { size += (await this.fs.stat(p))?.size || 0; if (size > PARK_MAX_BYTES) break; }
    if (untracked.length > PARK_MAX_FILES || size > PARK_MAX_BYTES) untracked = [];
    let parked = null;
    if (tracked || untracked.length) {
      if (from.detached || !from.oid) throw new GitError('有未提交的變更,請先 commit 或還原後再切換');
      const paths = new Set([...st.staged.map((x) => x.path), ...st.unstaged.map((x) => x.path), ...untracked]);
      const { oid } = await this._stashCommit(st, `WebGit 切換分支時留下的 ${paths.size} 個修改`, untracked);
      const ref = `${PARK}${from.branch}`;
      const old = await this.resolve(ref);
      if (old) await this._deleteRef(ref); // 理論上不會有(切回來時就放回了);保險起見蓋掉前先收進 stash 清單
      if (old) await this.updateRef('refs/stash', old, await this.resolve('refs/stash'), `On ${from.branch}: WebGit 留下的修改(舊)`);
      await this.updateRef(ref, oid, null, 'webgit: park');
      parked = { branch: from.branch, count: paths.size };
    }
    try {
      await this.checkout(target);
    } catch (e) {
      if (parked) await this.unpark(parked.branch); // 切不過去:修改放回原處
      throw e;
    }
    const isBranch = !!(await this.resolve(`refs/heads/${target}`));
    const restored = isBranch ? await this.unpark(target) : null;
    return { parked, restored };
  }

  /** 各分支留下的修改:Map(分支 → {oid, count}) */
  async parkedList() {
    const out = new Map();
    const add = async (ref, oid) => {
      let count = 0;
      try { count = +((await this.readCommit(oid)).message.match(/留下的 (\d+) 個修改/)?.[1] || 0); } catch { return; }
      out.set(ref.slice(PARK.length), { oid, count });
    };
    for (const [name, v] of await this.packedRefs()) if (name.startsWith(PARK)) await add(name, v.oid);
    const walk = async (dir) => {
      for (const e of await this.fs.list(`.git/${dir}`)) {
        const p = `${dir}/${e.name}`;
        if (e.kind === 'dir') await walk(p);
        else { const t = ((await this.readText(`.git/${p}`)) || '').trim(); if (/^[0-9a-f]{40}$/.test(t)) await add(p, t); }
      }
    };
    await walk(PARK.slice(0, -1));
    return out;
  }

  /**
   * 把 branch 留下的修改放到目前的工作目錄(切回分支時、或「改成帶過去」)。
   * 分支沒動過:暫存區和檔案放回一模一樣的樣子;分支動過了(例如 pull 過):像套用 stash 一樣合併進來。
   * 回傳 {count, conflicts} 或 null(沒有留下的修改)
   */
  async unpark(branch) {
    const ref = `${PARK}${branch}`;
    const oid = await this.resolve(ref);
    if (!oid) return null;
    const count = (await this.parkedList()).get(branch)?.count || 0;
    const st = await this.status();
    if (st.staged.length || st.unstaged.length || st.conflicts.length) throw new GitError('現在的分支上也有還沒 commit 的修改,先 commit 或 stash 再帶過來');
    const w = await this.readCommit(oid);
    let conflicts = [];
    if (w.parents[0] === st.head.oid) await this._restoreParked(st, w);
    else conflicts = await this._applyStash(st, oid);
    await this._deleteRef(ref);
    // 有衝突:內容還在 stash 清單裡,解完衝突前不會弄丟
    if (conflicts.length) await this.updateRef('refs/stash', oid, await this.resolve('refs/stash'), `On ${branch}: WebGit 留下的修改`);
    return { count, conflicts };
  }

  /** 分支還在同一個 commit:檔案 = W(+ 新檔案 U),暫存區 = I,和留下時一模一樣 */
  async _restoreParked(st, w) {
    const from = await this.flattenTree((await this.readCommit(st.head.oid)).tree);
    const wt = await this.flattenTree(w.tree);
    const it = await this.flattenTree((await this.readCommit(w.parents[1])).tree);
    const ut = w.parents[2] ? await this.flattenTree((await this.readCommit(w.parents[2])).tree) : new Map();
    await this._applyResult(st, from, wt);
    const written = new Map((await this.readIndex()).entries.map((e) => [e.path, e]));
    const zero = { size: 0, mtimeS: 0, mtimeNs: 0 }; // stat 對不上,status 才會重新比對內容(暫存區和檔案不同的檔案)
    const entries = [];
    for (const [p, f] of it) {
      const e = written.get(p);
      entries.push(e && e.oid === f.oid ? e : { ...(await this.indexEntryFor(p, f.oid, parseInt(f.mode, 8))), ...zero });
    }
    await this.writeIndex(entries);
    for (const [p, f] of ut) await this.writeWorkFile(p, f.oid, f.mode);
  }

  /**
   * 切換分支(或 detached 到某 commit)。只有在已追蹤檔案沒有未提交變更時才允許,
   * 避免覆蓋使用者的工作(與 git 在衝突時拒絕切換的行為一致,但更保守)。
   */
  async checkout(target) {
    const op = await this.opState();
    if (op) throw new GitError(`${OP_NAME[op.kind] || '其他操作'}還沒完成,請先完成或中止再切換分支`);
    const st = await this.status();
    if (st.staged.length || st.unstaged.length || st.conflicts.length) {
      throw new GitError('有未提交的變更,請先 commit 或還原後再切換分支');
    }
    const isBranch = !!(await this.resolve(`refs/heads/${target}`));
    const oid = isBranch ? await this.resolve(`refs/heads/${target}`) : await this.resolve(target);
    if (!oid) throw new GitError(`找不到 ${target}`);
    const from = st.head;
    const cur = from.oid ? await this.flattenTree((await this.readCommit(from.oid)).tree) : new Map();
    const next = await this.flattenTree((await this.readCommit(oid)).tree);

    // 未追蹤檔案若會被覆蓋,拒絕
    const untracked = new Set(st.untracked);
    const clobber = [...next.keys()].filter((p) => !cur.has(p) && untracked.has(p));
    if (clobber.length) throw new GitError(`以下未追蹤檔案會被覆蓋,請先移走:\n${clobber.slice(0, 10).join('\n')}`);

    const idx = await this.readIndex();
    const oldIndex = new Map(idx.entries.map((e) => [e.path, e]));
    await this.loadAttributesFrom(next);
    // gitlink 是目錄,不刪(git 也只會留下空的 submodule 目錄)
    for (const [p, f] of cur) if (!next.has(p) && f.mode !== '160000') await this.fs.remove(p).catch(() => {});
    const entries = [];
    for (const [p, f] of next) {
      const old = oldIndex.get(p);
      if (f.mode === '160000') { entries.push(old && old.oid === f.oid ? old : await this.indexEntryFor(p, f.oid, GITLINK)); continue; }
      const same = cur.get(p)?.oid === f.oid && cur.get(p)?.mode === f.mode;
      if (!(same && old)) await this.writeWorkFile(p, f.oid, f.mode);
      const keep = old && old.oid === f.oid && same;
      entries.push(keep ? old : await this.indexEntryFor(p, f.oid, parseInt(f.mode, 8)));
    }
    await this.writeIndex(entries);
    const fromName = from.branch || from.oid?.slice(0, 7);
    const msg = `checkout: moving from ${fromName} to ${target}`;
    if (isBranch) await this.fs.write('.git/HEAD', enc.encode(`ref: refs/heads/${target}\n`));
    else await this.fs.write('.git/HEAD', enc.encode(oid + '\n'));
    await this.appendReflog('HEAD', from.oid || ZERO, oid, msg);
  }
}

// ------------------------------------------------------------ helpers
export const OP_NAME = { merge: '合併', 'cherry-pick': 'cherry-pick', revert: 'revert', rebase: 'rebase', cli: '命令列的 rebase / am' };

/** 和 git 一樣:前 8000 bytes 有 NUL 就當二進位檔 */
function isBinary(data) {
  return data.subarray(0, 8000).includes(0);
}

function peelTag(data) {
  const m = dec.decode(data).match(/^object ([0-9a-f]{40})/);
  if (!m) throw new GitError('tag 格式錯誤');
  return m[1];
}

function modeStr(mode) {
  return typeof mode === 'number' ? mode.toString(8).padStart(6, '0') : mode;
}

function byPath(a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; }

/** 把 statusPaths(paths) 的結果併回完整的 status:這些檔案的舊紀錄換成新的 */
export function mergeStatus(full, part, paths) {
  const ps = new Set(paths);
  const keep = (list) => list.filter((x) => !ps.has(typeof x === 'string' ? x : x.path));
  return {
    head: part.head,
    staged: [...keep(full.staged), ...part.staged].sort(byPath),
    unstaged: [...keep(full.unstaged), ...part.unstaged].sort(byPath),
    untracked: [...keep(full.untracked), ...part.untracked].sort(),
    conflicts: [...keep(full.conflicts), ...part.conflicts].sort(),
  };
}

export function diffMaps(before, after) {
  const out = [];
  for (const [p, a] of after) {
    const b = before.get(p);
    if (!b) out.push({ path: p, status: 'A', newOid: a.oid });
    else if (b.oid !== a.oid || b.mode !== a.mode) out.push({ path: p, status: 'M', oldOid: b.oid, newOid: a.oid });
  }
  for (const [p, b] of before) if (!after.has(p)) out.push({ path: p, status: 'D', oldOid: b.oid });
  return out.sort(byPath);
}

export function isValidBranchName(n) {
  return !!n && !/(^[-/.]|\.\.|[\s~^:?*[\\]|@\{|\/\/|\.lock$|[/.]$)/.test(n) && n !== '@' && !/[\x00-\x1f\x7f]/.test(n);
}

function nowStamp() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${Math.floor(d.getTime() / 1000)} ${sign}${String(Math.floor(a / 60)).padStart(2, '0')}${String(a % 60).padStart(2, '0')}`;
}

/**
 * 搜尋 commit 的比對規則(WASM 與 SSH 遠端模式相同):
 * 訊息(= git log -i -F --grep)、作者「名字 <email>」(= --author)、4 碼以上十六進位時比對 hash 開頭,都不分大小寫。
 */
export function commitMatcher(query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return null;
  const hash = /^[0-9a-f]{4,40}$/.test(q) ? q : null;
  return (c) => c.message.toLowerCase().includes(q)
    || `${c.author.name} <${c.author.email}>`.toLowerCase().includes(q)
    || (hash !== null && c.oid.startsWith(hash));
}

/** 依 committer 時間(新到舊)取出 commit 的 heap;同一秒的照放進來的順序 */
class CommitHeap {
  constructor() { this.a = []; this.n = 0; }
  get size() { return this.a.length; }
  _gt(x, y) { return x.c.committer.time > y.c.committer.time || (x.c.committer.time === y.c.committer.time && x.i < y.i); }
  push(c) {
    const a = this.a;
    a.push({ c, i: this.n++ });
    for (let k = a.length - 1; k > 0;) {
      const p = (k - 1) >> 1;
      if (!this._gt(a[k], a[p])) break;
      [a[k], a[p]] = [a[p], a[k]];
      k = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let k = 0; ;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < a.length && this._gt(a[l], a[m])) m = l;
        if (r < a.length && this._gt(a[r], a[m])) m = r;
        if (m === k) break;
        [a[k], a[m]] = [a[m], a[k]];
        k = m;
      }
    }
    return top.c;
  }
}
