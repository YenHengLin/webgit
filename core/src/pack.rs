//! packfile(.pack + .idx v2)讀取與 delta 還原。

use crate::objects::unhex;
use std::collections::HashMap;

pub struct Pack {
    pack: Vec<u8>,
    idx: Vec<u8>,
    count: usize,
    cache: HashMap<usize, (u8, Vec<u8>)>,
    cache_bytes: usize,
}

const CACHE_LIMIT: usize = 32 * 1024 * 1024;

fn be32(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

impl Pack {
    pub fn new(pack: Vec<u8>, idx: Vec<u8>) -> Result<Self, String> {
        if pack.len() < 12 || &pack[..4] != b"PACK" {
            return Err("不是 packfile".into());
        }
        if idx.len() < 8 + 256 * 4 || idx[..4] != [0xff, 0x74, 0x4f, 0x63] || be32(&idx, 4) != 2 {
            return Err("只支援 pack idx v2".into());
        }
        let count = be32(&idx, 8 + 255 * 4) as usize;
        Ok(Pack { pack, idx, count, cache: HashMap::new(), cache_bytes: 0 })
    }

    fn oid_at(&self, i: usize) -> &[u8] {
        let base = 8 + 256 * 4 + i * 20;
        &self.idx[base..base + 20]
    }

    fn offset_at(&self, i: usize) -> usize {
        let off_tab = 8 + 256 * 4 + self.count * 24;
        let v = be32(&self.idx, off_tab + i * 4);
        if v & 0x8000_0000 == 0 {
            v as usize
        } else {
            let large = off_tab + self.count * 4 + ((v & 0x7fff_ffff) as usize) * 8;
            let hi = be32(&self.idx, large) as u64;
            let lo = be32(&self.idx, large + 4) as u64;
            ((hi << 32) | lo) as usize
        }
    }

    fn find(&self, oid: &[u8]) -> Option<usize> {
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

    pub fn list_hex(&self) -> Vec<String> {
        (0..self.count)
            .map(|i| self.oid_at(i).iter().map(|b| format!("{b:02x}")).collect())
            .collect()
    }

    pub fn get_hex(&mut self, oid: &str) -> Result<Option<(u8, Vec<u8>)>, String> {
        let raw = unhex(oid)?;
        if raw.len() != 20 {
            return Err("oid 必須 40 hex".into());
        }
        match self.find(&raw) {
            Some(off) => self.read_at(off, 0).map(Some),
            None => Ok(None),
        }
    }

    fn read_at(&mut self, off: usize, depth: usize) -> Result<(u8, Vec<u8>), String> {
        if depth > 64 {
            return Err("delta 鏈過深".into());
        }
        if let Some(v) = self.cache.get(&off) {
            return Ok(v.clone());
        }
        let p = &self.pack;
        let mut i = off;
        let mut c = *p.get(i).ok_or("pack offset 越界")?;
        i += 1;
        let kind = (c >> 4) & 7;
        let mut size = (c & 15) as usize;
        let mut shift = 4;
        while c & 0x80 != 0 {
            c = p[i];
            i += 1;
            size |= ((c & 0x7f) as usize) << shift;
            shift += 7;
        }
        let result = match kind {
            1..=4 => {
                let data = inflate_sized(&p[i..], size)?;
                (kind, data)
            }
            6 => {
                // OFS_DELTA
                let mut c = p[i];
                i += 1;
                let mut rel = (c & 0x7f) as usize;
                while c & 0x80 != 0 {
                    c = p[i];
                    i += 1;
                    rel = ((rel + 1) << 7) | (c & 0x7f) as usize;
                }
                let delta = inflate_sized(&p[i..], size)?;
                let base_off = off.checked_sub(rel).ok_or("ofs_delta 基底越界")?;
                let (bk, base) = self.read_at(base_off, depth + 1)?;
                (bk, apply_delta(&base, &delta)?)
            }
            7 => {
                // REF_DELTA
                let base_oid = p[i..i + 20].to_vec();
                i += 20;
                let delta = inflate_sized(&self.pack[i..], size)?;
                let base_off = self.find(&base_oid).ok_or("ref_delta 的基底不在此 pack(thin pack 不支援)")?;
                let (bk, base) = self.read_at(base_off, depth + 1)?;
                (bk, apply_delta(&base, &delta)?)
            }
            k => return Err(format!("未知 pack 物件類型 {k}")),
        };
        if result.1.len() < 4 * 1024 * 1024 {
            if self.cache_bytes > CACHE_LIMIT {
                self.cache.clear();
                self.cache_bytes = 0;
            }
            self.cache_bytes += result.1.len();
            self.cache.insert(off, result.clone());
        }
        Ok(result)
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

fn varint(d: &[u8], i: &mut usize) -> usize {
    let mut v = 0usize;
    let mut shift = 0;
    loop {
        let c = d[*i];
        *i += 1;
        v |= ((c & 0x7f) as usize) << shift;
        shift += 7;
        if c & 0x80 == 0 {
            return v;
        }
    }
}

pub fn apply_delta(base: &[u8], delta: &[u8]) -> Result<Vec<u8>, String> {
    let mut i = 0;
    let src = varint(delta, &mut i);
    if src != base.len() {
        return Err("delta 基底大小不符".into());
    }
    let dst = varint(delta, &mut i);
    let mut out = Vec::with_capacity(dst);
    while i < delta.len() {
        let cmd = delta[i];
        i += 1;
        if cmd & 0x80 != 0 {
            let mut off = 0usize;
            let mut len = 0usize;
            for b in 0..4 {
                if cmd & (1 << b) != 0 {
                    off |= (delta[i] as usize) << (8 * b);
                    i += 1;
                }
            }
            for b in 0..3 {
                if cmd & (0x10 << b) != 0 {
                    len |= (delta[i] as usize) << (8 * b);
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
