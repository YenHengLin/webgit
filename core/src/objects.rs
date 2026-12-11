//! loose object、commit、tree 的編解碼。

use serde_json::{json, Value};

pub fn kind_name(k: u32) -> Result<&'static str, String> {
    match k {
        1 => Ok("commit"),
        2 => Ok("tree"),
        3 => Ok("blob"),
        4 => Ok("tag"),
        _ => Err(format!("未知物件類型碼 {k}")),
    }
}

pub fn kind_code(name: &str) -> Option<u8> {
    match name {
        "commit" => Some(1),
        "tree" => Some(2),
        "blob" => Some(3),
        "tag" => Some(4),
        _ => None,
    }
}

pub fn inflate(data: &[u8]) -> Result<Vec<u8>, String> {
    miniz_oxide::inflate::decompress_to_vec_zlib(data).map_err(|e| format!("zlib 解壓失敗: {e:?}"))
}

fn framed(kind: &str, data: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(data.len() + 32);
    v.extend_from_slice(kind.as_bytes());
    v.push(b' ');
    v.extend_from_slice(data.len().to_string().as_bytes());
    v.push(0);
    v.extend_from_slice(data);
    v
}

pub fn hash(kind: &str, data: &[u8]) -> String {
    sha1_smol::Sha1::from(framed(kind, data)).digest().to_string()
}

/// 40 hex + zlib(framed)
pub fn encode_loose(kind: &str, data: &[u8]) -> Vec<u8> {
    let f = framed(kind, data);
    let mut out = sha1_smol::Sha1::from(&f).digest().to_string().into_bytes();
    out.extend(miniz_oxide::deflate::compress_to_vec_zlib(&f, 1));
    out
}

/// 類型碼 + 內容
pub fn decode_loose(file: &[u8]) -> Result<Vec<u8>, String> {
    let raw = inflate(file)?;
    let nul = raw.iter().position(|&b| b == 0).ok_or("loose object 缺少標頭")?;
    let header = std::str::from_utf8(&raw[..nul]).map_err(|_| "標頭非 UTF-8")?;
    let (kind, size) = header.split_once(' ').ok_or("標頭格式錯誤")?;
    let size: usize = size.parse().map_err(|_| "標頭長度錯誤")?;
    let code = kind_code(kind).ok_or_else(|| format!("未知物件類型 {kind}"))?;
    let body = &raw[nul + 1..];
    if body.len() != size {
        return Err(format!("物件長度不符: 標頭 {size} 實際 {}", body.len()));
    }
    let mut out = Vec::with_capacity(body.len() + 1);
    out.push(code);
    out.extend_from_slice(body);
    Ok(out)
}

pub fn is_binary(data: &[u8]) -> bool {
    data.iter().take(8000).any(|&b| b == 0)
}

pub fn crlf_to_lf(data: &[u8]) -> Vec<u8> {
    if is_binary(data) {
        return data.to_vec();
    }
    let mut out = Vec::with_capacity(data.len());
    let mut i = 0;
    while i < data.len() {
        if data[i] == b'\r' && i + 1 < data.len() && data[i + 1] == b'\n' {
            i += 1;
            continue;
        }
        out.push(data[i]);
        i += 1;
    }
    out
}

pub fn lf_to_crlf(data: &[u8]) -> Vec<u8> {
    if is_binary(data) {
        return data.to_vec();
    }
    let mut out = Vec::with_capacity(data.len() + data.len() / 16);
    for (i, &b) in data.iter().enumerate() {
        if b == b'\n' && (i == 0 || data[i - 1] != b'\r') {
            out.push(b'\r');
        }
        out.push(b);
    }
    out
}

fn parse_person(s: &str) -> Value {
    // "Name <email> 1700000000 +0800"
    let lt = s.find('<');
    let gt = s.rfind('>');
    match (lt, gt) {
        (Some(lt), Some(gt)) if gt > lt => {
            let name = s[..lt].trim();
            let email = &s[lt + 1..gt];
            let mut rest = s[gt + 1..].split_whitespace();
            let ts: i64 = rest.next().and_then(|t| t.parse().ok()).unwrap_or(0);
            let tz = rest.next().unwrap_or("+0000");
            json!({"name": name, "email": email, "time": ts, "tz": tz})
        }
        _ => json!({"name": s, "email": "", "time": 0, "tz": "+0000"}),
    }
}

