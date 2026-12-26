// 復原:每個會改變專案的動作,做之前先記下「分支位置、暫存區、會被動到的檔案內容」,
// 做完再記一次。復原時先確認專案還是「做完時」的樣子(沒被別的程式改過),再全部放回去。
// 紀錄存在 .git/webgit/undo.json(檔案內容存成 git 的 blob 物件,暫存區存原始的 index 檔),重新整理頁面也還在。
import { GitError } from './git.js';

const enc = new TextEncoder();
const DIR = '.git/webgit';
const LOG = `${DIR}/undo.json`;
const KEEP = 30; // 最多保留幾筆
const ZERO = '0'.repeat(40);

/** 本機分支與 stash 的位置:{ 'refs/heads/main': oid, 'refs/stash': oid } */
async function localRefs(repo) {
  const out = {};
  for (const [name, v] of await repo.packedRefs()) if (name.startsWith('refs/heads/')) out[name] = v.oid;
  const walk = async (dir) => {
    for (const e of await repo.fs.list(`.git/${dir}`)) {
      const p = `${dir}/${e.name}`;
      if (e.kind === 'dir') await walk(p);
      else {
        const t = ((await repo.readText(`.git/${p}`)) || '').trim();
        if (/^[0-9a-f]{40}$/.test(t)) out[p] = t;
      }
    }
  };
  await walk('refs/heads');
  const stash = ((await repo.readText('.git/refs/stash')) || '').trim();
  if (/^[0-9a-f]{40}$/.test(stash)) out['refs/stash'] = stash;
  return out;
}

const entryKey = (entries) => entries.map((e) => `${e.stage}:${e.mode}:${e.oid}:${e.path}`).sort().join('\n');

/**
 * 工作目錄裡「已追蹤的檔案」(加上 extra 指定的檔案)目前的內容:path → {oid, mode, raw}
 * 和暫存區一樣的檔案只記 index 的 oid;改過的檔案把原始位元組存成 blob(raw = true,放回時不做換行轉換)。
 * paths:只看這幾個檔案(捨棄一個檔案時不用掃整個專案)
 */
async function worktree(repo, { paths = null, extra = [] } = {}) {
  const st = paths ? { unstaged: [], untracked: [], conflicts: [], ...(await repo.statusPaths(paths)) } : await repo.status();
  const want = paths ? new Set(paths) : null;
  const idx = (await repo.readIndex()).entries;
  const w = new Map();
  for (const e of idx) if (e.stage === 0 && (!want || want.has(e.path))) w.set(e.path, { oid: e.oid, mode: e.mode });
  const rawOf = async (p) => {
    const data = await repo.fs.read(p);
    return data ? { oid: await repo.writeObject('blob', data), raw: true } : null;
  };
  const changed = new Set([...(st.unstaged || []).map((x) => x.path), ...(st.conflicts || [])]);
  for (const p of changed) {
    if (want && !want.has(p)) continue;
    const v = await rawOf(p);
    if (v) w.set(p, v); else w.delete(p);
  }
  // 未追蹤的檔案(例如要被刪掉的新檔案):git 沒有它的紀錄,存原始內容
  for (const p of extra) if (!w.has(p) && !changed.has(p)) { const v = await rawOf(p); if (v) w.set(p, v); }
  // 未追蹤檔案只記大小和修改時間(不備份內容):動作之後它變成已追蹤、內容沒變時,復原不能把它刪掉
  const untracked = new Map();
  for (const p of st.untracked || []) {
    if (p.endsWith('/')) continue;
    const s = await repo.fs.stat(p);
    if (s) untracked.set(p, `${s.size}:${s.mtimeMs}`);
  }
  w.untracked = untracked;
  return w;
}

async function state(repo, opts) {
  const head = ((await repo.readText('.git/HEAD')) || '').trim();
  const refs = await localRefs(repo);
  const stashLog = await repo.readText('.git/logs/refs/stash');
  const indexBytes = (await repo.fs.read('.git/index')) || null;
  let index = indexBytes ? (await repo.readIndex()).entries : [];
  if (opts.paths) { const want = new Set(opts.paths); index = index.filter((e) => want.has(e.path)); }
  const op = !!(await repo.opState());
  return { head, refs, stashLog, indexBytes, index, indexKey: entryKey(index), op, work: await worktree(repo, opts) };
}

/**
 * 只記這個動作「改了什麼」:改過的分支、HEAD、stash、暫存區、檔案。
 * 復原時也只檢查、只放回這些,中間做過別的不相干的事(暫存別的檔案、建新分支)不影響。
 */
export class UndoLog {
  constructor(repo) {
    this.repo = repo;
    this.list = null;
  }

