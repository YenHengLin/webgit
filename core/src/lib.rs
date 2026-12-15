//! webgit_core — Git 物件層的 WebAssembly 核心。
//!
//! 不依賴 wasm-bindgen:以最小 C ABI 匯出函式,JS 端用 `alloc` 配置記憶體、
//! 寫入輸入、呼叫函式,再用 `result_ptr/result_len` 取回輸出。
//! 回傳碼:>=0 成功(意義依函式而定),-1 失敗(result 內為 UTF-8 錯誤訊息)。

pub mod diff;
pub mod index;
pub mod merge;
pub mod objects;
pub mod pack;

use std::cell::RefCell;
use std::collections::HashMap;

thread_local! {
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static PACKS: RefCell<HashMap<i32, pack::PackIndex>> = RefCell::new(HashMap::new());
    static NEXT_PACK: RefCell<i32> = const { RefCell::new(1) };
}

fn set_result(v: Vec<u8>) {
    RESULT.with(|r| *r.borrow_mut() = v);
}

fn finish(r: Result<Vec<u8>, String>) -> i32 {
    match r {
        Ok(v) => {
            set_result(v);
            0
        }
        Err(e) => {
            set_result(e.into_bytes());
            -1
        }
    }
}

/// # Safety
/// 呼叫端保證 ptr/len 是先前 `alloc` 出來且已寫入的區段。
unsafe fn input<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

