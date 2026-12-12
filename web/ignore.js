// .gitignore 比對(涵蓋常見語法:*, **, ?, [..], 開頭 /, 結尾 /, ! 反向)

export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const prevSlash = i === 0 || glob[i - 1] === '/';
        const nextSlash = glob[i + 2] === '/';
        if (prevSlash && nextSlash) { re += '(?:.*/)?'; i += 2; continue; }
        if (prevSlash && i + 2 === glob.length) { re += '.*'; i += 1; continue; }
        re += '[^/]*'; i += 1; continue;
      }
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end < 0) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (cls[0] === '!') cls = '^' + cls.slice(1);
      re += '[' + cls + ']';
      i = end;
    } else if (c === '\\' && i + 1 < glob.length) { re += '\\' + glob[++i]; }
    else re += c.replace(/[.+^${}()|]/g, '\\$&');
  }
  return re;
}

/** 解析一個 .gitignore 檔;base 為其所在目錄(''=根目錄,否則 'a/b') */
export function parseIgnore(text, base = '') {
  const rules = [];
  for (let line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line) continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    const body = globToRegex(line);
    const prefix = base ? base.replace(/[.+^${}()|[\]\\*?]/g, '\\$&') + '/' : '';
    const re = anchored
      ? new RegExp('^' + prefix + body + '$')
      : new RegExp('^' + prefix + '(?:.*/)?' + body + '$');
    rules.push({ re, negate, dirOnly });
  }
  return rules;
}

/** 依序套用規則,最後符合者為準。回傳 true=忽略 */
export function isIgnored(rules, path, isDir) {
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(path)) ignored = !r.negate;
  }
  return ignored;
}