  async load() {
    if (this.list) return this.list;
    try { this.list = JSON.parse((await this.repo.readText(LOG)) || '[]'); } catch { this.list = []; }
    if (!Array.isArray(this.list)) this.list = [];
    return this.list;
  }

  async save() {
    const drop = this.list.length > KEEP ? this.list.splice(0, this.list.length - KEEP) : [];
    for (const x of drop) await this.repo.fs.remove(`${DIR}/${x.id}.index`).catch(() => {});
    await this.repo.fs.write(LOG, enc.encode(JSON.stringify(this.list)));
  }

  /**
   * 做 fn 並記下來。label:操作紀錄上顯示的文字;opts.paths:這個動作只會動到哪些檔案(加快,也只放回這幾個);
   * opts.extra:會被刪掉的未追蹤檔案(它們不在 git 裡,要另外備份)。fn 丟出錯誤就不記。
   */
  async record(label, opts, fn) {
    await this.load();
    const repo = this.repo;
    const scope = { paths: opts.paths || null, extra: opts.extra || [] };
    const before = await state(repo, scope);
    const result = await fn();
    const after = await state(repo, scope);
    const files = {};
    for (const p of new Set([...before.work.keys(), ...after.work.keys()])) {
      const a = before.work.get(p) || null, b = after.work.get(p) || null;
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      const was = before.work.untracked.get(p);
      if (!a && was) {
        const st = await repo.fs.stat(p);
        if (st && `${st.size}:${st.mtimeMs}` === was) continue; // 本來就在、只是被加進 git:內容沒動
      }
      files[p] = [a, b];
    }
    const refs = {};
    for (const r of new Set([...Object.keys(before.refs), ...Object.keys(after.refs)])) {
      if (before.refs[r] !== after.refs[r]) refs[r] = [before.refs[r] || null, after.refs[r] || null];
    }
    const e = { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, label, time: Date.now(), paths: opts.paths || null, extra: scope.extra, refs, files, op: after.op };
    if (before.head !== after.head) e.head = [before.head, after.head];
    if (before.stashLog !== after.stashLog) e.stashLog = [before.stashLog, after.stashLog];
    if (before.indexKey !== after.indexKey || before.op !== after.op) {
      e.index = { after: after.indexKey };
      if (opts.paths) e.index.before = before.index; // 只放回這幾個檔案在暫存區的樣子
      else e.index.file = !!before.indexBytes; // 整個暫存區存成檔案
    }
    if (!Object.keys(files).length && !Object.keys(refs).length && !e.head && !e.stashLog && !e.index) return result;
    if (e.index?.file) await repo.fs.write(`${DIR}/${e.id}.index`, before.indexBytes);
    this.list.push(e);
    await this.save();
    return result;
  }

