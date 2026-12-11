// 載入 webgit_core.wasm 並包成好用的 JS 函式。瀏覽器與 Node 共用。
const enc = new TextEncoder();
const dec = new TextDecoder();

export async function loadCore(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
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
    }
  }
  const json = (r) => JSON.parse(dec.decode(r.out));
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
    // pack:pack 與 idx 的記憶體所有權交給 wasm,不用 dealloc
    packOpen(pack, idx) {
      const pp = put(pack), ip = put(idx);
      const h = ex.pack_open(pp, pack.length, ip, idx.length);
      if (h < 0) fail();
      return h;
    },
    packGet(h, oid) {
      const r = run(ex.pack_get, oid, h);
      if (r.rc === 0) return null;
      return { type: KIND_NAME[r.out[0]], data: r.out.subarray(1) };
    },
    packList(h) {
      if (ex.pack_list(h) < 0) fail();
      const s = dec.decode(result());
      return s ? s.split('\n') : [];
    },
    packClose: (h) => ex.pack_close(h),
    memoryBytes: () => ex.memory.buffer.byteLength,
  };
}
