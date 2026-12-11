// 解析與套用 git 衝突標記(<<<<<<< / ||||||| / ======= / >>>>>>>)。
// 純函式,瀏覽器與 Node 測試共用。逐行處理並保留每一行原本的換行字元(LF 或 CRLF)。

/** 切成行,每行保留自己的換行字元 */
export function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

const isMarker = (line, ch) => line.startsWith(ch.repeat(7)) && (line.length === 7 || /\s/.test(line[7]));
const labelOf = (line) => line.slice(7).trim();

/**
 * 回傳區段陣列:
 *   { type: 'text', lines }
 *   { type: 'conflict', ours, theirs, base|null, oursLabel, theirsLabel, baseLabel, raw, eol }
 * 不完整或巢狀的標記會被當成一般文字,不會誤刪內容。
 */
export function parseConflicts(text) {
  const lines = splitLines(text);
  const segs = [];
  let plain = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isMarker(line, '<')) {
      const block = {
        type: 'conflict', ours: [], theirs: [], base: null,
        oursLabel: labelOf(line), theirsLabel: '', baseLabel: '',
        eol: line.endsWith('\r\n') ? '\r\n' : '\n',
      };
      let part = 'ours';
      let j = i + 1;
      let closed = false;
      for (; j < lines.length; j++) {
        const m = lines[j];
        if (isMarker(m, '<')) break; // 巢狀:放棄,當一般文字
        if (part === 'ours' && isMarker(m, '|')) { part = 'base'; block.base = []; block.baseLabel = labelOf(m); continue; }
        if ((part === 'ours' || part === 'base') && isMarker(m, '=')) { part = 'theirs'; continue; }
        if (part === 'theirs' && isMarker(m, '>')) { block.theirsLabel = labelOf(m); closed = true; break; }
        block[part].push(m);
      }
      if (closed) {
        if (plain.length) segs.push({ type: 'text', lines: plain });
        plain = [];
        block.raw = lines.slice(i, j + 1);
        segs.push(block);
        i = j + 1;
        continue;
      }
    }
    plain.push(line);
    i++;
  }
  if (plain.length) segs.push({ type: 'text', lines: plain });
  return segs;
}

export const conflictCount = (segs) => segs.filter((s) => s.type === 'conflict').length;

/**
 * 某一處衝突選完後的內容(行陣列)。choice:
 *   'ours' | 'theirs' | 'both'(目前在前) | 'both-theirs-first' | { custom: '自己寫的內容' }
 */
export function resolveBlock(block, choice) {
  if (choice === 'ours') return block.ours;
  if (choice === 'theirs') return block.theirs;
  if (choice === 'both') return [...block.ours, ...block.theirs];
  if (choice === 'both-theirs-first') return [...block.theirs, ...block.ours];
  if (choice && typeof choice.custom === 'string') {
    if (choice.custom === '') return [];
    // 手動輸入的換行統一成檔案原本的換行;最後一行補上換行,避免和下一行黏在一起
    const t = choice.custom.replace(/\r\n/g, '\n').replace(/\n?$/, '\n').replace(/\n/g, block.eol);
    return splitLines(t);
  }
  return block.raw; // 還沒選:保留原本的衝突標記
}

/** 依每一處的選擇(choices[k] 對應第 k 個衝突)組回整個檔案 */
export function applyChoices(segs, choices) {
  let k = 0;
  let out = '';
  for (const s of segs) {
    if (s.type === 'text') out += s.lines.join('');
    else out += resolveBlock(s, choices[k++]).join('');
  }
  return out;
}

/** 內容裡是否還有衝突標記 */
export const hasMarkers = (text) => conflictCount(parseConflicts(text)) > 0;