  /** 這一筆是否還能復原;不能的話回傳原因 */
  async check(entry) {
    const repo = this.repo;
    const refs = await localRefs(repo);
    for (const [r, [, b]] of Object.entries(entry.refs)) {
      if ((refs[r] || null) !== b) return `${r === 'refs/stash' ? 'stash' : `分支 ${r.replace(/^refs\/heads\//, '')}`} 在這之後被改過(可能是命令列或其他程式),為了安全不自動復原。`;
    }
    if (entry.head && ((await repo.readText('.git/HEAD')) || '').trim() !== entry.head[1]) return '目前所在的分支在這之後換過,先切回去再復原。';
    if (entry.stashLog && (await repo.readText('.git/logs/refs/stash')) !== entry.stashLog[1]) return 'stash 在這之後被改過,為了安全不自動復原。';
    if (entry.index && !entry.op && !(await repo.opState())) {
      let idx = (await repo.readIndex()).entries;
      if (entry.paths) { const want = new Set(entry.paths); idx = idx.filter((x) => want.has(x.path)); }
      if (entryKey(idx) !== entry.index.after) return '暫存區在這之後又改過,先把暫存區改回去再復原。';
    }
    // 用和記錄時一樣的範圍算現在的樣子:取消暫存的新檔案記錄時「不在 git 裡」(null),檢查時也要一樣
    const work = await worktree(repo, { paths: entry.paths, extra: entry.extra || Object.keys(entry.files) });
    for (const [p, [, b]] of Object.entries(entry.files)) {
      const cur = work.get(p) || null;
      if (entry.op && cur && b && cur.raw) continue; // 衝突檔:使用者可能已經改過,放棄時一樣會丟掉(和「放棄合併」相同)
      if (JSON.stringify(cur) !== JSON.stringify(b) && !(cur && b && cur.oid === b.oid)) return `${p} 在這之後又改過,先處理它再復原。`;
    }
    return '';
  }

  /** 被復原掉的 commit 裡,已經推到遠端的(只往回走到比它舊的 commit 為止,大專案也很快) */
  async pushedCommits(entry) {
    const repo = this.repo;
    const remotes = (await repo.listRefs()).filter((r) => r.type === 'remote').map((r) => r.oid);
    if (!remotes.length) return [];
    const removed = [];
    for (const [ref, [stop, oid]] of Object.entries(entry.refs)) {
      if (!ref.startsWith('refs/heads/') || !oid) continue;
      // 沿著第一個 parent 往回走,碰到「做之前就在這條分支上」的 commit 就停(合併進來的另一邊本來就在別的分支上)
      for (let o = oid, n = 0; o && n < 200; n++) {
        if (stop && (o === stop || (await this.reachable(o, [stop])))) break;
        removed.push(o);
        o = (await repo.readCommit(o).catch(() => null))?.parents[0];
      }
    }
    return removed.length ? (await Promise.all(removed.map(async (o) => ((await this.reachable(o, remotes)) ? o : null)))).filter(Boolean) : [];
  }

  /** oid 是否在 tips 任一個的歷史裡(只走到比 oid 舊的 commit 為止) */
  async reachable(oid, tips) {
    const repo = this.repo;
    const t = (await repo.readCommit(oid)).committer.time;
    for (const r of tips) {
      const stack = [r], seen = new Set();
      while (stack.length) {
        const o = stack.pop();
        if (o === oid) return true;
        if (seen.has(o)) continue;
        seen.add(o);
        const c = await repo.readCommit(o).catch(() => null);
        if (c && c.committer.time >= t) stack.push(...c.parents);
      }
    }
    return false;
  }

  /** 復原最新一筆。已推送的 commit 改成新增抵銷它的 commit。回傳 {label, reverted?} */
  async undo() {
    await this.load();
    const entry = this.list.at(-1);
    if (!entry) throw new GitError('沒有可以復原的動作');
    const why = await this.check(entry);
    if (why) throw new GitError(why);
    const repo = this.repo;
    const pushed = await this.pushedCommits(entry);
    if (pushed.length) {
      const head = await repo.head();
      if (pushed.length > 1 || head.oid !== pushed[0]) throw new GitError('這些 commit 已經推到遠端,不能直接拿掉;請在歷史上對它們用 Revert。');
      const c = await repo.readCommit(pushed[0]);
      if (c.parents.length > 1) throw new GitError('這個合併已經推到遠端,不能直接拿掉;請在歷史上對它用 Revert。');
      const r = await repo.revert(pushed[0]);
      this.list.pop();
      await this.save();
      return { label: entry.label, reverted: r.oid };
    }
    if (await repo.opState()) await repo.abortOp().catch(() => {});
    // 檔案
    for (const [p, [a]] of Object.entries(entry.files)) {
      if (!a) { if (await repo.fs.stat(p)) await repo.fs.remove(p); continue; }
      if (a.raw) await repo.fs.write(p, await repo.blobBytes(a.oid));
      else await repo.writeWorkFile(p, a.oid, a.mode);
    }
    // 暫存區
    if (entry.index?.before) {
      const want = new Set(entry.paths);
      const cur = (await repo.readIndex()).entries.filter((x) => !want.has(x.path));
      await repo.writeIndex([...cur, ...entry.index.before]);
    } else if (entry.index) {
      if (entry.index.file) await repo.fs.write('.git/index', await repo.fs.read(`${DIR}/${entry.id}.index`));
      else if (await repo.fs.stat('.git/index')) await repo.fs.remove('.git/index');
    }
    // 分支、stash、HEAD
    for (const [ref, [want, now]] of Object.entries(entry.refs)) {
      if (want) await repo.updateRef(ref, want, now || ZERO, `webgit: 復原「${entry.label}」`);
      else if (ref === 'refs/stash') await repo.fs.remove('.git/refs/stash').catch(() => {});
      else await repo.deleteBranch(ref.slice(11));
    }
    if (entry.stashLog) {
      if (entry.stashLog[0] === null) { if (await repo.fs.stat('.git/logs/refs/stash')) await repo.fs.remove('.git/logs/refs/stash'); }
      else await repo.fs.write('.git/logs/refs/stash', enc.encode(entry.stashLog[0]));
    }
    if (entry.head) await repo.fs.write('.git/HEAD', enc.encode(entry.head[0] + '\n'));
    if (entry.op) await repo._clearOpFiles?.();
    repo._packed = null;
    this.list.pop();
    await repo.fs.remove(`${DIR}/${entry.id}.index`).catch(() => {});
    await this.save();
    return { label: entry.label };
  }
}

