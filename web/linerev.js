// 逐行還原:diff 裡挑幾行改回舊的(或再改回新的),算出檔案新的內容。
// 行的代號:刪除的行 = 'o' + 舊檔行號,新增的行 = 'n' + 新檔行號(和 core.diff 的行號一樣,從 1 起算)。
// 還原「刪除的行」= 把它放回來;還原「新增的行」= 把它拿掉。沒被選的行維持新版。

/** 切成一行一行(保留行尾);和 core.diff(similar 的 from_lines)一樣認 \n、\r\n、單獨的 \r */
export function splitLines(u8) {
  const out = [];
  let s = 0;
  for (let i = 0; i < u8.length; i++) {
    if (u8[i] === 10) { out.push(u8.subarray(s, i + 1)); s = i + 1; }
    else if (u8[i] === 13 && u8[i + 1] !== 10) { out.push(u8.subarray(s, i + 1)); s = i + 1; }
  }
  if (s < u8.length) out.push(u8.subarray(s));
  return out;
}

const ends = (l) => l.length && (l[l.length - 1] === 10 || l[l.length - 1] === 13);

/**
 * 依 hunks(core.diff(oldBytes, newBytes) 的結果)重建內容。
 * newRaw:新版的原始位元組(行數必須和比對用的新版一樣;工作檔有 CRLF 時傳原始檔,保留每一行原本的行尾)
 * crlf:放回來的舊行要不要改成 \r\n 結尾(工作檔是 CRLF、暫存區是 LF 的時候)
 */
export function rebuild(oldBytes, newRaw, hunks, reverted, { crlf = false } = {}) {
  const O = splitLines(oldBytes), N = splitLines(newRaw);
  const out = [];
  let oi = 1, ni = 1;
  const same = (k) => { for (let i = 0; i < k; i++) out.push(N[ni - 1 + i]); ni += k; oi += k; };
  const fixOld = (l) => (crlf && l[l.length - 1] === 10 && l[l.length - 2] !== 13 ? Uint8Array.from([...l.subarray(0, -1), 13, 10]) : l);
  for (const hk of hunks) {
    for (const [t, , o, n] of hk.lines) {
      if (t === ' ') { same(n - ni); out.push(N[n - 1]); ni = n + 1; oi = o + 1; }
      else if (t === '-') { same(o - oi); if (reverted.has('o' + o)) out.push(fixOld(O[o - 1])); oi = o + 1; }
      else { same(n - ni); if (!reverted.has('n' + n)) out.push(N[n - 1]); ni = n + 1; }
    }
  }
  same(N.length - ni + 1);
  // 原本在檔尾、沒有換行的行被放到中間:補上換行,免得和下一行黏在一起
  const nl = crlf ? [13, 10] : [10];
  const parts = out.map((l, i) => (i < out.length - 1 && !ends(l) ? Uint8Array.from([...l, ...nl]) : l));
  const buf = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const x of parts) { buf.set(x, p); p += x.length; }
  return buf;
}

/** diff 裡所有可以還原的行代號 */
export function allLineIds(hunks) {
  const ids = [];
  for (const hk of hunks) for (const [t, , o, n] of hk.lines) if (t === '-') ids.push('o' + o); else if (t === '+') ids.push('n' + n);
  return ids;
}