/// 取得輸入的所有權(避免大檔如 packfile 複製一次)。
unsafe fn take_input(ptr: *mut u8, len: usize) -> Vec<u8> {
    if len == 0 {
        Vec::new()
    } else {
        Vec::from_raw_parts(ptr, len, len)
    }
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// ptr 必須來自 `alloc(len)`。
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub extern "C" fn result_ptr() -> *const u8 {
    RESULT.with(|r| r.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    RESULT.with(|r| r.borrow().len())
}

// ---------------------------------------------------------------- zlib / sha1

#[no_mangle]
pub unsafe extern "C" fn zlib_inflate(ptr: *const u8, len: usize) -> i32 {
    finish(objects::inflate(input(ptr, len)))
}

#[no_mangle]
pub unsafe extern "C" fn zlib_deflate(ptr: *const u8, len: usize) -> i32 {
    finish(Ok(miniz_oxide::deflate::compress_to_vec_zlib(input(ptr, len), 1)))
}

/// result = 40 字元 hex
#[no_mangle]
pub unsafe extern "C" fn sha1_hex(ptr: *const u8, len: usize) -> i32 {
    finish(Ok(sha1_smol::Sha1::from(input(ptr, len)).digest().to_string().into_bytes()))
}

/// 以 git 規則雜湊物件(`<type> <len>\0<data>`)。kind: 1 commit 2 tree 3 blob 4 tag
/// autocrlf=1 時先把 CRLF 正規化為 LF(僅對文字檔)。result = 40 字元 hex
#[no_mangle]
pub unsafe extern "C" fn hash_object(kind: u32, autocrlf: u32, ptr: *const u8, len: usize) -> i32 {
    let data = input(ptr, len);
    let norm;
    let data = if autocrlf == 1 && kind == 3 {
        norm = objects::crlf_to_lf(data);
        &norm[..]
    } else {
        data
    };
    finish(objects::kind_name(kind).map(|k| objects::hash(k, data).into_bytes()))
}

/// 產生 loose object 檔內容(壓縮後)。result = 40 hex + 壓縮資料
#[no_mangle]
pub unsafe extern "C" fn encode_loose(kind: u32, autocrlf: u32, ptr: *const u8, len: usize) -> i32 {
    let data = input(ptr, len);
    let norm;
    let data = if autocrlf == 1 && kind == 3 {
        norm = objects::crlf_to_lf(data);
        &norm[..]
    } else {
        data
    };
    finish(objects::kind_name(kind).map(|k| objects::encode_loose(k, data)))
}

/// 解析 loose object(已壓縮的檔案內容)。result = 1 byte 類型碼 + 內容
#[no_mangle]
pub unsafe extern "C" fn decode_loose(ptr: *const u8, len: usize) -> i32 {
    finish(objects::decode_loose(input(ptr, len)))
}

/// LF -> CRLF(checkout 時,autocrlf=true 用)。二進位檔原樣回傳。
#[no_mangle]
pub unsafe extern "C" fn lf_to_crlf(ptr: *const u8, len: usize) -> i32 {
    finish(Ok(objects::lf_to_crlf(input(ptr, len))))
}

// ---------------------------------------------------------------- 物件解析

/// 解析 commit 內容 -> JSON
#[no_mangle]
pub unsafe extern "C" fn parse_commit(ptr: *const u8, len: usize) -> i32 {
    finish(objects::parse_commit(input(ptr, len)).map(|v| v.to_string().into_bytes()))
}

/// 解析 tree 內容 -> JSON 陣列 [{mode,name,oid}]
#[no_mangle]
pub unsafe extern "C" fn parse_tree(ptr: *const u8, len: usize) -> i32 {
    finish(objects::parse_tree(input(ptr, len)).map(|v| v.to_string().into_bytes()))
}

/// JSON [{mode,name,oid}] -> tree 物件內容(會依 git 規則排序)
#[no_mangle]
pub unsafe extern "C" fn build_tree(ptr: *const u8, len: usize) -> i32 {
    finish(objects::build_tree(input(ptr, len)))
}

// ---------------------------------------------------------------- packfile

/// 載入 pack 的 idx(取得 idx 記憶體的所有權);pack_size 是 .pack 檔的大小。回傳 handle(>0)。
/// .pack 本身不進 WASM:JS 依 pack_locate 給的範圍讀出那一段,再交給 pack_entry 解析。
#[no_mangle]
pub unsafe extern "C" fn pack_open(idx_ptr: *mut u8, idx_len: usize, pack_size: f64) -> i32 {
    let idx_bytes = take_input(idx_ptr, idx_len);
    match pack::PackIndex::new(idx_bytes, pack_size as u64) {
        Ok(p) => {
            let h = NEXT_PACK.with(|n| {
                let mut n = n.borrow_mut();
                let h = *n;
                *n += 1;
                h
            });
            PACKS.with(|ps| ps.borrow_mut().insert(h, p));
            set_result(Vec::new());
            h
        }
        Err(e) => {
            set_result(e.into_bytes());
            -1
        }
    }
}

#[no_mangle]
pub extern "C" fn pack_close(handle: i32) {
    PACKS.with(|ps| ps.borrow_mut().remove(&handle));
}

fn with_pack<T>(handle: i32, f: impl FnOnce(&pack::PackIndex) -> Result<T, String>) -> Result<T, String> {
    PACKS.with(|ps| match ps.borrow().get(&handle) {
        Some(p) => f(p),
        None => Err(format!("pack handle {handle} 不存在")),
    })
}

fn range_result(r: Result<Option<(u64, u64)>, String>) -> i32 {
    match r {
        Ok(Some((off, end))) => {
            let mut out = off.to_le_bytes().to_vec();
            out.extend_from_slice(&end.to_le_bytes());
            set_result(out);
            1
        }
        Ok(None) => {
            set_result(Vec::new());
            0
        }
        Err(e) => finish(Err(e)),
    }
}

/// 找物件(oid 為 40 hex)。回傳 1 找到(result = off u64 LE + end u64 LE),0 沒有,-1 錯誤
#[no_mangle]
pub unsafe extern "C" fn pack_locate(handle: i32, oid_ptr: *const u8, oid_len: usize) -> i32 {
    let oid = match std::str::from_utf8(input(oid_ptr, oid_len)) {
        Ok(s) => s.to_string(),
        Err(_) => return finish(Err("oid 不是 UTF-8".into())),
    };
    range_result(with_pack(handle, |p| p.locate_hex(&oid)))
}

/// 位置 off 的物件的結尾(給 OFS_DELTA 的基底用)。回傳 1(result 同 pack_locate),0 不是物件開頭
#[no_mangle]
pub extern "C" fn pack_end(handle: i32, off: f64) -> i32 {
    let off = off as u64;
    range_result(with_pack(handle, |p| Ok(p.end_of(off).map(|e| (off, e)))))
}

/// 解析 pack 裡位置 off 的物件(輸入 = 從 off 到物件結尾的資料)。
/// result:類型碼 1~4 + 內容;6 + 基底位置 u64 LE + delta;7 + 基底 oid(20 bytes)+ delta
#[no_mangle]
pub unsafe extern "C" fn pack_entry(ptr: *const u8, len: usize, off: f64) -> i32 {
    finish(pack::parse_entry(input(ptr, len), off as u64).map(|e| match e {
        pack::Entry::Full(kind, data) => {
            let mut out = Vec::with_capacity(data.len() + 1);
            out.push(kind);
            out.extend_from_slice(&data);
            out
        }
        pack::Entry::OfsDelta(base, delta) => {
            let mut out = Vec::with_capacity(delta.len() + 9);
            out.push(6);
            out.extend_from_slice(&base.to_le_bytes());
            out.extend_from_slice(&delta);
            out
        }
        pack::Entry::RefDelta(oid, delta) => {
            let mut out = Vec::with_capacity(delta.len() + 21);
            out.push(7);
            out.extend_from_slice(&oid);
            out.extend_from_slice(&delta);
            out
        }
    }))
}

/// 套用 delta。輸入 = 基底長度 u32 LE + 基底 + delta
#[no_mangle]
pub unsafe extern "C" fn delta_apply(ptr: *const u8, len: usize) -> i32 {
    let d = input(ptr, len);
    if d.len() < 4 {
        return finish(Err("delta 輸入不完整".into()));
    }
    let n = u32::from_le_bytes([d[0], d[1], d[2], d[3]]) as usize;
    match d.get(4..4 + n) {
        Some(base) => finish(pack::apply_delta(base, &d[4 + n..])),
        None => finish(Err("delta 輸入不完整".into())),
    }
}

/// 列出 pack 內所有 oid(以 '\n' 分隔),用於縮寫 oid 解析。
#[no_mangle]
pub extern "C" fn pack_list(handle: i32) -> i32 {
    finish(with_pack(handle, |p| Ok(p.list_hex().join("\n").into_bytes())))
}

/// pack 裡有幾個物件
#[no_mangle]
pub extern "C" fn pack_count(handle: i32) -> i32 {
    with_pack(handle, |p| Ok(p.count() as i32)).unwrap_or(-1)
}

/// 放掉上一次的輸出(很大的物件讀完後不要一直佔著 WASM 記憶體)
#[no_mangle]
pub extern "C" fn result_clear() {
    set_result(Vec::new());
}

// ---------------------------------------------------------------- index

/// 解析 .git/index -> JSON {version, entries:[...], unsupported:[ext...]}
#[no_mangle]
pub unsafe extern "C" fn index_parse(ptr: *const u8, len: usize) -> i32 {
    finish(index::parse(input(ptr, len)).map(|v| v.to_string().into_bytes()))
}

/// JSON {entries:[...]} -> .git/index 位元組(含尾端 SHA-1)
#[no_mangle]
pub unsafe extern "C" fn index_build(ptr: *const u8, len: usize) -> i32 {
    finish(index::build(input(ptr, len)))
}

// ---------------------------------------------------------------- diff

/// 文字 diff。輸入為 a_len(u32 LE) + a + b。result = JSON {binary, hunks:[...]}
#[no_mangle]
pub unsafe extern "C" fn text_diff(ptr: *const u8, len: usize, context: u32) -> i32 {
    finish(diff::diff_packed(input(ptr, len), context as usize).map(|v| v.to_string().into_bytes()))
}

/// 三方合併文字檔。輸入格式見 merge::merge_packed;回傳值 = 衝突處數(>=0),result = 合併結果
#[no_mangle]
pub unsafe extern "C" fn text_merge(ptr: *const u8, len: usize) -> i32 {
    match merge::merge_packed(input(ptr, len)) {
        Ok((out, n)) => {
            set_result(out);
            n as i32
        }
        Err(e) => {
            set_result(e.into_bytes());
            -1
        }
    }
}
