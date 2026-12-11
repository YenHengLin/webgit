//! 三方合併(與 git merge-file 相同的規則):
//! 把「共同祖先 → 目前的」和「共同祖先 → 傳入的」兩組變更套在一起。
//! 兩邊改到同一處或相鄰的行時,輸出衝突標記(<<<<<<< ======= >>>>>>>)。

use similar::{capture_diff_slices, Algorithm, DiffOp};

pub struct Labels<'a> {
    pub ours: &'a str,
    pub theirs: &'a str,
    pub base: &'a str,
}

/// 以 '\n' 切行,每行保留自己的換行字元;最後一行可以沒有換行
fn split_lines(s: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, &b) in s.iter().enumerate() {
        if b == b'\n' {
            out.push(&s[start..=i]);
            start = i + 1;
        }
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// 一段變更:base[bs..be] 被換成 side[ss..se]
#[derive(Clone, Copy, Debug)]
struct Hunk {
    bs: usize,
    be: usize,
    ss: usize,
    se: usize,
    theirs: bool,
}

fn hunks(base: &[&[u8]], side: &[&[u8]], theirs: bool) -> Vec<Hunk> {
    let mut out: Vec<Hunk> = Vec::new();
    for op in capture_diff_slices(Algorithm::Myers, base, side) {
        if matches!(op, DiffOp::Equal { .. }) {
            continue;
        }
        let (o, n) = (op.old_range(), op.new_range());
        if let Some(last) = out.last_mut() {
            // 連續的刪除 + 新增合成一段
            if last.be == o.start && last.se == n.start {
                last.be = o.end;
                last.se = n.end;
                continue;
            }
        }
        out.push(Hunk { bs: o.start, be: o.end, ss: n.start, se: n.end, theirs });
    }
    out
}

/// 一邊在 base[gs..ge] 範圍對應到的內容(範圍外兩者相同,所以可以用位移換算)
fn region<'a>(base: &[&'a [u8]], side: &[&'a [u8]], hs: &[Hunk], gs: usize, ge: usize) -> Vec<&'a [u8]> {
    match (hs.first(), hs.last()) {
        (Some(f), Some(l)) => side[f.ss - (f.bs - gs)..l.se + (ge - l.be)].to_vec(),
        _ => base[gs..ge].to_vec(),
    }
}

fn push_lines(out: &mut Vec<u8>, lines: &[&[u8]], eol: &[u8]) {
    for l in lines {
        out.extend_from_slice(l);
    }
    // 衝突區塊裡的最後一行沒有換行時補上,否則標記會黏在同一行
    if let Some(last) = lines.last() {
        if !last.ends_with(b"\n") {
            out.extend_from_slice(eol);
        }
    }
}

/// 合併後的一段內容
enum Chunk<'a> {
    /// 兩邊都沒改(可以併進相鄰的衝突裡)
    Same(Vec<&'a [u8]>),
    /// 只有一邊改、或兩邊改得一樣:直接採用
    Taken(Vec<&'a [u8]>),
    Conflict { ours: Vec<&'a [u8]>, base: Vec<&'a [u8]>, theirs: Vec<&'a [u8]> },
}

/// 把一處衝突再細分:兩邊相同的行移出衝突(= git 的 zealous 合併)
fn refine<'a>(ours: Vec<&'a [u8]>, base: Vec<&'a [u8]>, theirs: Vec<&'a [u8]>, out: &mut Vec<Chunk<'a>>) {
    let ops = capture_diff_slices(Algorithm::Myers, &ours, &theirs);
    let mut first = true;
    for op in ops {
        let (o, t) = (op.old_range(), op.new_range());
        if matches!(op, DiffOp::Equal { .. }) {
            out.push(Chunk::Same(ours[o].to_vec()));
            continue;
        }
        // 細分後 base 無法對應到每一小段,整段 base 只掛在第一處(merge 樣式不會輸出 base)
        let b = if first { base.clone() } else { Vec::new() };
        first = false;
        match out.last_mut() {
            Some(Chunk::Conflict { ours: lo, theirs: lt, .. }) => {
                lo.extend_from_slice(&ours[o]);
                lt.extend_from_slice(&theirs[t]);
            }
            _ => out.push(Chunk::Conflict { ours: ours[o].to_vec(), base: b, theirs: theirs[t].to_vec() }),
        }
    }
}

fn has_alnum(lines: &[&[u8]]) -> bool {
    lines.iter().any(|l| l.iter().any(|c| c.is_ascii_alphanumeric()))
}

/// 回傳(合併結果, 衝突處數)。diff3 = true 時衝突區塊會多一段共同祖先的內容。
pub fn merge3(base: &[u8], ours: &[u8], theirs: &[u8], labels: &Labels, diff3: bool) -> (Vec<u8>, usize) {
    let b = split_lines(base);
    let o = split_lines(ours);
    let t = split_lines(theirs);
    let crlf = [&o, &t, &b].iter().any(|ls| ls.first().is_some_and(|l| l.ends_with(b"\r\n")));
    let eol: &[u8] = if crlf { b"\r\n" } else { b"\n" };

    let mut all = hunks(&b, &o, false);
    all.extend(hunks(&b, &t, true));
    all.sort_by_key(|h| (h.bs, h.theirs));

    let mut chunks: Vec<Chunk> = Vec::new();
    let mut pos = 0; // base 已處理到哪一行
    let mut i = 0;
    while i < all.len() {
        // 找出彼此重疊或相鄰的變更,當成同一組
        let gs = all[i].bs;
        let mut ge = all[i].be;
        let mut j = i + 1;
        while j < all.len() && all[j].bs <= ge {
            ge = ge.max(all[j].be);
            j += 1;
        }
        let group = &all[i..j];
        i = j;
        if pos < gs {
            chunks.push(Chunk::Same(b[pos..gs].to_vec()));
        }
        pos = ge;
        let oh: Vec<Hunk> = group.iter().filter(|h| !h.theirs).copied().collect();
        let th: Vec<Hunk> = group.iter().filter(|h| h.theirs).copied().collect();
        let or = region(&b, &o, &oh, gs, ge);
        let tr = region(&b, &t, &th, gs, ge);
        if th.is_empty() || or == tr {
            chunks.push(Chunk::Taken(or));
        } else if oh.is_empty() {
            chunks.push(Chunk::Taken(tr));
        } else if diff3 {
            chunks.push(Chunk::Conflict { ours: or, base: b[gs..ge].to_vec(), theirs: tr });
        } else {
            refine(or, b[gs..ge].to_vec(), tr, &mut chunks);
        }
    }
    if pos < b.len() {
        chunks.push(Chunk::Same(b[pos..].to_vec()));
    }

    // 兩處衝突之間只隔 3 行以內(或隔的都是沒有英數字的行,例如只有括號)時合成一處,
    // 比拆成很多小衝突好讀(= git 的 XDL_MERGE_ZEALOUS_ALNUM)
    if !diff3 {
        // 先把相連的「兩邊都沒改」合成一段,才能正確算出兩處衝突之間隔了幾行
        let mut joined: Vec<Chunk> = Vec::with_capacity(chunks.len());
        for c in chunks {
            match (joined.last_mut(), c) {
                (Some(Chunk::Same(prev)), Chunk::Same(ls)) => prev.extend(ls),
                (_, c) => joined.push(c),
            }
        }
        chunks = joined;
        let mut merged: Vec<Chunk> = Vec::with_capacity(chunks.len());
        let mut it = chunks.into_iter().peekable();
        while let Some(c) = it.next() {
            if let Chunk::Same(gap) = &c {
                let prev_conflict = matches!(merged.last(), Some(Chunk::Conflict { .. }));
                let next_conflict = matches!(it.peek(), Some(Chunk::Conflict { .. }));
                if prev_conflict && next_conflict && (gap.len() <= 3 || !has_alnum(gap)) {
                    if let (Some(Chunk::Conflict { ours: lo, theirs: lt, .. }), Some(Chunk::Conflict { ours: no, theirs: nt, .. })) =
                        (merged.last_mut(), it.next())
                    {
                        lo.extend_from_slice(gap);
                        lo.extend(no);
                        lt.extend_from_slice(gap);
                        lt.extend(nt);
                    }
                    continue;
                }
            }
            merged.push(c);
        }
        chunks = merged;
    }

    let mut out = Vec::with_capacity(ours.len().max(theirs.len()));
    let mut conflicts = 0;
    for c in &chunks {
        match c {
            Chunk::Same(ls) | Chunk::Taken(ls) => ls.iter().for_each(|l| out.extend_from_slice(l)),
            Chunk::Conflict { ours, base, theirs } => {
                conflicts += 1;
                out.extend_from_slice(b"<<<<<<< ");
                out.extend_from_slice(labels.ours.as_bytes());
                out.extend_from_slice(eol);
                push_lines(&mut out, ours, eol);
                if diff3 {
                    out.extend_from_slice(b"||||||| ");
                    out.extend_from_slice(labels.base.as_bytes());
                    out.extend_from_slice(eol);
                    push_lines(&mut out, base, eol);
                }
                out.extend_from_slice(b"=======");
                out.extend_from_slice(eol);
                push_lines(&mut out, theirs, eol);
                out.extend_from_slice(b">>>>>>> ");
                out.extend_from_slice(labels.theirs.as_bytes());
                out.extend_from_slice(eol);
            }
        }
    }
    (out, conflicts)
}

/// 輸入格式:flags(u32,bit0 = diff3) 之後是 6 段「u32 長度 + 內容」:
/// base、ours、theirs、ours 標籤、theirs 標籤、base 標籤。
/// 輸出:合併結果;回傳值 = 衝突處數
pub fn merge_packed(d: &[u8]) -> Result<(Vec<u8>, usize), String> {
    let rd = |p: usize| -> Result<usize, String> {
        d.get(p..p + 4).map(|x| u32::from_le_bytes([x[0], x[1], x[2], x[3]]) as usize).ok_or_else(|| "merge 輸入過短".to_string())
    };
    let flags = rd(0)?;
    let mut p = 4;
    let mut parts: Vec<&[u8]> = Vec::with_capacity(6);
    for _ in 0..6 {
        let n = rd(p)?;
        parts.push(d.get(p + 4..p + 4 + n).ok_or("merge 輸入長度錯誤")?);
        p += 4 + n;
    }
    let s = |x: &[u8]| String::from_utf8_lossy(x).into_owned();
    let (ol, tl, bl) = (s(parts[3]), s(parts[4]), s(parts[5]));
    let labels = Labels { ours: &ol, theirs: &tl, base: &bl };
    Ok(merge3(parts[0], parts[1], parts[2], &labels, flags & 1 == 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    const L: Labels = Labels { ours: "HEAD", theirs: "feat", base: "base" };
    fn m(b: &str, o: &str, t: &str) -> (String, usize) {
        let (out, n) = merge3(b.as_bytes(), o.as_bytes(), t.as_bytes(), &L, false);
        (String::from_utf8(out).unwrap(), n)
    }

    #[test]
    fn clean_both_sides() {
        assert_eq!(m("a\nb\nc\nd\ne\n", "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n"), ("A\nb\nc\nd\nE\n".into(), 0));
    }

    #[test]
    fn same_change_is_not_conflict() {
        assert_eq!(m("a\nb\n", "a\nX\n", "a\nX\n"), ("a\nX\n".into(), 0));
    }

    #[test]
    fn conflict_markers() {
        let (out, n) = m("a\nb\nc\n", "a\nO\nc\n", "a\nT\nc\n");
        assert_eq!(n, 1);
        assert_eq!(out, "a\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\nc\n");
    }

    #[test]
    fn adjacent_lines_conflict() {
        let (_, n) = m("a\nb\nc\n", "A\nb\nc\n", "a\nB\nc\n");
        assert_eq!(n, 1);
    }

    #[test]
    fn deletion_and_insert() {
        assert_eq!(m("a\nb\nc\nd\ne\n", "a\nc\nd\ne\n", "a\nb\nc\nd\ne\nf\n"), ("a\nc\nd\ne\nf\n".into(), 0));
    }

    #[test]
    fn zealous_trims_common_lines() {
        let (out, n) = m("x\n", "same\nO\n", "same\nT\n");
        assert_eq!(n, 1);
        assert_eq!(out, "same\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\n");
    }

    #[test]
    fn diff3_has_base_and_crlf() {
        let (out, _) = merge3(b"a\r\nb\r\n", b"a\r\nO\r\n", b"a\r\nT\r\n", &L, true);
        assert_eq!(String::from_utf8(out).unwrap(), "a\r\n<<<<<<< HEAD\r\nO\r\n||||||| base\r\nb\r\n=======\r\nT\r\n>>>>>>> feat\r\n");
    }

    #[test]
    fn missing_final_newline() {
        let (out, n) = m("a\nb", "a\nO", "a\nT");
        assert_eq!(n, 1);
        assert_eq!(out, "a\n<<<<<<< HEAD\nO\n=======\nT\n>>>>>>> feat\n");
    }
}
