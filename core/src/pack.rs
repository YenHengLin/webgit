//! packfile(.pack + .idx v2)讀取與 delta 還原。
//!
//! 只把 .idx 放進記憶體;.pack 由 JS 依需要讀出一段一段交給這裡解析。
//! 以前整個 .pack 讀進 WASM,幾 GB 的專案一打開就超過記憶體上限,
//! 而且 WASM 的記憶體只會變大不會縮回去。
//!
//! 讀一個物件的流程(由 JS 驅動,因為讀檔是非同步的):
//! 1. `locate(oid)` → 物件在 pack 裡的 [off, end)(end = 下一個物件的開頭)
//! 2. JS 讀出那一段 → `parse_entry(bytes, off)` → 完整物件,或 delta + 基底位置
//! 3. 是 delta 就重複 1~2 找基底,最後由 JS 依序 `apply_delta`(迴圈,不遞迴)

use crate::objects::unhex;

pub struct PackIndex {
    idx: Vec<u8>,
    count: usize,
    /// 所有物件的開頭位置,排好序:找「下一個物件從哪裡開始」= 這個物件的結尾
    sorted: Vec<u64>,
    /// .pack 檔大小(最後 20 bytes 是 checksum,不屬於任何物件)
    pack_size: u64,
}

fn be32(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

impl PackIndex {
    pub fn new(idx: Vec<u8>, pack_size: u64) -> Result<Self, String> {
        if idx.len() < 8 + 256 * 4 || idx[..4] != [0xff, 0x74, 0x4f, 0x63] || be32(&idx, 4) != 2 {
            return Err("只支援 pack idx v2".into());
        }
        let count = be32(&idx, 8 + 255 * 4) as usize;
        if idx.len() < 8 + 256 * 4 + count * 28 + 40 {
            return Err("pack idx 檔案不完整".into());
        }
        if pack_size < 32 {
            return Err("不是 packfile".into());
        }
        let mut p = PackIndex { idx, count, sorted: Vec::new(), pack_size };
        let mut sorted: Vec<u64> = (0..count).map(|i| p.offset_at(i)).collect();
        sorted.sort_unstable();
        p.sorted = sorted;
        Ok(p)
    }

    pub fn count(&self) -> usize {
        self.count
    }

    fn oid_at(&self, i: usize) -> &[u8] {
        let base = 8 + 256 * 4 + i * 20;
        &self.idx[base..base + 20]
    }

    fn offset_at(&self, i: usize) -> u64 {
        let off_tab = 8 + 256 * 4 + self.count * 24;
        let v = be32(&self.idx, off_tab + i * 4);
        if v & 0x8000_0000 == 0 {
            v as u64
        } else {
            let large = off_tab + self.count * 4 + ((v & 0x7fff_ffff) as usize) * 8;
            let hi = be32(&self.idx, large) as u64;
            let lo = be32(&self.idx, large + 4) as u64;
            (hi << 32) | lo
        }
    }

    fn find(&self, oid: &[u8]) -> Option<u64> {
        let first = oid[0] as usize;
        let lo0 = if first == 0 { 0 } else { be32(&self.idx, 8 + (first - 1) * 4) as usize };
        let hi0 = be32(&self.idx, 8 + first * 4) as usize;
        let (mut lo, mut hi) = (lo0, hi0);
        while lo < hi {
            let mid = (lo + hi) / 2;
            match self.oid_at(mid).cmp(oid) {
                std::cmp::Ordering::Equal => return Some(self.offset_at(mid)),
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
            }
        }
        None
    }

    /// 物件 off 的結尾(下一個物件的開頭,或 pack 結尾的 checksum 之前)
    pub fn end_of(&self, off: u64) -> Option<u64> {
        let i = self.sorted.binary_search(&off).ok()?;
        Some(self.sorted.get(i + 1).copied().unwrap_or(self.pack_size - 20))
    }

    /// oid(20 bytes)→ (off, end)
    pub fn locate(&self, oid: &[u8]) -> Option<(u64, u64)> {
        let off = self.find(oid)?;
        Some((off, self.end_of(off)?))
    }

    pub fn locate_hex(&self, oid: &str) -> Result<Option<(u64, u64)>, String> {
        let raw = unhex(oid)?;
        if raw.len() != 20 {
            return Err("oid 必須 40 hex".into());
        }
        Ok(self.locate(&raw))
    }

    pub fn list_hex(&self) -> Vec<String> {
        (0..self.count)
            .map(|i| self.oid_at(i).iter().map(|b| format!("{b:02x}")).collect())
            .collect()
    }
}

/// pack 裡一個物件解析的結果
pub enum Entry {
    /// 完整物件:類型碼(1 commit 2 tree 3 blob 4 tag)與內容
    Full(u8, Vec<u8>),
    /// OFS_DELTA:基底在 pack 裡的位置
    OfsDelta(u64, Vec<u8>),
    /// REF_DELTA:基底的 oid(20 bytes)
    RefDelta(Vec<u8>, Vec<u8>),
}

/// 解析 pack 裡位置 off 的物件。bytes = 從 off 開始到這個物件結尾的資料
pub fn parse_entry(p: &[u8], off: u64) -> Result<Entry, String> {
    let byte = |i: usize| p.get(i).copied().ok_or_else(|| "pack 物件資料不完整".to_string());
    let mut i = 0;
    let mut c = byte(i)?;
    i += 1;
    let kind = (c >> 4) & 7;
    let mut size = (c & 15) as usize;
    let mut shift = 4;
    while c & 0x80 != 0 {
        c = byte(i)?;
        i += 1;
        if shift > 56 {
            return Err("pack 物件大小欄位錯誤".into());
        }
        size |= ((c & 0x7f) as usize) << shift;
        shift += 7;
    }
    match kind {
        1..=4 => Ok(Entry::Full(kind, inflate_sized(&p[i..], size)?)),
        6 => {
            let mut c = byte(i)?;
            i += 1;
            let mut rel = (c & 0x7f) as u64;
            while c & 0x80 != 0 {
                c = byte(i)?;
                i += 1;
                rel = ((rel + 1) << 7) | (c & 0x7f) as u64;
            }
            let base = off.checked_sub(rel).ok_or("ofs_delta 基底越界")?;
            Ok(Entry::OfsDelta(base, inflate_sized(&p[i..], size)?))
        }
        7 => {
            let oid = p.get(i..i + 20).ok_or("pack 物件資料不完整")?.to_vec();
            Ok(Entry::RefDelta(oid, inflate_sized(&p[i + 20..], size)?))
        }
        k => Err(format!("未知 pack 物件類型 {k}")),
    }
}

/// 解壓 zlib 串流(後面可能接著其他資料),輸出大小已知。
fn inflate_sized(data: &[u8], size: usize) -> Result<Vec<u8>, String> {
    use miniz_oxide::inflate::core::{decompress, inflate_flags::*, DecompressorOxide};
    use miniz_oxide::inflate::TINFLStatus;
    let mut st = DecompressorOxide::new();
    let mut out = vec![0u8; size];
    let flags = TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;
    let (status, _in, written) = decompress(&mut st, data, &mut out, 0, flags);
    match status {
        TINFLStatus::Done if written == size => Ok(out),
        TINFLStatus::Done => Err(format!("pack 物件大小不符: 預期 {size} 得到 {written}")),
        s => Err(format!("pack 解壓失敗: {s:?}")),
    }
}

fn varint(d: &[u8], i: &mut usize) -> Result<usize, String> {
    let mut v = 0usize;
    let mut shift = 0;
    loop {
        let c = *d.get(*i).ok_or("delta 資料不完整")?;
        *i += 1;
        if shift > 56 {
            return Err("delta 大小欄位錯誤".into());
        }
        v |= ((c & 0x7f) as usize) << shift;
        shift += 7;
        if c & 0x80 == 0 {
            return Ok(v);
        }
    }
}

pub fn apply_delta(base: &[u8], delta: &[u8]) -> Result<Vec<u8>, String> {
    let mut i = 0;
    let src = varint(delta, &mut i)?;
    if src != base.len() {
        return Err("delta 基底大小不符".into());
    }
    let dst = varint(delta, &mut i)?;
    let mut out = Vec::with_capacity(dst);
    let byte = |i: usize| delta.get(i).copied().ok_or_else(|| "delta 資料不完整".to_string());
    while i < delta.len() {
        let cmd = delta[i];
        i += 1;
        if cmd & 0x80 != 0 {
            let mut off = 0usize;
            let mut len = 0usize;
            for b in 0..4 {
                if cmd & (1 << b) != 0 {
                    off |= (byte(i)? as usize) << (8 * b);
                    i += 1;
                }
            }
            for b in 0..3 {
                if cmd & (0x10 << b) != 0 {
                    len |= (byte(i)? as usize) << (8 * b);
                    i += 1;
                }
            }
            if len == 0 {
                len = 0x10000;
            }
            out.extend_from_slice(base.get(off..off + len).ok_or("delta copy 越界")?);
        } else if cmd != 0 {
            let n = cmd as usize;
            out.extend_from_slice(delta.get(i..i + n).ok_or("delta insert 越界")?);
            i += n;
        } else {
            return Err("delta 指令 0 保留".into());
        }
    }
    if out.len() != dst {
        return Err("delta 結果大小不符".into());
    }
    Ok(out)
}