pub fn parse_commit(data: &[u8]) -> Result<Value, String> {
    let text = String::from_utf8_lossy(data);
    let (head, message) = match text.find("\n\n") {
        Some(i) => (&text[..i], &text[i + 2..]),
        None => (&text[..], ""),
    };
    let mut tree = String::new();
    let mut parents = Vec::new();
    let mut author = Value::Null;
    let mut committer = Value::Null;
    for line in head.lines() {
        if line.starts_with(' ') {
            continue; // 多行標頭(gpgsig)的續行
        }
        if let Some(v) = line.strip_prefix("tree ") {
            tree = v.to_string();
        } else if let Some(v) = line.strip_prefix("parent ") {
            parents.push(v.to_string());
        } else if let Some(v) = line.strip_prefix("author ") {
            author = parse_person(v);
        } else if let Some(v) = line.strip_prefix("committer ") {
            committer = parse_person(v);
        }
    }
    if tree.is_empty() {
        return Err("commit 缺少 tree".into());
    }
    Ok(json!({"tree": tree, "parents": parents, "author": author, "committer": committer, "message": message}))
}

fn hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for &x in b {
        s.push(H[(x >> 4) as usize] as char);
        s.push(H[(x & 15) as usize] as char);
    }
    s
}

pub fn unhex(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err(format!("hex 長度錯誤: {s}"));
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| format!("hex 錯誤: {s}")))
        .collect()
}

pub fn parse_tree(data: &[u8]) -> Result<Value, String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < data.len() {
        let sp = data[i..].iter().position(|&b| b == b' ').ok_or("tree 格式錯誤(mode)")? + i;
        let nul = data[sp..].iter().position(|&b| b == 0).ok_or("tree 格式錯誤(name)")? + sp;
        if nul + 21 > data.len() {
            return Err("tree 格式錯誤(oid)".into());
        }
        let mode = std::str::from_utf8(&data[i..sp]).map_err(|_| "mode 非 UTF-8")?;
        let name = String::from_utf8_lossy(&data[sp + 1..nul]);
        let oid = hex(&data[nul + 1..nul + 21]);
        // 正規化 mode 為 6 位數(git 對目錄寫 "40000")
        let mode = format!("{:0>6}", mode);
        out.push(json!({"mode": mode, "name": name, "oid": oid}));
        i = nul + 21;
    }
    Ok(Value::Array(out))
}

pub fn build_tree(json_in: &[u8]) -> Result<Vec<u8>, String> {
    let v: Value = serde_json::from_slice(json_in).map_err(|e| format!("JSON 錯誤: {e}"))?;
    let arr = v.as_array().ok_or("需要陣列")?;
    let mut entries: Vec<(String, String, String)> = arr
        .iter()
        .map(|e| {
            let mode = e["mode"].as_str().ok_or("缺 mode")?.trim_start_matches('0').to_string();
            let name = e["name"].as_str().ok_or("缺 name")?.to_string();
            let oid = e["oid"].as_str().ok_or("缺 oid")?.to_string();
            Ok((mode, name, oid))
        })
        .collect::<Result<_, String>>()?;
    // git 排序規則:目錄名視為後面接 '/'
    entries.sort_by(|a, b| {
        let ka = if a.0 == "40000" { format!("{}/", a.1) } else { a.1.clone() };
        let kb = if b.0 == "40000" { format!("{}/", b.1) } else { b.1.clone() };
        ka.as_bytes().cmp(kb.as_bytes())
    });
    let mut out = Vec::new();
    for (mode, name, oid) in entries {
        out.extend_from_slice(mode.as_bytes());
        out.push(b' ');
        out.extend_from_slice(name.as_bytes());
        out.push(0);
        out.extend(unhex(&oid)?);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_matches_git() {
        // `printf 'hello\n' | git hash-object --stdin`
        assert_eq!(hash("blob", b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
        assert_eq!(hash("blob", b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    }

    #[test]
    fn loose_roundtrip() {
        let enc = encode_loose("blob", b"abc");
        let oid = std::str::from_utf8(&enc[..40]).unwrap();
        assert_eq!(oid, hash("blob", b"abc"));
        let dec = decode_loose(&enc[40..]).unwrap();
        assert_eq!(dec[0], 3);
        assert_eq!(&dec[1..], b"abc");
    }

    #[test]
    fn tree_roundtrip_sorted() {
        let j = br#"[{"mode":"100644","name":"b","oid":"ce013625030ba8dba906f756967f9e9ca394464a"},
                     {"mode":"040000","name":"a","oid":"ce013625030ba8dba906f756967f9e9ca394464a"},
                     {"mode":"100644","name":"a.txt","oid":"ce013625030ba8dba906f756967f9e9ca394464a"}]"#;
        let t = build_tree(j).unwrap();
        let p = parse_tree(&t).unwrap();
        let names: Vec<_> = p.as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
        // "a.txt" < "a/" 因為 '.'(0x2e) < '/'(0x2f)
        assert_eq!(names, vec!["a.txt", "a", "b"]);
        assert_eq!(p[1]["mode"], "040000");
    }

    #[test]
    fn crlf() {
        assert_eq!(crlf_to_lf(b"a\r\nb\r\n"), b"a\nb\n");
        assert_eq!(lf_to_crlf(b"a\nb\r\n"), b"a\r\nb\r\n");
        assert_eq!(crlf_to_lf(b"\0\r\n"), b"\0\r\n");
    }
}
