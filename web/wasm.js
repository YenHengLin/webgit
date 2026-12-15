// 載入 webgit_core.wasm 並包成好用的 JS 函式。瀏覽器與 Node 共用。
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * bytes:wasm 檔內容,或已編譯好的 WebAssembly.Module(重建 instance 用:WASM 記憶體只會變大不會縮,
 * 換專案時丟掉舊的 instance、用同一個 Module 建新的,記憶體才會真的還回去)
 */
export async function loadCore(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : await WebAssembly.compile(bytes);
  const instance = await WebAssembly.instantiate(module, {});
  const ex = instance.exports;

  const put = (u8) => {
    const p = ex.alloc(u8.length);
    new Uint8Array(ex.memory.buffer, p, u8.length).set(u8);
    return p;
  };
  const result = () => new Uint8Array(ex.memory.buffer, ex.result_ptr(), ex.result_len()).slice();
  const fail = () => { throw new Error('[wasm] ' + dec.decode(result())); };

  // 一般呼叫:輸入用完即釋放
  function run(fn, u8, ...pre) {
    if (typeof u8 === 'string') u8 = enc.encode(u8);
    const p = put(u8);
    try {
      const rc = fn(...pre, p, u8.length);
      if (rc < 0) fail();
      return { rc, out: result() };
    } finally {
      ex.dealloc(p, u8.length);
      if (ex.result_len() > BIG) ex.result_clear();
    }
  }
  const json = (r) => JSON.parse(dec.decode(r.out));
  const BIG = 1 << 20; // 超過 1 MB 的輸出取回後就放掉,不要一直佔著 WASM 記憶體
  const range = (u8) => { const dv = new DataView(u8.buffer, u8.byteOffset, 16); return { off: Number(dv.getBigUint64(0, true)), end: Number(dv.getBigUint64(8, true)) }; };
  const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
  const text = (r) => dec.decode(r.out);

  const KIND = { commit: 1, tree: 2, blob: 3, tag: 4 };
  const KIND_NAME = ['', 'commit', 'tree', 'blob', 'tag'];

  return {
    inflate: (u8) => run(ex.zlib_inflate, u8).out,
    deflate: (u8) => run(ex.zlib_deflate, u8).out,
    sha1: (u8) => text(run(ex.sha1_hex, u8)),
    hashObject: (kind, u8, autocrlf = false) => text(run(ex.hash_object, u8, KIND[kind], autocrlf ? 1 : 0)),
    /** @returns {{oid:string, compressed:Uint8Array}} */
    encodeLoose(kind, u8, autocrlf = false) {
      const out = run(ex.encode_loose, u8, KIND[kind], autocrlf ? 1 : 0).out;
      return { oid: dec.decode(out.subarray(0, 40)), compressed: out.subarray(40) };
    },
    decodeLoose(u8) {
      const out = run(ex.decode_loose, u8).out;
      return { type: KIND_NAME[out[0]], data: out.subarray(1) };
    },
    lfToCrlf: (u8) => run(ex.lf_to_crlf, u8).out,
    parseCommit: (u8) => json(run(ex.parse_commit, u8)),
    parseTree: (u8) => json(run(ex.parse_tree, u8)),
    buildTree: (entries) => run(ex.build_tree, JSON.stringify(entries)).out,
    parseIndex: (u8) => json(run(ex.index_parse, u8)),
    buildIndex: (entries) => run(ex.index_build, JSON.stringify({ entries })).out,
    diff(a, b, context = 3) {
      const buf = new Uint8Array(4 + a.length + b.length);
      new DataView(buf.buffer).setUint32(0, a.length, true);
      buf.set(a, 4);
      buf.set(b, 4 + a.length);
      const p = put(buf);
      try {
        if (ex.text_diff(p, buf.length, context) < 0) fail();
        return JSON.parse(dec.decode(result()));
      } finally {
        ex.dealloc(p, buf.length);
      }
    },
    /**
     * 三方合併文字檔(和 git merge-file 一樣)。labels: {ours, theirs, base}
     * @returns {{data: Uint8Array, conflicts: number}}
     */
    merge3(base, ours, theirs, labels = {}, diff3 = false) {
      const parts = [base, ours, theirs, enc.encode(labels.ours || 'ours'), enc.encode(labels.theirs || 'theirs'), enc.encode(labels.base || 'base')];
      const buf = new Uint8Array(4 + parts.reduce((n, x) => n + 4 + x.length, 0));
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, diff3 ? 1 : 0, true);
      let o = 4;
      for (const x of parts) { dv.setUint32(o, x.length, true); buf.set(x, o + 4); o += 4 + x.length; }
      const p = put(buf);
      try {
        const rc = ex.text_merge(p, buf.length);
        if (rc < 0) fail();
        return { data: result(), conflicts: rc };
      } finally {
        ex.dealloc(p, buf.length);
      }
    },
    // pack:只有 idx 放進 WASM(所有權交給 wasm,不用 dealloc);.pack 由 JS 依需要讀出一段一段(見 pack.js)
    packOpen(idx, packSize) {
      const ip = put(idx);
      const h = ex.pack_open(ip, idx.length, packSize);
      if (h < 0) fail();
      return h;
    },
    /** oid → {off, end}(物件在 .pack 裡的範圍)或 null */
    packLocate(h, oid) {
      const r = run(ex.pack_locate, oid, h);
      return r.rc === 1 ? range(r.out) : null;
    },
    /** 位置 off 的物件的範圍 {off, end};off 不是物件開頭時 null */
    packEnd(h, off) {
      const rc = ex.pack_end(h, off);
      if (rc < 0) fail();
      return rc === 1 ? range(result()) : null;
    },
    /** 解析 .pack 裡位置 off 的物件:{type, data} 或 {delta, baseOff} 或 {delta, baseOid} */
    packEntry(bytes, off) {
      const p = put(bytes);
      let out;
      try {
        if (ex.pack_entry(p, bytes.length, off) < 0) fail();
        out = result();
      } finally {
        ex.dealloc(p, bytes.length);
        if (out && out.length > BIG) ex.result_clear();
      }
      const k = out[0];
      if (k >= 1 && k <= 4) return { type: KIND_NAME[k], data: out.subarray(1) };
      if (k === 6) return { baseOff: Number(new DataView(out.buffer, out.byteOffset + 1, 8).getBigUint64(0, true)), delta: out.subarray(9) };
      return { baseOid: hex(out.subarray(1, 21)), delta: out.subarray(21) };
    },
    applyDelta(base, delta) {
      const buf = new Uint8Array(4 + base.length + delta.length);
      new DataView(buf.buffer).setUint32(0, base.length, true);
      buf.set(base, 4);
      buf.set(delta, 4 + base.length);
      const p = put(buf);
      try {
        if (ex.delta_apply(p, buf.length) < 0) fail();
        return result();
      } finally {
        ex.dealloc(p, buf.length);
        if (ex.result_len() > BIG) ex.result_clear();
      }
    },
    packList(h) {
      if (ex.pack_list(h) < 0) fail();
      const s = dec.decode(result());
      return s ? s.split('\n') : [];
    },
    packCount: (h) => ex.pack_count(h),
    packClose: (h) => ex.pack_close(h),
    memoryBytes: () => ex.memory.buffer.byteLength,
    module,
  };
}
