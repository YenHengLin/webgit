// SSH 遠端模式的儲存庫:所有資訊都由遠端的 git 指令算出來(遠端只需要 git),
// 介面(方法名稱、回傳格式)和 git.js 的 Repo 相同,app.js 不用分兩套。
// 好處:不用把物件庫傳回瀏覽器,大型 repo 也快;.gitattributes、hook、LFS 等都照遠端 git 的規則。
// fs 由 remotefs.js 提供:fs.git(args, input) / fs.gitFiles(names) / fs.gitWrite(name, data) / read / write / stat / remove

import { GitError, OP_NAME, isValidBranchName } from './git.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const ZERO = '0'.repeat(40);
const isOid = (s) => /^[0-9a-f]{40}$/.test(s || '');
/** 能放進 refspec 的遠端分支名稱(不會被當成選項、沒有 : * 等特殊字元) */
const isRemoteBranchName = (b) => typeof b === 'string' && isValidBranchName(b);
/** 每個指令都加:路徑不轉義、不上色、不提示 */
const BASE = ['-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'advice.detachedHead=false', '-c', 'status.renames=false'];
/** log / readCommit 用的格式:一個欄位一行,最後是完整訊息 */
const FMT = '--format=%H%n%T%n%P%n%an%n%ae%n%ad%n%cn%n%ce%n%cd%n%B';
const STATE_FILES = ['rebase-merge/head-name', 'rebase-merge/onto', 'rebase-merge/orig-head', 'rebase-merge/msgnum', 'rebase-merge/end',
  'rebase-merge/stopped-sha', 'rebase-merge/git-rebase-todo', 'rebase-merge/message', 'rebase-apply', 'REBASE_HEAD',
  'MERGE_HEAD', 'MERGE_MSG', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

const stripComments = (raw) => (raw || '').split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n').trim();
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const st1 = (c) => (c === 'T' ? 'M' : c); // 類型改變(檔案 ↔ symlink)當成修改

/** 把 git 的英文錯誤整理成看得懂的說明 */
function explain(err, what) {
  const e = err || '';
  const files = e.split('\n').filter((l) => l.startsWith('\t')).map((l) => l.trim());
  if (/untracked working tree files would be (overwritten|removed)/.test(e)) return `以下未追蹤檔案會被覆蓋,請先移走:\n${files.slice(0, 10).join('\n')}`;
  if (/already exists, no checkout|already exists in working directory/.test(e)) return `這些檔案已經存在,會被 stash 裡的新檔案覆蓋,請先移走:\n${(files.length ? files : (e.match(/^(.+) already exists/m) || [, ''])[1].split('\n')).slice(0, 10).join('\n')}`;
  if (/local changes to the following files would be overwritten/.test(e)) return `有未提交的變更會被覆蓋,請先 commit 或還原:\n${files.slice(0, 10).join('\n')}`;
  if (/Please tell me who you are|unable to auto-detect email address|empty ident name/.test(e)) return '遠端沒有設定 git 的名字和 email。請在 WebGit 的設定填寫作者,或在遠端執行 git config --global user.name / user.email';
  if (/index\.lock': File exists/.test(e)) return '有其他 git 程式正在使用這個 repo(.git/index.lock 存在)。等它結束再試;如果確定沒有,刪掉 .git/index.lock';
  if (/hook/i.test(e) && /declined|failed|rejected/i.test(e)) return `遠端的 git hook 擋下了這個動作:\n${e.trim()}`;
  const lines = e.split('\n').map((l) => l.replace(/^(error|fatal|hint): ?/, '').trim()).filter((l) => l && !/^(Use|use|Please|Aborting|hint)/.test(l));
  return lines.length ? `${what ? what + '失敗:' : ''}${lines.slice(0, 6).join('\n')}` : `${what || 'git'}失敗`;
}

/** fetch / pull / push 的錯誤(連線、認證、被拒絕)翻成中文 */
function explainRemote(err, what) {
  const e = err || '';
  if (/non-fast-forward|\(fetch first\)|Updates were rejected because the (tip of your current branch is behind|remote contains work)/.test(e)) return '推送被拒絕:遠端有你還沒有的 commit(non-fast-forward)。請先按「Pull」把遠端的更新合併進來,再推送。';
  if (/Updates were rejected because a pushed branch tip is behind/.test(e)) return '推送被拒絕:遠端分支比你的更新。請先 Pull。';
  if (/protected branch|pre-receive hook declined|remote rejected|\[remote rejected\]/.test(e)) return `遠端拒絕了這次推送(受保護的分支或 hook 擋下):\n${e.split('\n').filter((l) => /remote:|rejected|declined/.test(l)).slice(0, 4).join('\n').trim()}`;
  if (/Authentication failed|could not read (Username|Password)|terminal prompts disabled|Permission denied \((publickey|password)|Host key verification failed|Invalid username or password|HTTP Basic: Access denied/i.test(e)) return `遠端需要認證,但這台主機上的 git 沒有可用的憑證。\n請在遠端主機先設定好:SSH 金鑰(ssh-add / ~/.ssh)或 credential helper(git config --global credential.helper store),用命令列成功 ${what === '推送' ? 'push' : 'fetch'} 一次後再回來。WebGit 不會經手你的密碼。`;
  if (/Could not resolve host|Connection timed out|Connection refused|Network is unreachable|unable to access|Could not read from remote repository/i.test(e) && !/Permission denied/.test(e)) return `連不到遠端儲存庫(網路、網址或權限問題):\n${e.split('\n').map((l) => l.replace(/^(fatal|error): ?/, '').trim()).filter(Boolean).slice(0, 3).join('\n')}`;
  if (/does not appear to be a git repository|Repository not found|repository .* not found/i.test(e)) return '找不到遠端儲存庫,請檢查遠端網址(git remote -v)是否正確、你是否有存取權。';
  if (/No configured push destination|No remote repository specified|No such remote/.test(e)) return '這個儲存庫還沒有設定遠端(remote)。請在遠端主機執行 git remote add origin <網址>。';
  if (/no upstream|has no upstream branch|There is no tracking information|set-upstream/i.test(e)) return '目前的分支還沒有 upstream(沒有對應的遠端分支)。';
  if (/unrelated histories/.test(e)) return '兩邊的歷史沒有共同祖先(unrelated histories),不能自動合併。';
  if (/Not possible to fast-forward|cannot fast-forward/i.test(e)) return '不能快轉(fast-forward):本機和遠端都有新的 commit。請改用「Pull(合併)」或「Pull(rebase)」。';
  return explain(e, what);
}

function parseCommit(rec) {
  const lines = rec.split('\n');
  const sig = (name, email, date) => {
    const [time, tz] = date.split(' ');
    return { name, email, time: +time, tz };
  };
  return {
    oid: lines[0], tree: lines[1], parents: lines[2] ? lines[2].split(' ') : [],
    author: sig(lines[3], lines[4], lines[5]), committer: sig(lines[6], lines[7], lines[8]),
    message: lines.slice(9).join('\n'),
  };
}

export class CliRepo {
  constructor(fs) {
    this.fs = fs;
    this.cli = true;
    this.config = {};
    this.commits = new Map();
    this.blobs = new Map();
  }

  static async open(fs) {
    const r = new CliRepo(fs);
    const top = await fs.git([...BASE, 'rev-parse', '--show-prefix']);
    if (top.code) {
      if (/not a git repository/i.test(top.err)) throw new GitError('這個資料夾不是 git 儲存庫(要開有 .git 的那一層)');
      if (/dubious ownership/i.test(top.err)) throw new GitError(`遠端的 git 拒絕開這個資料夾(擁有者不是登入的帳號)。可以在遠端執行:\ngit config --global --add safe.directory <路徑>`);
      throw new GitError(explain(top.err, '開啟儲存庫'));
    }
    const prefix = dec.decode(top.out).trim();
    if (prefix) throw new GitError(`這是 repo 裡的子資料夾(${prefix}),請開有 .git 的那一層`);
    await r.loadConfig();
    return r;
  }

  close() {}

  async loadConfig() {
    const r = await this.fs.git(['config', '-z', '--list']);
    const cfg = {};
    for (const item of dec.decode(r.out).split('\0')) {
      if (!item) continue;
      const i = item.indexOf('\n');
      const k = (i < 0 ? item : item.slice(0, i)).toLowerCase();
      cfg[k] = i < 0 ? 'true' : item.slice(i + 1);
    }
    this.config = cfg;
    const ac = (cfg['core.autocrlf'] || 'false').toLowerCase();
    this.crlfIn = ac === 'true' || ac === 'input';
  }

  identity() {
    return this.author || {
      name: this.config['user.name'] || 'WebGit User',
      email: this.config['user.email'] || 'webgit@localhost',
    };
  }

  /** 會產生 commit 的指令要帶作者:設定裡有填就用設定的,遠端沒設定也能 commit */
  identityArgs() {
    if (!this.author && this.config['user.name'] && this.config['user.email']) return [];
    const who = this.identity();
    return ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`];
  }

  /** 執行 git;check=true 時失敗就丟出 GitError(what 是給人看的動作名稱) */
  async git(args, { input, check = true, what = '', ident = false } = {}) {
    const r = await this.fs.git([...BASE, ...(ident ? this.identityArgs() : []), ...args], input);
    r.text = () => dec.decode(r.out);
    if (check && r.code) throw new GitError(explain(r.err, what));
    return r;
  }

  async revParse(name) {
    if (!name || name.startsWith('-')) return null; // 不讓名稱被當成選項(舊版 git 沒有 --end-of-options)
    const r = await this.git(['rev-parse', '-q', '--verify', `${name}^{commit}`], { check: false });
    return r.code ? null : r.text().trim();
  }

  async resolve(name) {
    if (isOid(name)) return name;
    return this.revParse(name);
  }

  // ------------------------------------------------------------ 讀取
  async head() {
    const [sym, oid] = await Promise.all([
      this.git(['symbolic-ref', '-q', 'HEAD'], { check: false }),
      this.revParse('HEAD'),
    ]);
    if (sym.code === 0) {
      const ref = sym.text().trim();
      return { ref, branch: ref.replace(/^refs\/heads\//, ''), detached: false, oid };
    }
    return { ref: null, branch: null, detached: true, oid };
  }

  async listRefs() {
    const r = await this.git(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    const out = [];
    for (const line of r.text().split('\n')) {
      if (!line) continue;
      const [name, oid, peeled, symref] = line.split('\0');
      if (symref) continue; // origin/HEAD 之類
      const m = name.match(/^refs\/(heads|remotes|tags)\/(.+)$/);
      if (!m) continue;
      out.push({ name, short: m[2], type: { heads: 'branch', remotes: 'remote', tags: 'tag' }[m[1]], oid: peeled || oid });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 從多個起點走訪歷史(git log --date-order:child 一定在 parent 前面) */
  async log(starts, limit = 200) {
    const s = [...new Set(starts.filter(Boolean))];
    if (!s.length) return [];
    const r = await this.git(['log', '--date-order', '-z', '--date=raw', FMT, `--max-count=${limit}`, ...s, '--'], { what: '讀取歷史' });
    const out = [];
    for (const rec of r.text().split('\0')) {
      if (!rec) continue;
      const c = parseCommit(rec);
      this.commits.set(c.oid, c);
      out.push(c);
    }
    return out;
  }

  /**
   * 搜尋整個歷史(介面同 git.js 的 searchLog):在遠端用 git log 搜,只傳回符合的 commit。
   * git log 的 --grep 和 --author 同時用是「且」,所以分兩次(訊息、作者)再依 --date-order 合併;
   * 4 碼以上十六進位另外用 rev-parse --disambiguate 找 hash 開頭、確認在範圍內。
   * 遠端沒有進度可回報;signal 中止時直接回傳 aborted(遠端指令會自己跑完,結果丟掉)。
   */
  async searchLog(starts, query, { limit = 400, cursor = null, signal = null } = {}) {
    const q = (query || '').trim();
    const s = [...new Set(starts.filter(Boolean))];
    const shown = cursor?.shown || 0;
    const empty = { commits: [], cursor: { shown }, done: true, scanned: 0, aborted: false };
    if (!q || !s.length) return empty;
    const want = shown + limit;
    const base = ['log', '--date-order', '-z', '--date=raw', FMT, `--max-count=${want}`, '-i', '-F'];
    const parse = (r) => r.text().split('\0').filter(Boolean).map(parseCommit);
    const hashes = async () => {
      const h = q.toLowerCase();
      if (!/^[0-9a-f]{4,40}$/.test(h)) return [];
      const r = await this.git(['rev-parse', `--disambiguate=${h}`], { check: false });
      const cands = r.text().split('\n').filter(isOid);
      if (!cands.length) return [];
      // 同樣開頭的也可能是 tree / blob / tag,只留 commit
      const types = await this.git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: cands.join('\n') + '\n' });
      const out = [];
      for (const oid of types.text().split('\n').filter((l) => l.endsWith(' commit')).map((l) => l.split(' ')[0])) {
        // 是 commit 而且在範圍內:從它出發、扣掉 starts 能到的,一個都不剩
        const n = await this.git(['rev-list', '--count', oid, '--not', ...s, '--'], { check: false });
        if (!n.code && n.text().trim() === '0') out.push(await this.readCommit(oid));
      }
      return out;
    };
    const [byMsg, byAuthor, byHash, count] = await Promise.all([
      this.git([...base, `--grep=${q}`, ...s, '--'], { what: '搜尋' }).then(parse),
      this.git([...base, `--author=${q}`, ...s, '--'], { what: '搜尋' }).then(parse),
      hashes(),
      cursor?.total ?? this.git(['rev-list', '--count', ...s, '--']).then((r) => +r.text().trim()),
    ]);
    if (signal?.aborted) return { ...empty, cursor: cursor || { shown }, done: false, aborted: true };
    // 依時間合併三個(各自已是新到舊的)清單,同一秒的保留各自的順序
    const lists = [byMsg, byAuthor, byHash], at = [0, 0, 0], seen = new Set(), merged = [];
    for (;;) {
      let best = -1;
      for (let k = 0; k < 3; k++) {
        while (at[k] < lists[k].length && seen.has(lists[k][at[k]].oid)) at[k]++;
        if (at[k] < lists[k].length && (best < 0 || lists[k][at[k]].committer.time > lists[best][at[best]].committer.time)) best = k;
      }
      if (best < 0) break;
      const c = lists[best][at[best]++];
      seen.add(c.oid);
      merged.push(c);
    }
    for (const c of merged) this.commits.set(c.oid, c);
    const commits = merged.slice(shown, want);
    const done = byMsg.length < want && byAuthor.length < want && merged.length <= want;
    return { commits, cursor: { shown: shown + commits.length, total: count }, done, scanned: done ? count : null, aborted: false };
  }

  async readCommit(oid) {
    if (this.commits.has(oid)) return this.commits.get(oid);
    const r = await this.git(['log', '-1', '-z', '--date=raw', FMT, oid, '--'], { check: false });
    if (r.code || !r.out.length) throw new GitError(`找不到 commit ${oid}`);
    const c = parseCommit(r.text().replace(/\0$/, ''));
    this.commits.set(oid, c);
    return c;
  }

  /** tree → Map(path → {oid, mode}),只含檔案(含 160000 gitlink) */
  async flattenTree(treeOid) {
    const r = await this.git(['ls-tree', '-r', '-z', '--full-tree', treeOid]);
    const m = new Map();
    for (const e of r.text().split('\0')) {
      if (!e) continue;
      const tab = e.indexOf('\t');
      const [mode, , oid] = e.slice(0, tab).split(' ');
      m.set(e.slice(tab + 1), { oid, mode });
    }
    return m;
  }

  /** commit 與第一個 parent 的檔案差異 */
  async commitChanges(oid) {
    const c = await this.readCommit(oid);
    const args = c.parents.length ? [c.parents[0], oid] : ['--root', oid];
    const r = await this.git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--no-ext-diff', ...args]);
    const t = r.text().split('\0');
    const out = [];
    for (let i = 0; i + 1 < t.length; i += 2) {
      if (!t[i].startsWith(':')) continue;
      const [, , oldOid, newOid, s] = t[i].slice(1).split(' ');
      const status = st1(s[0]);
      out.push({ path: t[i + 1], status, ...(status !== 'A' && { oldOid }), ...(status !== 'D' && { newOid }) });
    }
    return out.sort(byPath);
  }

  async blobBytes(oid) {
    if (!oid || oid === ZERO) return new Uint8Array();
    if (this.blobs.has(oid)) return this.blobs.get(oid);
    const r = await this.git(['cat-file', 'blob', oid], { what: '讀取檔案內容' });
    if (r.out.length < 1 << 20) {
      if (this.blobs.size > 200) this.blobs.delete(this.blobs.keys().next().value);
      this.blobs.set(oid, r.out);
    }
    return r.out;
  }

  // ------------------------------------------------------------ 狀態
  async status(paths = null) {
    const spec = paths ? ['--', ...paths.map((p) => p.replace(/\/$/, ''))] : [];
    const r = await this.git([...(paths ? ['--literal-pathspecs'] : []), 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=dirty', ...spec], { what: '讀取狀態' });
    const t = r.text().split('\0');
    const head = { ref: null, branch: null, detached: true, oid: null };
    const staged = [], unstaged = [], untracked = [], conflicts = [];
    for (let i = 0; i < t.length; i++) {
      const line = t[i];
      if (!line) continue;
      if (line.startsWith('# branch.oid ')) { const o = line.slice(13); head.oid = isOid(o) ? o : null; continue; }
      if (line.startsWith('# branch.head ')) {
        const b = line.slice(14);
        if (b !== '(detached)') Object.assign(head, { ref: `refs/heads/${b}`, branch: b, detached: false });
        continue;
      }
      if (line[0] === '#') continue;
      if (line[0] === '?') { untracked.push(line.slice(2)); continue; }
      if (line[0] === 'u') { conflicts.push(line.split(' ').slice(10).join(' ')); continue; }
      if (line[0] !== '1' && line[0] !== '2') continue;
      const f = line.split(' ');
      const [, xy, , , mI, , hH, hI] = f;
      let path;
      if (line[0] === '2') { path = f.slice(9).join(' '); i++; } // 舊版 git 仍可能偵測改名,下一欄是原路徑
      else path = f.slice(8).join(' ');
      const [x, y] = xy;
      if (x !== '.') staged.push({ path, status: st1(x), ...(x !== 'A' && { oldOid: hH }), ...(x !== 'D' && { newOid: hI }) });
      // submodule 的內容不比對(和 WASM 版一樣)
      if (y !== '.' && mI !== '160000') unstaged.push({ path, status: st1(y), oldOid: hI });
    }
    return { head, staged: staged.sort(byPath), unstaged: unstaged.sort(byPath), untracked: untracked.sort(), conflicts: conflicts.sort() };
  }

  /** 只看這幾個檔案的 status(暫存、取消暫存、捨棄之後用);用 mergeStatus() 併回完整的結果 */
  async statusPaths(paths) {
    if (!paths.length) return { head: await this.head(), staged: [], unstaged: [], untracked: [], conflicts: [] };
    return this.status(paths);
  }

  // ------------------------------------------------------------ 暫存 / 還原
  async stage(paths) {
    const ps = paths.filter((p) => !p.endsWith('/'));
    if (ps.length) await this.git(['--literal-pathspecs', 'add', '-A', '--', ...ps], { what: '暫存' });
  }

  async unstage(paths) {
    if (!paths.length) return;
    if ((await this.head()).oid) await this.git(['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...paths], { what: '取消暫存' });
    else await this.git(['--literal-pathspecs', 'rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', ...paths], { what: '取消暫存' });
  }

  /** git restore <path>:把工作檔還原成暫存區的版本(會丟掉修改!) */
  async discard(paths) {
    if (paths.length) await this.git(['--literal-pathspecs', 'checkout', '-q', '--', ...paths], { what: '還原' });
  }

  async conflictVersions(path) {
    const r = await this.git(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', path]);
    const out = { base: null, ours: null, theirs: null };
    for (const e of r.text().split('\0')) {
      if (!e) continue;
      const [, oid, stage] = e.slice(0, e.indexOf('\t')).split(' ');
      if (+stage) out[['', 'base', 'ours', 'theirs'][+stage]] = oid;
    }
    return out;
  }

  async resolveConflict(path, side) {
    if (side !== 'ours' && side !== 'theirs') throw new GitError(`未知的選擇 ${side}`);
    const v = await this.conflictVersions(path);
    if (!v.base && !v.ours && !v.theirs) throw new GitError(`${path} 不在衝突中`);
    if (v[side]) {
      await this.git(['--literal-pathspecs', 'checkout', `--${side}`, '--', path], { what: '解決衝突' });
      await this.stage([path]);
    } else {
      await this.git(['--literal-pathspecs', 'rm', '-q', '-f', '--', path], { what: '解決衝突' });
    }
  }

  // ------------------------------------------------------------ 進行中的操作
  async opState() {
    const f = await this.fs.gitFiles(STATE_FILES);
    const get = (n) => f.get(n) ?? null;
    if (get('rebase-merge/head-name') !== null) {
      const stoppedRaw = (get('REBASE_HEAD') || get('rebase-merge/stopped-sha') || '').trim();
      return {
        kind: 'rebase', headName: get('rebase-merge/head-name').trim(), onto: (get('rebase-merge/onto') || '').trim(),
        origHead: (get('rebase-merge/orig-head') || '').trim(),
        todo: (get('rebase-merge/git-rebase-todo') || '').split('\n').filter((l) => l && !l.startsWith('#')),
        step: +(get('rebase-merge/msgnum') || 0) || 0, total: +(get('rebase-merge/end') || 0) || 0,
        stopped: isOid(stoppedRaw) ? stoppedRaw : (stoppedRaw ? await this.revParse(stoppedRaw) : null),
        message: stripComments(get('rebase-merge/message') ?? get('MERGE_MSG')),
      };
    }
    if (f.has('rebase-apply/')) return { kind: 'cli' };
    const heads = (get('MERGE_HEAD') || '').split(/\s+/).filter(isOid);
    if (heads.length) return { kind: 'merge', heads, message: stripComments(get('MERGE_MSG')) || `Merge ${heads.map((x) => x.slice(0, 7)).join(', ')}` };
    for (const [file, kind] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']]) {
      const oid = (get(file) || '').trim();
      if (isOid(oid)) return { kind, oid, message: stripComments(get('MERGE_MSG')) };
    }
    return null;
  }

  async _checkClean(what) {
    const op = await this.opState();
    if (op) throw new GitError(`${OP_NAME[op.kind] || '其他操作'}還沒完成,請先完成或中止再${what}`);
    const st = await this.status();
    if (st.conflicts.length) throw new GitError(`還有衝突沒解決,不能${what}`);
    if (st.staged.length || st.unstaged.length) throw new GitError(`有還沒 commit 的修改,請先 commit 或 stash 再${what}`);
    if (!st.head.oid) throw new GitError(`還沒有任何 commit,不能${what}`);
    return st;
  }

  async _target(name) {
    const oid = await this.revParse(name);
    if (!oid) throw new GitError(`找不到 ${name}`);
    return { oid, name };
  }

  async _mergeBase(a, b) {
    const r = await this.git(['merge-base', a, b], { check: false });
    return r.code ? null : r.text().trim();
  }

  /** 指令失敗後:有衝突就回報衝突,否則丟出錯誤 */
  async _conflictsOr(r, what) {
    const st = await this.status();
    if (st.conflicts.length) return st.conflicts;
    throw new GitError(explain(r.err || dec.decode(r.out), what));
  }

  // ------------------------------------------------------------ commit
  async commit(message) {
    if (!message.trim()) throw new GitError('commit 訊息不能空白');
    const op = await this.opState();
    if (op && (op.kind === 'rebase' || op.kind === 'cli')) {
      throw new GitError(op.kind === 'rebase' ? 'rebase 進行中:解決衝突並暫存後,請按「繼續 rebase」' : 'repo 正在進行命令列的 rebase / am,請用命令列完成或中止');
    }
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有未解決的衝突,請先處理');
    if (op?.kind !== 'merge' && !st.staged.length) throw new GitError('沒有任何已暫存(staged)的變更可以 commit');
    // cherry-pick 解完衝突後的 commit,git 會自動沿用原作者
    await this.git(['commit', '-q', '--cleanup=whitespace', '-F', '-'], { input: message, what: 'commit', ident: true });
    this.commits.clear();
    return this.revParse('HEAD');
  }

  // ------------------------------------------------------------ merge / cherry-pick / revert
  async merge(name, { noFF = false, ffOnly = false } = {}) {
    const st = await this._checkClean('合併');
    const head = st.head;
    const t = await this._target(name);
    const base = await this._mergeBase(head.oid, t.oid);
    if (base === t.oid) return { type: 'up-to-date' };
    const r = await this.git(['merge', '--no-edit', noFF ? '--no-ff' : ffOnly ? '--ff-only' : '--ff', name], { check: false, ident: true });
    if (r.code) return { type: 'conflict', paths: await this._conflictsOr(r, '合併') };
    if (base === head.oid && !noFF) return { type: 'ff', oid: t.oid };
    return { type: 'merge', oid: await this.revParse('HEAD') };
  }

  async abortOp() {
    const op = await this.opState();
    if (!op) throw new GitError('目前沒有進行中的操作');
    if (op.kind === 'rebase') return this.rebaseAbort();
    if (op.kind === 'cli') throw new GitError('這是命令列開始的 rebase / am,請用命令列中止');
    const cmd = { merge: ['merge', '--abort'], 'cherry-pick': ['cherry-pick', '--abort'], revert: ['revert', '--abort'] }[op.kind];
    await this.git(cmd, { what: '中止' });
  }

  async _pickLike(oid, kind) {
    await this._checkClean(kind === 'revert' ? 'revert' : 'cherry-pick');
    const c = await this.readCommit(oid);
    if (c.parents.length !== 1) throw new GitError(c.parents.length ? '這是 merge commit,目前不支援對它 cherry-pick / revert' : '這是第一個 commit,沒有上一版可以比較');
    const r = await this.git(kind === 'revert' ? ['revert', '--no-edit', oid] : ['cherry-pick', oid], { check: false, ident: true });
    if (!r.code) return { type: 'done', oid: await this.revParse('HEAD') };
    const st = await this.status();
    if (st.conflicts.length) return { type: 'conflict', paths: st.conflicts };
    // 套用後沒有任何變更:git 會停在進行中的狀態,收掉它再說明原因
    if ((await this.opState())?.kind === kind) await this.git([kind, '--abort'], { check: false });
    if (/empty|nothing to commit/i.test(r.err + dec.decode(r.out))) {
      throw new GitError(kind === 'revert' ? '這個 commit 的變更已經不在目前分支裡了,沒有東西可以 revert' : '這個 commit 的變更已經在目前分支裡了,沒有東西可以 cherry-pick');
    }
    throw new GitError(explain(r.err, kind));
  }

  cherryPick(oid) { return this._pickLike(oid, 'cherry-pick'); }
  revert(oid) { return this._pickLike(oid, 'revert'); }

  // ------------------------------------------------------------ rebase
  async rebase(upstream) {
    const st = await this._checkClean('rebase');
    const head = st.head;
    if (head.detached) throw new GitError('目前不在任何分支上,不能 rebase');
    const t = await this._target(upstream);
    const base = await this._mergeBase(head.oid, t.oid);
    if (base === t.oid) return { type: 'up-to-date' };
    const ff = base === head.oid;
    const count = +(await this.git(['rev-list', '--count', '--no-merges', `${t.oid}..${head.oid}`])).text().trim();
    const r = await this.git(['rebase', '--merge', '--no-autostash', t.oid], { check: false, ident: true });
    if (!r.code) return ff ? { type: 'ff' } : { type: 'done', count };
    return this._rebaseStopped(r);
  }

  async _rebaseStopped(r) {
    const paths = await this._conflictsOr(r, 'rebase');
    const s = await this.opState();
    return { type: 'conflict', paths, step: s?.step || 0, total: s?.total || 0, commit: s?.stopped || null };
  }

  async rebaseState() {
    const s = await this.opState();
    return s?.kind === 'rebase' ? s : null;
  }

  async rebaseContinue(message) {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有衝突沒解決,請先解決並暫存');
    if (st.unstaged.length) throw new GitError('還有沒暫存的修改。解決好的檔案要先暫存，才能繼續 rebase');
    let r;
    if (s.stopped && !st.staged.length) {
      // 解完後和目前的 commit 一樣(沒有變更):這個 commit 不用留,和 WASM 版一樣直接略過
      r = await this.git(['rebase', '--skip'], { check: false, ident: true });
    } else {
      if (s.stopped && message?.trim()) await this.fs.gitWrite('rebase-merge/message', message.replace(/\s*$/, '\n'));
      r = await this.git(['rebase', '--continue'], { check: false, ident: true });
    }
    if (!r.code) return { type: 'done', count: s.total };
    return this._rebaseStopped(r);
  }

  async rebaseSkip() {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    const r = await this.git(['rebase', '--skip'], { check: false, ident: true });
    if (!r.code) return { type: 'done', count: s.total };
    return this._rebaseStopped(r);
  }

  async rebaseAbort() {
    const s = await this.opState();
    if (s?.kind !== 'rebase') throw new GitError('目前沒有進行中的 rebase');
    await this.git(['rebase', '--abort'], { what: '中止 rebase' });
  }

  // ------------------------------------------------------------ 遠端同步:fetch / pull / push
  /** 加一個遠端(發布到遠端用);網址不能以 - 開頭(會被 git 當成選項) */
  async addRemote(name, url) {
    if (!url || url.startsWith('-')) throw new GitError('遠端網址不正確');
    await this.git(['remote', 'add', '--', name, url], { what: '加上遠端' });
    await this.loadConfig();
  }

  async remotes() {
    const r = await this.git(['remote'], { check: false });
    return r.text().split('\n').filter(Boolean);
  }

  /** 目前分支相對 upstream:{upstream, ahead, behind, gone} ;沒有 upstream 回 {upstream:null, remotes} */
  async syncInfo() {
    const head = await this.head();
    if (head.detached) return { upstream: null, detached: true, remotes: await this.remotes() };
    const u = await this.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${head.branch}@{upstream}`], { check: false });
    if (u.code) {
      // 有設定 upstream、但遠端分支被刪了(fetch --prune 之後 @{upstream} 解析不出來)
      const cfg = await this.git(['config', '--get-regexp', `^branch\\.${head.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(remote|merge)$`], { check: false });
      const kv = Object.fromEntries(cfg.text().split('\n').filter(Boolean).map((l) => l.split(' ')));
      const rm = Object.entries(kv).find(([k]) => k.endsWith('.remote'))?.[1], mg = Object.entries(kv).find(([k]) => k.endsWith('.merge'))?.[1];
      if (rm && mg && rm !== '.') return { upstream: `${rm}/${mg.replace(/^refs\/heads\//, '')}`, branch: head.branch, gone: true, ahead: 0, behind: 0 };
      return { upstream: null, branch: head.branch, remotes: await this.remotes() };
    }
    const upstream = u.text().trim();
    // upstream 設了但遠端分支已被刪除/從沒 fetch 過:rev-list 會失敗
    const c = await this.git(['rev-list', '--left-right', '--count', `HEAD...${upstream}`], { check: false });
    if (c.code) return { upstream, branch: head.branch, gone: true, ahead: 0, behind: 0 };
    const [ahead, behind] = c.text().trim().split(/\s+/).map(Number);
    return { upstream, branch: head.branch, ahead, behind, gone: false };
  }

  /**
   * git fetch --prune <remote>:只抓一個 remote,和不帶參數的 git fetch 一樣。
   * 用目前分支 upstream 所在的 remote;沒有 upstream 時用 origin(沒有 origin 就第一個),和 push 預設的對象相同。
   * 不用 --all:專案加了別的專案 / 別人 fork 當 remote 時(Gitea 常見),會把它們的分支全部抓進來。
   */
  async fetch({ branches = null, prune = [] } = {}) {
    const { remote } = await this.fetchTarget();
    if (!branches) {
      const r = await this.git(['fetch', '--prune', remote], { check: false });
      if (r.code) throw new GitError(explainRemote(r.err, '抓取'));
      this.commits.clear();
      return { type: 'fetched', remote };
    }
    // 只抓指定的分支:+refs/heads/X:refs/remotes/<remote>/X;遠端已經沒有的分支,把本機記的那份刪掉(= 只對它們 --prune)
    const gone = new Set(prune.filter(isRemoteBranchName));
    let want = [...new Set(branches)].filter((b) => isRemoteBranchName(b) && !gone.has(b));
    for (let tries = 0; want.length && tries < 10; tries++) {
      const r = await this.git(['fetch', remote, ...want.map((b) => `+refs/heads/${b}:refs/remotes/${remote}/${b}`)], { check: false });
      if (!r.code) break;
      const missing = [...r.err.matchAll(/couldn't find remote ref (?:refs\/heads\/)?(\S+)/g)].map((m) => m[1]);
      if (!missing.length) throw new GitError(explainRemote(r.err, '抓取'));
      missing.forEach((b) => gone.add(b));
      want = want.filter((b) => !gone.has(b));
    }
    for (const b of gone) await this.git(['update-ref', '-d', `refs/remotes/${remote}/${b}`], { check: false });
    this.commits.clear();
    return { type: 'fetched', remote, branches: want, gone: [...gone] };
  }

  /**
   * Fetch 的對象:目前分支 upstream 所在的 remote,沒有就 origin(再沒有就第一個)。
   * upstream:目前分支在遠端對應的分支名稱(例如 main),沒有 upstream 時是 null。
   */
  async fetchTarget() {
    const rs = await this.remotes();
    if (!rs.length) throw new GitError(explainRemote('No remote repository specified', '抓取'));
    const head = await this.head();
    let remote = null, upstream = null;
    if (!head.detached) {
      const c = await this.git(['config', '--get-regexp', `^branch\\.${head.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(remote|merge)$`], { check: false });
      for (const l of c.text().split('\n').filter(Boolean)) {
        const [k, v] = [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)];
        if (k.endsWith('.remote')) remote = v;
        else if (v.startsWith('refs/heads/')) upstream = v.slice(11);
      }
    }
    if (!remote || remote === '.' || !rs.includes(remote)) { remote = rs.includes('origin') ? 'origin' : rs[0]; upstream = null; }
    return { remote, upstream, branch: head.detached ? null : head.branch };
  }

  /**
   * 本機記得的遠端分支(上次 fetch 留下的 refs/remotes/<remote>/*),不連網。
   * 回傳 {remote, upstream, branches:[{name, local}]};local = 本機有同名分支或追蹤它的分支。
   */
  async remoteBranches() {
    const t = await this.fetchTarget();
    const r = await this.git(['for-each-ref', '--format=%(refname)', `refs/remotes/${t.remote}/`], { check: false });
    const pre = `refs/remotes/${t.remote}/`;
    const names = r.text().split('\n').filter((l) => l.startsWith(pre)).map((l) => l.slice(pre.length)).filter((n) => n !== 'HEAD');
    const loc = await this.git(['for-each-ref', '--format=%(refname:short)%00%(upstream)', 'refs/heads/'], { check: false });
    const local = new Set();
    for (const l of loc.text().split('\n').filter(Boolean)) {
      const [name, up] = l.split('\0');
      local.add(name);
      if (up.startsWith(pre)) local.add(up.slice(pre.length));
    }
    return { ...t, branches: names.map((name) => ({ name, local: local.has(name) })) };
  }

  /** 向遠端問目前有哪些分支(git ls-remote --heads),要連網 */
  async lsRemoteBranches() {
    const { remote } = await this.fetchTarget();
    const r = await this.git(['ls-remote', '--heads', remote], { check: false });
    if (r.code) throw new GitError(explainRemote(r.err, '抓取'));
    return r.text().split('\n').map((l) => l.split('\t')[1] || '').filter((x) => x.startsWith('refs/heads/')).map((x) => x.slice(11));
  }

  /**
   * pull = fetch + 合併 upstream。mode:'ff-only'(只快轉,預設)、'merge'(可能產生 merge commit,衝突沿用解衝突介面)、'rebase'
   * 回傳格式同 merge()/rebase():{type:'up-to-date'|'ff'|'merge'|'done'|'conflict', ...}
   */
  async pull({ mode = 'ff-only' } = {}) {
    await this._checkClean('Pull');
    const info = await this.syncInfo();
    if (!info.upstream) throw new GitError(info.detached ? '目前不在任何分支上,不能 Pull。' : explainRemote('no upstream', 'Pull') + '\n請先 Push(會自動建立 upstream),或在遠端執行 git branch --set-upstream-to=origin/<分支>。');
    // 只抓 upstream 那一個分支:Pull 用不到其他分支,遠端分支很多時(Gitea 上大家的分支都在同一個 repo)省很多
    const t = await this.fetchTarget();
    await this.fetch(t.upstream ? { branches: [t.upstream] } : {});
    const after = await this.syncInfo();
    if (after.gone) throw new GitError(`upstream ${after.upstream} 在遠端已經不存在(被刪除了)。`);
    if (!after.behind) return { type: 'up-to-date', ahead: after.ahead };
    if (mode === 'rebase') return this.rebase(after.upstream);
    if (mode === 'ff-only' && after.ahead) {
      throw new GitError(`不能快轉:本機有 ${after.ahead} 個還沒推送的 commit,遠端也有 ${after.behind} 個新的 commit(兩邊分岔了)。\n請改用「Pull(合併)」或「Pull(rebase)」。`);
    }
    return this.merge(after.upstream, { ffOnly: mode === 'ff-only' });
  }

  /** git push;沒有 upstream 時用 -u 推到指定(或唯一)的 remote。回傳 {type:'pushed'|'up-to-date', upstream, created} */
  async push({ remote } = {}) {
    const head = await this.head();
    if (head.detached) throw new GitError('目前不在任何分支上,不能 push。');
    if (!head.oid) throw new GitError('還沒有任何 commit,不能 push。');
    const info = await this.syncInfo();
    let args, target = info.upstream;
    if (info.upstream && !info.gone) {
      if (!info.ahead) return { type: 'up-to-date', upstream: info.upstream };
      args = ['push'];
    } else if (info.gone) {
      // 遠端分支被刪了:重新推上去並重設 upstream
      const name = info.upstream.split('/')[0];
      args = ['push', '-u', name, head.branch];
    } else {
      const rs = info.remotes;
      if (!rs.length) throw new GitError(explainRemote('No configured push destination', '推送'));
      const name = remote || (rs.includes('origin') ? 'origin' : rs[0]);
      args = ['push', '-u', name, head.branch];
      target = `${name}/${head.branch}`;
    }
    const r = await this.git(args, { check: false });
    if (r.code) throw new GitError(explainRemote(r.err, '推送'));
    return { type: 'pushed', upstream: target, created: !info.upstream || !!info.gone, ahead: info.ahead || 0 };
  }

  // ------------------------------------------------------------ stash
  async stashList() {
    const r = await this.git(['log', '-g', '--format=%H%x09%gs', 'refs/stash', '--'], { check: false });
    if (r.code) return [];
    return r.text().split('\n').filter(Boolean).map((l, i) => {
      const tab = l.indexOf('\t');
      return { oid: l.slice(0, tab), message: l.slice(tab + 1), index: i, name: `stash@{${i}}` };
    });
  }

  async stashPush(message = '', { includeUntracked = false } = {}) {
    if (await this.opState()) throw new GitError('有進行到一半的操作,不能 stash');
    const st = await this.status();
    if (st.conflicts.length) throw new GitError('還有衝突沒解決,不能 stash');
    if (!st.head.oid) throw new GitError('還沒有任何 commit,不能 stash');
    const untracked = includeUntracked ? st.untracked.filter((p) => !p.endsWith('/')) : [];
    if (!st.staged.length && !st.unstaged.length && !untracked.length) throw new GitError(st.untracked.length ? '只有未追蹤的新檔案；要一起收起來，請勾選「包含未追蹤的新檔案」' : '沒有可以 stash 的修改');
    await this.git(['stash', 'push', '-q', ...(includeUntracked ? ['-u'] : []), ...(message.trim() ? ['-m', message.trim()] : [])], { what: 'stash', ident: true });
    return this.revParse('refs/stash');
  }

  async stashApply(index = 0, { pop = false } = {}) {
    const s = (await this.stashList())[index];
    if (!s) throw new GitError(`找不到 stash@{${index}}`);
    await this._checkClean('套用 stash');
    const r = await this.git(['stash', pop ? 'pop' : 'apply', '-q', `stash@{${index}}`], { check: false, ident: true });
    if (!r.code) return { conflicts: [] };
    return { conflicts: await this._conflictsOr(r, '套用 stash') };
  }

  async stashDrop(index = 0) {
    await this.git(['stash', 'drop', '-q', `stash@{${index}}`], { what: '刪除 stash' });
  }

  // ------------------------------------------------------------ 分支
  async createBranch(name, startOid) {
    if (!isValidBranchName(name)) throw new GitError(`分支名稱不合法: ${name}`);
    if (await this.revParse(`refs/heads/${name}`)) throw new GitError(`分支 ${name} 已存在`);
    const oid = startOid || (await this.head()).oid;
    if (!oid) throw new GitError('目前沒有任何 commit,無法建立分支');
    await this.git(['branch', name, oid], { what: '建立分支' });
  }

  async deleteBranch(name) {
    const head = await this.head();
    if (head.branch === name && !head.detached) throw new GitError('不能刪除目前所在的分支');
    if (!(await this.revParse(`refs/heads/${name}`))) throw new GitError(`分支 ${name} 不存在`);
    await this.git(['branch', '-D', name], { what: '刪除分支' });
  }

  async checkout(target) {
    const op = await this.opState();
    if (op) throw new GitError(`${OP_NAME[op.kind] || '其他操作'}還沒完成,請先完成或中止再切換分支`);
    const st = await this.status();
    if (st.staged.length || st.unstaged.length || st.conflicts.length) {
      throw new GitError('有未提交的變更,請先 commit 或還原後再切換分支');
    }
    const isBranch = !!(await this.revParse(`refs/heads/${target}`));
    if (!isBranch && !(await this.revParse(target))) throw new GitError(`找不到 ${target}`);
    await this.git(isBranch ? ['checkout', '-q', target, '--'] : ['checkout', '-q', '--detach', target, '--'], { what: '切換' });
  }
}
