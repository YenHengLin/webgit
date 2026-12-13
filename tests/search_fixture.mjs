// 「搜尋整個歷史」測試共用:用 git fast-import 快速建立大量 commit,並用真正的 git 算出預期結果。
// run.mjs(WASM 引擎)、remote_git.mjs(SSH 遠端)、bench_search.mjs(計時)都用這份。

const AUTHORS = [
  ['Alice Chen', 'alice@example.com'],
  ['Bob Lee', 'BOB@Example.org'],
  ['陳小明', 'ming@example.tw'],
  ['Dana', 'dana@corp.io'],
];
const VERBS = ['Fix', 'fix', 'Add', 'Update', '修正', 'Refactor', 'Docs:'];
const NOUNS = ['parser', 'login page', 'README', '換行處理', 'feature flag', 'CI'];

/**
 * 產生 fast-import 的輸入:main 上 n 個 commit 左右(含合併),每 1000 個開一條 topic 分支再合併回來,
 * 最後一條 topic 不合併(只有 --all 才看得到),另有一條獨立的 orphan 分支和一個 annotated tag。
 * 時間嚴格遞增(child 一定比 parent 晚),所以 --date-order 的順序是唯一的。
 */
export function searchFixture(n = 5000) {
  const enc = new TextEncoder();
  const out = [];
  let mark = 0, t = 1600000000;
  const data = (s) => `data ${enc.encode(s).length}\n${s}\n`;
  const commit = (ref, i, parents, extra = '') => {
    const [name, email] = AUTHORS[i % AUTHORS.length];
    let msg = `${VERBS[i % VERBS.length]} ${NOUNS[(i * 7) % NOUNS.length]} #${i}`;
    if (i % 7 === 0) msg += '\n\nDetails: touches the tokenizer';
    if (i % 997 === 0) msg += '\n\nfound the needle here';
    if (i === 4321 % n) msg = `NEEDLE in subject #${i}`;
    msg += extra;
    mark++;
    t += 13;
    out.push(`commit ${ref}\nmark :${mark}\nauthor ${name} <${email}> ${t} +0800\ncommitter ${name} <${email}> ${t} +0800\n${data(msg)}`);
    if (parents[0]) out.push(`from :${parents[0]}\n`);
    for (const p of parents.slice(1)) out.push(`merge :${p}\n`);
    out.push(`M 100644 inline f${i % 5}.txt\n${data(`line ${i}\n`)}`);
    return mark;
  };
  let main = 0, i = 0;
  const topics = [];
  while (i < n) {
    i++;
    main = commit('refs/heads/main', i, main ? [main] : []);
    if (i % 1000 === 500) topics.push({ base: main, k: topics.length, left: 30 });
    // topic 分支和 main 交錯前進(時間交錯),跑完 30 個就合併回 main(最後一條不合併)
    for (const tp of topics) {
      if (tp.left <= 0 || tp.done) continue;
      if (i % 3) continue;
      i++;
      tp.base = commit(`refs/heads/topic-${tp.k}`, i, [tp.base]);
      if (--tp.left === 0 && tp.k < Math.floor(n / 1000) - 1) {
        i++;
        main = commit('refs/heads/main', i, [main, tp.base], `\n\nMerge topic-${tp.k}`);
        tp.done = true;
      }
    }
  }
  // 獨立的 orphan 分支(另一個根)
  let o = 0;
  for (let j = 0; j < 20; j++) o = commit('refs/heads/orphan', 100000 + j, o ? [o] : []);
  out.push(`tag v1.0\nfrom :${Math.floor(mark / 2)}\ntagger Alice Chen <alice@example.com> ${t + 1} +0800\n${data('release 1.0')}`);
  return out.join('');
}

/** 測試用的搜尋字串:訊息(大小寫、中文、內文才有)、作者名字與 email、hash 開頭、找不到 */
export function searchQueries(allOids) {
  const h = allOids[Math.floor(allOids.length / 3)];
  return ['fix', 'FIX', '修正', 'needle', 'tokenizer', 'login page', 'alice', 'bob@example', 'EXAMPLE.TW', '陳小明',
    'nothing-matches-this', h.slice(0, 7), h.slice(0, 4).toUpperCase(), h, 'feature flag #4'];
}

/**
 * 用 git 算預期的結果:git log -i -F --grep、--author 的聯集,加上 hash 開頭(4 碼以上的十六進位),
 * 依 git log --date-order 排序。run(args) 在 repo 裡執行 git 並回傳 stdout。
 */
export function expectedSearch(run, q, revs) {
  const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
  const order = lines(run(['log', '--date-order', '--format=%H', ...revs]));
  const set = new Set([
    ...lines(run(['log', '--format=%H', '-i', '-F', `--grep=${q}`, ...revs])),
    ...lines(run(['log', '--format=%H', '-i', '-F', `--author=${q}`, ...revs])),
  ]);
  const ql = q.toLowerCase();
  if (/^[0-9a-f]{4,40}$/.test(ql)) for (const x of order) if (x.startsWith(ql)) set.add(x);
  return order.filter((x) => set.has(x));
}

/** 一頁一頁搜到底,回傳 {oids, pages, scanned};pages 是每頁筆數 */
export async function searchAll(repo, starts, q, opts = {}) {
  const oids = [], pages = [];
  let cursor = null, r;
  do {
    r = await repo.searchLog(starts, q, { limit: 400, cursor, ...opts });
    pages.push(r.commits.length);
    oids.push(...r.commits.map((c) => c.oid));
    cursor = r.cursor;
  } while (!r.done && pages.length < 100);
  return { oids, pages, scanned: r.scanned };
}
