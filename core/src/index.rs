//! .git/index(dircache)讀寫,支援 v2/v3/v4 讀,v2/v3 寫。
//!
//! 寫回時會捨棄所有擴充(TREE/UNTR/FSMN/REUC...),這些都是快取,git 會自動重建。
//! 若遇到 split index(link)或 sparse index(sdir),回報 unsupported,JS 端拒絕寫入。

use crate::objects::unhex;
use serde_json::{json, Value};

fn be32(b: &[u8], at: usize) -> Result<u32, String> {
    b.get(at..at + 4)
        .map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
        .ok_or_else(|| "index 截斷".to_string())
}

fn be16(b: &[u8], at: usize) -> Result<u16, String> {
    b.get(at..at + 2).map(|s| u16::from_be_bytes([s[0], s[1]])).ok_or_else(|| "index 截斷".to_string())
}

pub fn parse(d: &[u8]) -> Result<Value, String> {
    if d.len() < 32 || &d[..4] != b"DIRC" {
        return Err("不是 git index".into());
    }
    let body_end = d.len() - 20;
    if sha1_smol::Sha1::from(&d[..body_end]).digest().bytes() != d[body_end..] {
        return Err("index 檢查碼錯誤".into());
    }
    let version = be32(d, 4)?;
    if !(2..=4).contains(&version) {
        return Err(format!("不支援的 index 版本 {version}"));
    }
    let count = be32(d, 8)? as usize;
    let mut i = 12;
    let mut entries = Vec::with_capacity(count);
    let mut prev_path: Vec<u8> = Vec::new();
    for _ in 0..count {
        let start = i;
        let f = |k: usize| be32(d, start + k * 4);
        let (ctime_s, ctime_ns, mtime_s, mtime_ns) = (f(0)?, f(1)?, f(2)?, f(3)?);
        let (dev, ino, mode, uid, gid, size) = (f(4)?, f(5)?, f(6)?, f(7)?, f(8)?, f(9)?);
        let oid: String = d.get(start + 40..start + 60).ok_or("index 截斷")?.iter().map(|b| format!("{b:02x}")).collect();
        let flags = be16(d, start + 60)?;
        i = start + 62;
        let mut ext_flags = 0u16;
        if flags & 0x4000 != 0 {
            if version < 3 {
                return Err("v2 index 出現 extended flag".into());
            }
            ext_flags = be16(d, i)?;
            i += 2;
        }
        let path: Vec<u8> = if version == 4 {
            // 前綴壓縮:varint(去掉前一路徑尾端幾個 byte) + NUL 結尾字串
            let mut c = d[i];
            i += 1;
            let mut strip = (c & 0x7f) as usize;
            while c & 0x80 != 0 {
                c = d[i];
                i += 1;
                strip = ((strip + 1) << 7) | (c & 0x7f) as usize;
            }
            let nul = d[i..].iter().position(|&b| b == 0).ok_or("index 路徑未結尾")? + i;
            let keep = prev_path.len().checked_sub(strip).ok_or("index v4 前綴錯誤")?;
            let mut p = prev_path[..keep].to_vec();
            p.extend_from_slice(&d[i..nul]);
            i = nul + 1;
            p
        } else {
            let nul = d[i..].iter().position(|&b| b == 0).ok_or("index 路徑未結尾")? + i;
            let p = d[i..nul].to_vec();
            // entry 長度補齊到 8 的倍數(至少 1 個 NUL)
            let len = nul - start;
            i = start + ((len + 8) & !7);
            p
        };
        prev_path = path.clone();
        entries.push(json!({
            "path": String::from_utf8_lossy(&path),
            "oid": oid,
            "mode": mode,
            "ctimeS": ctime_s, "ctimeNs": ctime_ns,
            "mtimeS": mtime_s, "mtimeNs": mtime_ns,
            "dev": dev, "ino": ino, "uid": uid, "gid": gid,
            "size": size,
            "stage": (flags >> 12) & 3,
            "assumeValid": flags & 0x8000 != 0,
            "extFlags": ext_flags,
        }));
    }
    let mut unsupported = Vec::new();
    let mut exts = Vec::new();
    while i + 8 <= body_end {
        let sig = String::from_utf8_lossy(&d[i..i + 4]).to_string();
        let len = be32(d, i + 4)? as usize;
        if sig == "link" || sig == "sdir" {
            unsupported.push(sig.clone());
        }
        exts.push(sig);
        i += 8 + len;
    }
    Ok(json!({"version": version, "entries": entries, "extensions": exts, "unsupported": unsupported}))
}

