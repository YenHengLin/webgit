//! 逐行文字 diff(使用 similar 的 Myers 演算法),輸出成 hunk JSON 給前端渲染。

use crate::objects::is_binary;
use serde_json::{json, Value};
use similar::{ChangeTag, TextDiff};

/// 輸入格式:a_len(u32 LE) + a + b
pub fn diff_packed(d: &[u8], context: usize) -> Result<Value, String> {
    if d.len() < 4 {
        return Err("diff 輸入過短".into());
    }
    let alen = u32::from_le_bytes([d[0], d[1], d[2], d[3]]) as usize;
    let a = d.get(4..4 + alen).ok_or("diff 輸入長度錯誤")?;
    let b = &d[4 + alen..];
    Ok(diff(a, b, context))
}

pub fn diff(a: &[u8], b: &[u8], context: usize) -> Value {
    if is_binary(a) || is_binary(b) {
        return json!({"binary": true, "hunks": [], "added": 0, "removed": 0});
    }
    let a = String::from_utf8_lossy(a);
    let b = String::from_utf8_lossy(b);
    let td = TextDiff::from_lines(a.as_ref(), b.as_ref());
    let mut added = 0;
    let mut removed = 0;
    let mut hunks = Vec::new();
    for group in td.grouped_ops(context) {
        let (first, last) = (&group[0], &group[group.len() - 1]);
        let old_start = first.old_range().start;
        let new_start = first.new_range().start;
        let old_len = last.old_range().end - old_start;
        let new_len = last.new_range().end - new_start;
        let mut lines = Vec::new();
        for op in &group {
            for ch in td.iter_changes(op) {
                let tag = match ch.tag() {
                    ChangeTag::Equal => " ",
                    ChangeTag::Delete => {
                        removed += 1;
                        "-"
                    }
                    ChangeTag::Insert => {
                        added += 1;
                        "+"
                    }
                };
                let text = ch.value().trim_end_matches(['\n', '\r']);
                lines.push(json!([tag, text, ch.old_index().map(|i| i + 1), ch.new_index().map(|i| i + 1)]));
            }
        }
        hunks.push(json!({
            "header": format!("@@ -{},{} +{},{} @@", old_start + 1, old_len, new_start + 1, new_len),
            "lines": lines,
        }));
    }
    json!({"binary": false, "hunks": hunks, "added": added, "removed": removed})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simple() {
        let v = diff(b"a\nb\nc\n", b"a\nB\nc\nd\n", 3);
        assert_eq!(v["added"], 2);
        assert_eq!(v["removed"], 1);
        assert_eq!(v["hunks"][0]["header"], "@@ -1,3 +1,4 @@");
    }
}
