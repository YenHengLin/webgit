// .gitattributes 裡和換行有關的屬性:text / -text / text=auto / eol=lf|crlf / binary(以及舊的 crlf 寫法)
import { globToRegex } from './ignore.js';

/** 解析一個 .gitattributes;base 為其所在目錄(''=根目錄)。只保留換行相關的屬性 */
export function parseAttributes(text, base = '') {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('[attr]')) continue;
    const [pattern, ...items] = line.split(/\s+/);
    if (pattern.startsWith('!') || pattern.endsWith('/')) continue; // git 不接受反向規則;目錄規則不套用到檔案
    const attrs = {};
    for (const it of items) {
      if (it === 'binary') attrs.text = false;
      else if (it === 'text' || it === 'crlf') attrs.text = true;
      else if (it === '-text' || it === '-crlf') attrs.text = false;
      else if (it === '!text' || it === '!crlf') attrs.text = undefined; // 回到未指定
      else if (it === 'text=auto') attrs.text = 'auto';
      else if (it === 'crlf=input') attrs.eol = 'lf';
      else if (it === 'eol=lf' || it === 'eol=crlf') attrs.eol = it.slice(4);
      else if (it === '!eol') attrs.eol = undefined;
    }
    if (!Object.keys(attrs).length) continue;
    const anchored = pattern.includes('/');
    const body = globToRegex(pattern.replace(/^\//, ''));
    const prefix = base ? base.replace(/[.+^${}()|[\]\\*?]/g, '\\$&') + '/' : '';
    const re = new RegExp('^' + prefix + (anchored ? '' : '(?:.*/)?') + body + '$');
    rules.push({ re, attrs });
  }
  return rules;
}

/** 依序套用,後面的規則覆蓋前面的(呼叫端要把較深的目錄、.git/info/attributes 排在後面) */
export function attrsFor(rules, path) {
  const out = {};
  for (const r of rules) if (r.re.test(path)) Object.assign(out, r.attrs);
  return out;
}

/**
 * 決定一個檔案的換行轉換,和 git 的 convert.c 相同的優先順序:
 *   -text → 不轉;text / eol → 一定轉('text');text=auto → 看內容('auto');
 *   沒有屬性 → 依 core.autocrlf(看內容)。取出時用哪種換行:eol → core.autocrlf → core.eol。
 * 回傳 { in, out },值為 false | 'auto' | 'text'(in:存入時 CRLF→LF;out:取出時 LF→CRLF)
 */
export function eolPolicy(attrs, { autocrlf = 'false', eol = 'native', nativeCrlf = false } = {}) {
  let text = attrs.text;
  if (text === undefined && attrs.eol) text = true;
  if (text === false) return { in: false, out: false };
  if (text === undefined) {
    return { in: autocrlf === 'true' || autocrlf === 'input' ? 'auto' : false, out: autocrlf === 'true' ? 'auto' : false };
  }
  const kind = text === 'auto' ? 'auto' : 'text';
  let crlf;
  if (attrs.eol) crlf = attrs.eol === 'crlf';
  else if (autocrlf === 'true') crlf = true;
  else if (autocrlf === 'input') crlf = false;
  else crlf = eol === 'crlf' || (eol === 'native' && nativeCrlf);
  return { in: kind, out: crlf ? kind : false };
}

/** 和 git 的 gather_stats 相同的統計 */
export function textStats(u8) {
  const s = { nul: 0, lonecr: 0, lonelf: 0, crlf: 0, printable: 0, nonprintable: 0 };
  for (let i = 0; i < u8.length; i++) {
    const c = u8[i];
    if (c === 13) { if (u8[i + 1] === 10) { s.crlf++; i++; } else s.lonecr++; continue; }
    if (c === 10) { s.lonelf++; continue; }
    if (c === 127) s.nonprintable++;
    else if (c < 32) {
      if (c === 8 || c === 9 || c === 27 || c === 12) s.printable++;
      else { if (c === 0) s.nul++; if (!(c === 26 && i === u8.length - 1)) s.nonprintable++; } // 結尾的 ^Z 不算
    } else s.printable++;
  }
  return s;
}

/** git 的 convert_is_binary:有單獨的 CR、NUL,或控制字元太多 */
export const statsBinary = (s) => s.lonecr > 0 || s.nul > 0 || (s.printable >> 7) < s.nonprintable;