pub fn build(json_in: &[u8]) -> Result<Vec<u8>, String> {
    let v: Value = serde_json::from_slice(json_in).map_err(|e| format!("JSON 錯誤: {e}"))?;
    let arr = v["entries"].as_array().ok_or("缺 entries")?;
    let mut entries: Vec<&Value> = arr.iter().collect();
    entries.sort_by(|a, b| {
        let pa = a["path"].as_str().unwrap_or("").as_bytes();
        let pb = b["path"].as_str().unwrap_or("").as_bytes();
        pa.cmp(pb).then(a["stage"].as_u64().unwrap_or(0).cmp(&b["stage"].as_u64().unwrap_or(0)))
    });
    let need_v3 = entries.iter().any(|e| e["extFlags"].as_u64().unwrap_or(0) != 0);
    let version: u32 = if need_v3 { 3 } else { 2 };
    let mut out = Vec::new();
    out.extend_from_slice(b"DIRC");
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&(entries.len() as u32).to_be_bytes());
    for e in entries {
        let start = out.len();
        let g = |k: &str| e[k].as_u64().unwrap_or(0) as u32;
        for k in ["ctimeS", "ctimeNs", "mtimeS", "mtimeNs", "dev", "ino", "mode", "uid", "gid", "size"] {
            out.extend_from_slice(&g(k).to_be_bytes());
        }
        let oid = unhex(e["oid"].as_str().ok_or("缺 oid")?)?;
        if oid.len() != 20 {
            return Err("oid 長度錯誤".into());
        }
        out.extend(oid);
        let path = e["path"].as_str().ok_or("缺 path")?.as_bytes();
        let ext = g("extFlags") as u16;
        let mut flags: u16 = (path.len().min(0xfff) as u16) | (((g("stage") & 3) as u16) << 12);
        if e["assumeValid"].as_bool().unwrap_or(false) {
            flags |= 0x8000;
        }
        if ext != 0 {
            flags |= 0x4000;
        }
        out.extend_from_slice(&flags.to_be_bytes());
        if ext != 0 {
            out.extend_from_slice(&ext.to_be_bytes());
        }
        out.extend_from_slice(path);
        let len = out.len() - start;
        let padded = (len + 8) & !7;
        out.resize(start + padded, 0);
    }
    let sum = sha1_smol::Sha1::from(&out).digest().bytes();
    out.extend_from_slice(&sum);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let j = br#"{"entries":[
          {"path":"b.txt","oid":"ce013625030ba8dba906f756967f9e9ca394464a","mode":33188,"size":6,"stage":0,"extFlags":0},
          {"path":"a/very/long/path/name.txt","oid":"e69de29bb2d1d6434b8b29ae775ad8c2e48c5391","mode":33188,"size":0,"stage":0,"extFlags":0}
        ]}"#;
        let bytes = build(j).unwrap();
        let v = parse(&bytes).unwrap();
        assert_eq!(v["version"], 2);
        assert_eq!(v["entries"][0]["path"], "a/very/long/path/name.txt");
        assert_eq!(v["entries"][1]["oid"], "ce013625030ba8dba906f756967f9e9ca394464a");
        assert_eq!(bytes, build(serde_json::to_vec(&v).unwrap().as_slice()).unwrap());
    }
}
