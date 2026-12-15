// 依需要讀 .pack:只有 .idx 放進 WASM,物件內容從 .pack 讀出需要的那一段再解析。
// 以前整個 .pack 讀進記憶體,幾 GB 的專案一打開就 out of memory。
//
// 讀檔以 PAGE 為單位快取(同一區的 commit / tree 通常放在一起,一次讀一頁就能解好幾個),
// 快取有上限(PAGE_BUDGET);還原好的物件也快取(OBJ_BUDGET),delta 鏈常常共用同一個基底。
// delta 鏈用迴圈處理,不遞迴。

const PAGE = 256 << 10; // 256 KB
const PAGE_BUDGET = 48 << 20; // 讀檔快取上限
const OBJ_BUDGET = 32 << 20; // 還原好的物件快取上限
const OBJ_MAX = 4 << 20; // 比這大的物件不放進快取
const DIRECT = 8 << 20; // 比這大的物件直接讀那一段,不經過頁快取
const MAX_CHAIN = 10000; // delta 鏈長度上限(git 預設 50;防止壞掉的 pack 造成無窮迴圈)

/** 有上限的 LRU 快取(Map 依插入順序;讀到就移到最後) */
class Lru {
  constructor(budget) { this.budget = budget; this.bytes = 0; this.map = new Map(); }
  get(k) {
    const v = this.map.get(k);
    if (v !== undefined) { this.map.delete(k); this.map.set(k, v); }
    return v;
  }
  set(k, v, size) {
    if (this.map.has(k)) return;
    this.map.set(k, v);
    v.size = size;
    this.bytes += size;
    for (const [key, old] of this.map) {
      if (this.bytes <= this.budget) break;
      this.map.delete(key);
      this.bytes -= old.size;
    }
  }
  clear() { this.map.clear(); this.bytes = 0; }
}

export class PackReader {
  /**
   * fs:git.js 的 fs 介面。有 readRange(path, start, end) 就只讀需要的部分;
   * 沒有的話(舊的 fs 介面)第一次用到時整個檔讀進 JS(不佔 WASM 記憶體,關掉專案就回收)。
   */
  constructor(core, fs, path, handle, size) {
    Object.assign(this, { core, fs, path, handle, size });
    this.pages = new Lru(PAGE_BUDGET);
    this.objs = new Lru(OBJ_BUDGET);
    this.whole = null;
  }

  static async open(core, fs, base) {
    const idx = await fs.read(`${base}.idx`);
    const st = await fs.stat(`${base}.pack`);
    if (!idx || !st) return null;
    return new PackReader(core, fs, `${base}.pack`, core.packOpen(idx, st.size), st.size);
  }

  close() {
    this.core.packClose(this.handle);
    this.pages.clear();
    this.objs.clear();
    this.whole = null;
  }

  has(oid) { return !!this.core.packLocate(this.handle, oid); }

  /** oid → {type, data};不在這個 pack 裡回傳 null */
  async get(oid) {
    const loc = this.core.packLocate(this.handle, oid);
    return loc ? this.readAt(loc) : null;
  }

  async readAt(loc) {
    // 從目標往基底找,直到遇到完整物件或快取裡有的;再由基底往回依序套用 delta
    const chain = [];
    let cur = loc, base = null;
    for (;;) {
      if (chain.length > MAX_CHAIN) throw new Error('pack 的 delta 鏈過長');
      const hit = this.objs.get(cur.off);
      if (hit) { base = hit; break; }
      const e = this.core.packEntry(await this.bytes(cur.off, cur.end), cur.off);
      if (e.type) { base = { type: e.type, data: e.data }; this.remember(cur.off, base); break; }
      chain.push({ off: cur.off, delta: e.delta });
      if (e.baseOid) {
        cur = this.core.packLocate(this.handle, e.baseOid);
        if (!cur) throw new Error(`pack 的 delta 基底 ${e.baseOid} 不在同一個 pack 裡(不支援 thin pack)`);
      } else {
        cur = this.core.packEnd(this.handle, e.baseOff);
        if (!cur) throw new Error('pack 的 delta 基底位置錯誤');
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      base = { type: base.type, data: this.core.applyDelta(base.data, chain[i].delta) };
      this.remember(chain[i].off, base);
    }
    return { type: base.type, data: base.data };
  }

  remember(off, obj) {
    if (obj.data.length <= OBJ_MAX) this.objs.set(off, obj, obj.data.length + 64);
  }

  /** .pack 的 [start, end) */
  async bytes(start, end) {
    if (!this.fs.readRange) {
      if (!this.whole) this.whole = await this.fs.read(this.path);
      if (!this.whole) throw new Error(`讀不到 ${this.path}`);
      return this.whole.subarray(start, end);
    }
    if (end - start > DIRECT) return this.read(start, end);
    const first = Math.floor(start / PAGE), last = Math.floor((end - 1) / PAGE);
    if (first === last) { const p = await this.page(first); return p.subarray(start - first * PAGE, end - first * PAGE); }
    const out = new Uint8Array(end - start);
    for (let n = first; n <= last; n++) {
      const p = await this.page(n);
      const from = Math.max(start, n * PAGE), to = Math.min(end, n * PAGE + p.length);
      out.set(p.subarray(from - n * PAGE, to - n * PAGE), from - start);
    }
    return out;
  }

  async page(n) {
    const hit = this.pages.get(n);
    if (hit) return hit.data;
    const data = await this.read(n * PAGE, Math.min(this.size, (n + 1) * PAGE));
    this.pages.set(n, { data }, data.length);
    return data;
  }

  async read(start, end) {
    const d = await this.fs.readRange(this.path, start, end);
    if (!d || d.length !== end - start) throw new Error(`讀不到 ${this.path} 的 ${start}~${end}(檔案可能被 git gc 換掉了)`);
    return d;
  }
}
