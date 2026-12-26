import { loadCore } from './wasm.js';
import { Repo, GitError, isValidBranchName, OP_NAME, commitMatcher, mergeStatus } from './git.js';
import { fsaFs, rememberHandle, recentHandles, forgetHandle, ensurePermission } from './fsa.js';
import { sshAvailable, serveAvailable, openSsh, findLocalRepo } from './remotefs.js';
import { CliRepo } from './gitcli.js';
import { openLocalSyncer } from './localsync.js';
import { parseConflicts, applyChoices, resolveBlock, hasMarkers } from './conflict.js';
import { UndoLog } from './undo.js';
import { rebuild } from './linerev.js';

const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
};

// ------------------------------------------------------------ 圖示(Lucide 線條風格,ISC 授權)
const ICONS = {
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  sync: '<path d="M7 7h10l-3-3"/><path d="M17 17H7l3 3"/>',
  settings: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
  switch: '<path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  tag: '<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  diff: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M9 10h6"/><path d="M12 13V7"/><path d="M9 17h6"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  commit: '<circle cx="12" cy="12" r="3"/><path d="M3 12h6"/><path d="M15 12h6"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  server: '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  sidebar: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
  maximize: '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/>',
  minimize: '<path d="m14 10 7-7"/><path d="M20 10h-6V4"/><path d="m3 21 7-7"/><path d="M4 14h6v6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  columns: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/>',
  rows: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 12h18"/>',
  merge: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
  rebase: '<circle cx="5" cy="6" r="3"/><path d="M12 6h5a2 2 0 0 1 2 2v7"/><path d="m15 9-3-3 3-3"/><circle cx="19" cy="18" r="3"/><path d="M12 18H7a2 2 0 0 1-2-2V9"/><path d="m9 15 3 3-3 3"/>',
  cherry: '<path d="M2 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3Z"/><path d="M12 17a5 5 0 0 0 10 0c0-2.76-2.5-5-5-3-2.5-2-5 .24-5 3Z"/><path d="M7 14c3.22-2.91 4.29-8.75 5-12 1.66 2.38 4.94 9 5 12"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  unarchive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h2"/><path d="M20 8v11a2 2 0 0 1-2 2h-2"/><path d="m9 15 3-3 3 3"/><path d="M12 12v9"/>',
  skip: '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
};
function icon(name) {
  const i = document.createElement('i');
  i.dataset.icon = name;
  i.setAttribute('aria-hidden', 'true');
  i.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg>`;
  return i;
}
function hydrateIcons(root = document) {
  root.querySelectorAll('i[data-icon]:empty').forEach((i) => {
    i.setAttribute('aria-hidden', 'true');
    i.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[i.dataset.icon] || ''}</svg>`;
  });
}
/** 只有圖示的按鈕:一定要有 aria-label 與 title */
const iconBtn = (name, label, onclick, extra = '') =>
  h('button', { class: `icon-btn ${extra}`, title: label, 'aria-label': label, onclick: (e) => { e.stopPropagation(); onclick(); } }, icon(name));

/** 讓 li / div 可以用鍵盤操作 */
function clickable(el, onActivate) {
  el.tabIndex = 0;
  el.addEventListener('click', onActivate);
  el.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === el) { e.preventDefault(); onActivate(); }
  });
  return el;
}

let core = null;
// op = 進行到一半的 merge / cherry-pick / revert / rebase;stashes = 收起來的修改
const S = { repo: null, fs: null, name: '', head: null, refs: [], status: null, merge: null, op: null, stashes: [], detailOpen: true, logLimit: 400 };

// ------------------------------------------------------------ 共用 UI
let toastTimer;
/** action:{label, run}(例如「復原」)——有按鈕時提示多留一會兒 */
function toast(msg, kind = '', action = null) {
  const t = $('toast');
  const btn = action && h('button', { class: 'toast-act', onclick: () => { t.hidden = true; action.run(); } }, action.label);
  t.replaceChildren(icon(kind === 'err' ? 'alert' : 'check'), h('span', {}, msg), btn || '');
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === 'err' || action ? 8000 : 3000);
}

let busyDepth = 0;
async function busy(text, fn) {
  $('busy-text').textContent = text;
  $('busy').hidden = false;
  busyDepth++;
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    toast((e instanceof GitError ? '' : '發生錯誤:') + e.message, 'err');
  } finally {
    if (--busyDepth === 0) $('busy').hidden = true;
  }
}

const settings = () => { try { return JSON.parse(localStorage.getItem('webgit.settings') || '{}'); } catch { return {}; } };
function applyTheme() {
  const t = settings().theme;
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}

// ------------------------------------------------------------ 開啟儲存庫
/** recent:從「最近開過」或資料夾選擇器開的那一筆({ id, handle }),用來分辨同名資料夾 */
async function openWithFs(fs, name, recent = null) {
  return busy('讀取專案…', async () => {
    S.repo?.close();
    S.fs?.unwatch?.();
    S.repo = null;
    if (!fs.cli) core = await loadCore(core.module); // 換新的 WASM instance:上一個專案用掉的記憶體才會真的還回去
    cancelSearch();
    $('log-filter').value = '';
    $('file-filter').value = '';
    dirOpen.clear();
    const st = settings();
    // SSH 遠端:由遠端的 git 指令計算;本機資料夾:WASM 引擎直接讀 .git
    const repo = fs.cli ? await CliRepo.open(fs) : await Repo.open(fs, core, { autocrlf: st.autocrlf, extraIgnore: st.ignore });
    if (st.name || st.email) repo.author = { name: st.name || repo.identity().name, email: st.email || repo.identity().email };
    lineRv.clear();
    Object.assign(S, { repo, fs, name, undo: fs.cli ? null : new UndoLog(repo), undoFresh: false, recentId: recent?.id || null, syncRepo: null, bridge: false, view: null, filter: null, sel: null, diffKey: null, lastHead: undefined, status: null, stashes: [], logKey: null });
    $('welcome').hidden = true;
    $('app').hidden = false;
    $('repo-info').hidden = false;
    $('btn-refresh').hidden = false;
    $('btn-toggle-history').hidden = false;
    $('repo-name').textContent = name;
    $('repo-icon').innerHTML = icon(fs.remote ? 'server' : 'folder').innerHTML;
    $('btn-switch-repo').title = fs.remote ? `遠端:${fs.remote}(點這裡開其他專案)` : '開啟其他專案';
    document.title = `${name} · WebGit`;
    applyLayout();
    if (recent?.handle) rememberHandle(recent.handle, { hint: repoHint(repo) }).catch(() => {}); // 下次在「最近開過」分辨同名資料夾
    S.bridge = !fs.cli && !!S.serve; // 本機資料夾 + 有 serve.py:Fetch / Pull / Push 經 serve.py 的本機 git
    if (S.bridge) await reconnectSyncer();
    // 監看資料夾:重新整理只重新檢查變動過的檔案;在編輯器存檔、在命令列 commit,畫面自己跟著更新
    await fs.watch?.(() => autoRefresh());
    await refresh();
  });
}

/** 別的程式改了檔案:等一下(連續存檔只算一次)再重新整理;正在操作、開著對話框或選單時先不動 */
let autoTimer = 0;
function autoRefresh() {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (!S.repo || document.hidden) return; // 看不到畫面:切回來時 focus 會重新整理
    if (!$('busy').hidden || document.querySelector('dialog[open]') || !$('menu').hidden) { autoRefresh(); return; }
    refresh();
  }, 400);
}

/** 專案的辨識文字:origin 的 owner/repo(git@host:owner/repo.git、https://host/owner/repo 都可) */
function repoHint(repo) {
  const url = repo.config?.['remote.origin.url'];
  const m = url && url.match(/([^/:]+\/[^/:]+?)(?:\.git)?\/?$/);
  return m ? m[1] : '';
}

// ---- 本機資料夾的同步橋接
// 以「最近開過」那一筆的 id 為 key:用名稱的話,兩個同名資料夾會共用路徑,同步到另一個資料夾
const syncPathKey = () => `webgit.syncpath.${S.recentId || S.name}`;
async function reconnectSyncer() {
  let p = '';
  try { p = localStorage.getItem(syncPathKey()) || ''; } catch { /* 無痕模式 */ }
  if (!p) return;
  try { S.syncRepo = await openLocalSyncer(p, await S.repo.head()); } catch { S.syncRepo = null; }
}
/** 同步用的 repo:SSH 模式就是 S.repo;本機資料夾第一次要先問路徑,取消回傳 null */
async function syncer() {
  if (S.fs.cli) return S.repo;
  if (S.syncRepo) return S.syncRepo;
  let err = '';
  // 先請 serve.py 在常用的位置找(名稱相同、目前的 commit 也相同),找到就幫忙填好,按確定就好
  const oid = (await S.repo.head()).oid; // 重新讀:可能剛在命令列 commit 過
  const found = oid ? await busy('尋找這個資料夾在電腦上的位置…', () => findLocalRepo(S.name, oid)) || [] : [];
  let value = found[0] || '';
  for (;;) {
    const intro = found.length
      ? `找到這個專案在 ${found[0]}${found.length > 1 ? `(另外也在:${found.slice(1).join('、')})` : ''}。確認沒錯就按「使用這個路徑」。`
      : '瀏覽器看不到資料夾的實際位置，在常用的位置也沒找到。請填這個專案資料夾的完整路徑。';
    const ans = await askOp({
      title: '同步需要這個資料夾的路徑',
      body: `${err ? err + '\n\n' : ''}${intro}\nFetch / Pull / Push 會由本機的 git 執行(沿用你電腦上的 SSH 金鑰 / 認證)。`,
      input: { label: '資料夾路徑', placeholder: 'D:\\webgit 或 /home/me/project', value }, ok: found.length ? '使用這個路徑' : '確定',
    });
    if (!ans) return null;
    try {
      S.syncRepo = await openLocalSyncer(ans.input, await S.repo.head());
      try { localStorage.setItem(syncPathKey(), ans.input.trim()); } catch { /* 不能存就算了 */ }
      return S.syncRepo;
    } catch (e) { err = e.message; value = ans.input; }
  }
}

async function pickFolder() {
  try {
    await openFolder(await window.showDirectoryPicker({ mode: 'readwrite', id: 'webgit' }));
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'err');
  }
}

const hasGitDir = async (h) => {
  try { await (await h.getDirectoryHandle('.git')).getFileHandle('HEAD'); return true; } catch { return false; }
};

/**
 * 開啟選到的資料夾。沒有 .git 的話(選到專案裡的子資料夾,或放很多專案的上層資料夾):
 * 瀏覽器拿不到上一層,不能往上找;改成往下找 git 專案,列出來讓使用者點一個開。
 */
async function openFolder(handle) {
  if (await hasGitDir(handle)) return openWithFs(fsaFs(handle), handle.name, await rememberHandle(handle));
  let gitFile = false;
  try { await handle.getFileHandle('.git'); gitFile = true; } catch { /* 沒有 .git 檔 */ }
  if (gitFile) return openWithFs(fsaFs(handle), handle.name); // worktree / submodule:由 Repo.open 說明
  const found = await busy(`在「${handle.name}」底下找 git 專案…`, () => findReposBelow(handle));
  const sub = await pickRepoBelow(handle.name, found);
  if (sub === 'init') {
    // 在這裡開始用 git(= git init),開起來後頂端的按鈕就是下一步「Commit N 個檔案」
    if (await busy('建立 git 專案…', () => Repo.init(fsaFs(handle)).then(() => true))) {
      await openFolder(handle);
      toast(`已在「${handle.name}」開始用 git。下一步：按頂端的按鈕，把現在的檔案存成第一個 commit。`, 'ok');
    }
  } else if (sub) await openFolder(sub);
}

const FIND_SKIP = new Set(['node_modules', 'bower_components', 'vendor', 'target', 'dist', 'build', '__pycache__', 'venv']);
/** 往下找有 .git 的資料夾(最多 depth 層、budgetMs 毫秒、max 個;找到的專案不再往裡面找)。回傳 {repos:[{path, handle}], partial} */
async function findReposBelow(root, { depth = 4, budgetMs = 3000, max = 50 } = {}) {
  const repos = [], queue = [{ h: root, path: '', d: 0 }], t0 = Date.now();
  let partial = false;
  for (let i = 0; i < queue.length; i++) {
    if (repos.length >= max || Date.now() - t0 > budgetMs) { partial = true; break; }
    const { h, path, d } = queue[i];
    if (path && await hasGitDir(h)) { repos.push({ path, handle: h }); continue; }
    if (d >= depth) continue;
    try {
      for await (const [name, e] of h.entries()) {
        if (e.kind === 'directory' && !name.startsWith('.') && !FIND_SKIP.has(name)) queue.push({ h: e, path: path ? `${path}/${name}` : name, d: d + 1 });
      }
    } catch { /* 讀不到的資料夾 */ }
  }
  repos.sort((a, b) => a.path.localeCompare(b.path));
  return { repos, partial };
}

/** 選到的資料夾不是專案最上層:說明,並列出底下找到的專案。回傳選到的 handle 或 null */
function pickRepoBelow(name, { repos, partial }) {
  const dlg = $('dlg-repos');
  $('repos-title').textContent = repos.length ? '這不是 git 專案的最上層' : '這個資料夾還沒有用 git';
  $('repos-body').textContent = repos.length
    ? `「${name}」裡沒有 .git。瀏覽器只能讀你選的資料夾，沒辦法往上一層找。\n\n在它底下找到 ${repos.length} 個 git 專案${partial ? '（資料夾很多，只找了一部分）' : ''}，點一個直接開啟；或在「${name}」開始用 git：`
    : `「${name}」裡沒有 .git，底下${partial ? '（只找了一部分）' : ' 4 層內'}也沒有 git 專案。\n\n要從這裡開始，按「在這裡開始用 git」：會建立 .git 資料夾，檔案不會變動。如果這是某個專案裡的子資料夾，請改選含有 .git 的那一層。`;
  let picked = null;
  setChildren($('repos-list'), repos.map((r) => h('li', {}, h('button', { type: 'button', class: 'repo-pick', title: `開啟 ${name}/${r.path}`, onclick: () => { picked = r.handle; dlg.close('ok'); } },
    icon('folder'), h('span', { class: 'repo-path' }, r.path)))));
  $('repos-list').hidden = !repos.length;
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === 'pick' || dlg.returnValue === 'init' ? dlg.returnValue : picked);
    dlg.returnValue = '';
    dlg.showModal();
    (dlg.querySelector('.repo-pick') || $('repos-init')).focus();
  }).then((r) => {
    if (r === 'pick') { pickFolder(); return null; }
    return r;
  });
}

// ---- SSH 遠端:透過 serve.py 連線,遠端只需要 git
const sshRecent = () => { try { return JSON.parse(localStorage.getItem('webgit.ssh') || '[]'); } catch { return []; } };
function rememberSsh(target) {
  try { localStorage.setItem('webgit.ssh', JSON.stringify([target, ...sshRecent().filter((t) => t !== target)].slice(0, 6))); } catch { /* 不能存就算了 */ }
}
function forgetSsh(target) {
  try { localStorage.setItem('webgit.ssh', JSON.stringify(sshRecent().filter((t) => t !== target))); } catch { /* 不能存就算了 */ }
}

let sshPwTarget = null; // 密碼欄目前是給哪個位址用的

/** 主機要密碼時顯示密碼欄。kind:needpw = 帳號密碼;keyonly = 主機只收金鑰,欄位用來輸入金鑰的密碼 */
function showSshPassword(target, kind) {
  const keyOnly = kind === 'keyonly';
  sshPwTarget = target;
  $('ssh-pw-label').textContent = keyOnly ? '金鑰的密碼（passphrase）' : `${target.replace(/^ssh:\/\//, '').replace(/[:/].*$/, '')} 的密碼`;
  $('ssh-key-opt').hidden = keyOnly;
  $('ssh-pw').hidden = false;
  $('ssh-password').value = '';
  $('ssh-password').focus();
}

function hideSshPassword() {
  sshPwTarget = null;
  $('ssh-pw').hidden = true;
  $('ssh-password').value = '';
}

async function connectSsh(target) {
  target = target.trim();
  $('ssh-error').hidden = true;
  if (!target) { $('ssh-target').focus(); return; }
  if (sshPwTarget !== target) hideSshPassword();
  const opts = {};
  if (sshPwTarget === target) {
    if (!$('ssh-password').value) { $('ssh-password').focus(); return; }
    opts.password = $('ssh-password').value;
    opts.setupKey = !$('ssh-key-opt').hidden && $('ssh-setup-key').checked;
  }
  $('btn-ssh').disabled = $('btn-ssh-login').disabled = true;
  $('busy-text').textContent = opts.setupKey ? `登入 ${target} 並設定金鑰…` : `連線到 ${target}…`;
  $('busy').hidden = false;
  let r;
  try {
    r = await openSsh(target, opts);
  } catch (e) {
    $('ssh-error').textContent = e.message;
    $('ssh-error').hidden = false;
    if (e.code === 'needpw' || e.code === 'keyonly') showSshPassword(target, e.code);
    else if (e.code === 'badpw') { $('ssh-password').value = ''; $('ssh-password').focus(); }
    return;
  } finally {
    $('btn-ssh').disabled = $('btn-ssh-login').disabled = false;
    if (!busyDepth) $('busy').hidden = true;
  }
  hideSshPassword();
  rememberSsh(target);
  await openWithFs(r.fs, target);
  if (r.warning) toast(r.warning, 'err');
  else if (r.keyInstalled) toast(r.keyInstalled + '之後連線不用再輸入密碼。', 'ok');
  if (S.fs !== r.fs) { // 連上了但不是 git 儲存庫等錯誤:留在開始畫面
    $('ssh-target').value = target;
    renderRecent();
  }
}

function showWelcome() {
  $('welcome').hidden = false;
  $('app').hidden = true;
  $('ssh-error').hidden = true;
  hideSshPassword();
  renderRecent();
}

async function renderRecent() {
  const list = await recentHandles();
  const ssh = $('ssh-target').disabled ? [] : sshRecent();
  $('recent-wrap').hidden = !list.length && !ssh.length;
  // 每一項右邊有 ×:從清單移除(不會動到資料夾或主機上的檔案)
  const item = (open, label, forget) => h('span', { class: 'recent-item' }, open,
    h('button', { class: 'recent-x', title: `從「最近開啟」移除 ${label}`, 'aria-label': `從最近開啟移除 ${label}`, onclick: async () => { await forget(); renderRecent(); } }, icon('x')));
  $('recent').replaceChildren(
    ...list.map(({ handle, hint, at }) => {
      // 同名的資料夾:附上 origin(owner/repo),沒有的話附上次開啟的時間
      const dup = list.filter((e) => e.handle.name === handle.name).length > 1;
      const sub = hint || (dup && at ? `上次 ${new Date(at).toLocaleString()}` : '');
      return item(h('button', {
        class: 'recent-open',
        title: `重新開啟 ${handle.name}${sub ? `(${sub})` : ''}`,
        onclick: async () => { if (await ensurePermission(handle)) openFolder(handle).catch((e) => toast(e.message, 'err')); },
      }, icon('clock'), handle.name, sub && h('span', { class: 'recent-hint' }, sub)), handle.name, () => forgetHandle(handle));
    }),
    ...ssh.map((t) => item(h('button', { class: 'recent-open', title: `透過 SSH 重新連線 ${t}`, onclick: () => { $('ssh-target').value = t; connectSsh(t); } }, icon('server'), t), t, () => forgetSsh(t))),
  );
}

// ------------------------------------------------------------ 重新整理
const CORE_SHRINK = 64 << 20;
/** WASM 記憶體只會變大不會縮:看過很大的檔案之後超過 CORE_SHRINK,就換一個新的 instance(pack 的 idx 重新載入) */
async function shrinkCore() {
  if (!(S.repo instanceof Repo) || core.memoryBytes() <= CORE_SHRINK) return;
  core = await loadCore(core.module);
  await S.repo.setCore(core);
}

async function refresh() {
  const repo = S.repo;
  if (!repo) return;
  await busy('掃描檔案…', async () => {
    await shrinkCore();
    S.head = await repo.head();
    if (S.bridge) await repo.loadConfig(); // 命令列剛加了 remote:同步按鈕要跟著出現
    S.refs = await repo.listRefs();
    S.op = await repo.opState();
    S.merge = S.op?.kind === 'merge' ? S.op : null;
    if (Array.isArray(S.filter)) { // 勾選的分支被刪了:拿掉它,全部都不在了就回到目前分支
      const kept = S.filter.filter((n) => S.refs.some((r) => r.name === n));
      S.filter = kept.length ? kept : null;
    }
    // 目前分支換了(在這裡切換,或在命令列切換):歷史跟著看新的目前分支
    const headKey = S.head.ref || S.head.oid;
    if (S.lastHead !== undefined && S.lastHead !== headKey && S.filter !== 'all') { S.filter = null; S.view = null; }
    S.lastHead = headKey;
    // 剛開專案:先畫分支和歷史,再掃描工作目錄(大專案第一次掃描要好幾秒,不用乾等)
    if (!S.status) {
      renderHeader();
      renderRefs();
      await renderLog({ reuse: true });
      $('wip-base').textContent = '掃描檔案…';
      $('busy-text').textContent = '掃描檔案…';
    }
    S.status = await repo.status();
    S.sync = (repo.syncInfo ? repo : S.syncRepo) ? await (repo.syncInfo ? repo : S.syncRepo).syncInfo().catch(() => null) : null; // SSH 遠端(CliRepo),或本機資料夾已設定好同步路徑
    S.stashes = await repo.stashList();
    S.parked = repo.parkedList ? await repo.parkedList() : new Map(); // 切換分支時留在各分支上的修改
    // 第一次打開:有變更就看「未提交的變更」,否則看目前所在的 commit
    if (!S.view) {
      S.view = (wipCount() || S.op || !S.head.oid) ? { kind: 'wip' } : { kind: 'commit', oid: S.head.oid };
      S.detailOpen = true; // 自動選到的 commit 一律展開說明(之前收合的是別的 commit)
    }
    renderHeader();
    renderRefs();
    await renderLog({ reuse: true });
    await renderSelection();
    await renderUndo();
  });
}

const branchLabel = () => (S.head.detached ? `${S.head.oid.slice(0, 7)}(detached)` : S.head.branch);
const curRef = () => (S.head.detached ? null : `refs/heads/${S.head.branch}`);

function renderHeader() {
  const hd = S.head;
  $('cur-branch').textContent = hd.detached ? `(detached) ${hd.oid.slice(0, 7)}` : hd.branch;
  $('cur-branch').parentElement.title = `目前所在的分支:${$('cur-branch').textContent}${hd.oid ? `(${hd.oid.slice(0, 7)})` : ''}`; // 太長被截斷時,滑鼠移上去看全名
  $('head-oid').textContent = hd.oid ? '' : '尚無 commit'; // commit 的 hash 歷史第一列就有,頂端只在還沒有 commit 時提示
  // 換了一個進行中的操作(或操作結束):commit 訊息換成它的預設訊息 / 清空
  const op = S.op;
  const key = op ? `${op.kind}:${op.heads?.join() || op.oid || op.stopped || op.step}` : '';
  if (key !== (S.opKey ?? '')) {
    if (op?.message) $('commit-msg').value = op.message;
    else if (S.opKey) $('commit-msg').value = '';
    S.opKey = key;
    autoGrow();
  }
  renderSync();
  renderOpBanner();
}

/** 同步按鈕:上面的 ahead / behind 標記;個別的 Fetch / Pull / Push 在 ▾ 選單 */
function renderSync() {
  const sy = S.sync, b = $('sync-badge');
  renderNext();
  b.hidden = !sy;
  if (!sy) return;
  let text, cls = '', tip;
  if (sy.detached) { text = '無分支'; tip = '目前不在任何分支上,不能 Pull / Push'; }
  else if (!sy.upstream) { text = '未推送'; cls = 'warn'; tip = '這個分支還沒有對應的遠端分支(upstream);按 Push 會建立'; }
  else if (sy.gone) { text = `${sy.upstream} 已刪除`; cls = 'warn'; tip = '遠端的這個分支已經不存在;按 Push 會重新建立'; }
  else {
    text = `↑${sy.ahead} ↓${sy.behind}`;
    cls = sy.ahead && sy.behind ? 'diverged' : sy.ahead ? 'ahead' : sy.behind ? 'behind' : '';
    tip = `相對 ${sy.upstream}:${sy.ahead ? `領先 ${sy.ahead} 個 commit(還沒推送)` : '沒有還沒推送的 commit'};${sy.behind ? `落後 ${sy.behind} 個(Pull 可取得;要先 Fetch 才會看到遠端最新狀況)` : '沒有落後'}`;
  }
  b.textContent = text;
  b.className = `sync-badge ${cls}`;
  b.title = tip;
}

const hasRemote = () => (S.fs?.cli ? (S.sync?.remotes ? S.sync.remotes.length > 0 : true) : Object.keys(S.repo?.config || {}).some((k) => /^remote\..+\.url$/.test(k)));

/**
 * 頂端的主要按鈕:跟著狀態告訴你下一步。
 * 有修改 →「Commit N 個檔案」;commit 完 →「推送 N 個 commit」;推完 → 灰色的「已同步」;沒有遠端 →「發布到遠端…」。
 * 推送 / 同步都走「同步」(先抓遠端的新 commit,分岔時先問),比單純 push 安全。
 */
function nextStep() {
  if (!S.repo || !S.status) return null;
  if (S.op) return { label: '先處理衝突', title: `${OP_NAME[S.op.kind] || '操作'}還沒完成：到「未提交的變更」處理`, run: () => selectWip(), cls: 'warn' };
  const n = stagedEntries().length || changeEntries().length;
  if (n) return { label: `Commit ${n} 個檔案`, title: '把修改存成一個 commit(寫一句這次改了什麼就好)', run: commitFromHeader, cls: 'primary', icon: 'check' };
  const remoteOk = !!S.fs?.cli || !!S.bridge; // 線上版(沒有 serve.py)不能推送
  if (!remoteOk || !S.head?.oid) return null;
  if (!hasRemote()) return { label: '發布到遠端…', title: '貼上遠端儲存庫的網址(例如 GitHub 上新建的空儲存庫),加上並推送', run: publish, cls: 'primary', icon: 'cloud' };
  const sy = S.sync;
  if (!sy) return { label: '同步', title: '抓取遠端的新 commit 合併進來,再把你的 commit 推上去', run: doSync };
  if (sy.detached) return { label: '同步', title: '目前不在任何分支上,不能同步', disabled: true };
  if (!sy.upstream || sy.gone) return { label: '推送到遠端', title: `把 ${sy.branch || branchLabel()} 推到遠端並建立對應的遠端分支`, run: doSync, cls: 'primary', icon: 'up' };
  if (sy.behind) return { label: `同步(遠端有 ${sy.behind} 個新 commit)`, title: `抓取 ${sy.upstream} 的新 commit 合併進來${sy.ahead ? `,再推送你的 ${sy.ahead} 個 commit` : ''}`, run: doSync, cls: 'primary' };
  if (sy.ahead) return { label: `推送 ${sy.ahead} 個 commit`, title: `推到 ${sy.upstream}(會先檢查遠端有沒有新的 commit)`, run: doSync, cls: 'primary', icon: 'up' };
  return { label: '已同步', title: `和 ${sy.upstream} 一樣。按一下檢查遠端有沒有新的 commit`, run: doSync, cls: 'synced', icon: 'check' };
}

function renderNext() {
  const st = nextStep();
  $('sync-group').hidden = !st;
  if (!st) return;
  const btn = $('btn-sync');
  btn.className = `sync-btn ${st.cls || ''}`;
  btn.disabled = !!st.disabled;
  btn.title = st.title;
  btn.setAttribute('aria-label', st.label);
  btn.querySelector('.sync-label').textContent = st.label;
  btn.querySelector('i[data-icon]').innerHTML = icon(st.icon || 'sync').innerHTML;
  S.next = st;
  // Fetch / Pull / Push 只在有遠端時才有意義
  $('btn-sync-more').hidden = !(S.fs?.cli || S.bridge) || !hasRemote();
}

/** 頂端的「Commit N 個檔案」:還沒寫訊息就先帶到訊息框 */
async function commitFromHeader() {
  if (S.view?.kind !== 'wip') await selectWip();
  if (!$('commit-msg').value.trim()) {
    $('commit-msg').focus();
    toast('寫一句這次改了什麼，再按一次(或 Ctrl+Enter)就會 commit。');
    return;
  }
  await doCommit();
}

/** 沒有遠端:貼上網址 → 加成 origin → 推送(不用回命令列打 git remote add) */
async function publish() {
  const ans = await askOp({
    title: '發布到遠端',
    body: '貼上遠端儲存庫的網址，例如在 GitHub / GitLab 上新建的空儲存庫。會把它加成 origin，再把目前的分支推上去。',
    input: { label: '遠端網址', placeholder: 'https://github.com/me/project.git' }, ok: '加上並推送',
  });
  if (!ans) return;
  const url = ans.input.trim();
  if (!url || url.startsWith('-') || /\s/.test(url)) { toast('請貼上遠端儲存庫的網址，例如 https://github.com/me/project.git', 'err'); return; }
  const sr = await syncer();
  if (!sr) return;
  const r = await busy('發布中…', async () => {
    await sr.addRemote('origin', url);
    await S.repo.loadConfig?.();
    return sr.push();
  });
  if (r) toast(`已發布：${branchLabel()} 推到了 ${r.upstream}。之後按頂端的按鈕就會同步。`, 'ok');
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1;
}

/** ▾:個別執行 Fetch / Pull / Push(進階) */
function syncMenu(at) {
  const sy = S.sync;
  openMenu(at, '同步', [
    { icon: 'cloud', label: 'Fetch(選擇分支)…', title: '從遠端抓最新的 commit,不改動你的分支', run: doFetch },
    { icon: 'down', label: 'Pull', title: '抓取並把遠端的更新合併進目前分支', disabled: !!sy && (!!sy.detached || !sy.upstream || !!sy.gone), run: doPull },
    { icon: 'up', label: 'Push', title: '把目前分支推到遠端', disabled: !!sy?.detached, run: doPush },
  ]);
}

/**
 * 同步 = 只抓 upstream 那個分支 → 落後就合併進來(分岔時問要合併還是 rebase)→ 領先就推上去。
 * 還沒有 upstream(新分支)或遠端分支被刪了:直接 Push,會建立 upstream。
 */
async function doSync() {
  const sr = await syncer();
  if (!sr) return;
  const done = async () => { await refresh(); S.opSeq = (S.opSeq || 0) + 1; };
  const info = await busy('同步中…', () => sr.syncInfo());
  if (!info) return done();
  if (info.detached) { toast('目前不在任何分支上，不能同步。先切換到一個分支。', 'err'); return done(); }
  if (!info.upstream || info.gone) return doPush();
  const t = await busy('同步中…', () => sr.fetchTarget());
  if (!t?.upstream) return doPush();
  if (!(await busy(`同步：抓取 ${info.upstream}…`, () => sr.fetch({ branches: [t.upstream] })))) return done();
  await refresh();
  let sy = S.sync;
  const got = sy?.behind || 0;
  if (got) {
    let mode = 'ff-only';
    if (sy.ahead) {
      const ans = await askOp({
        title: `同步：${branchLabel()} 和 ${sy.upstream} 分岔了`,
        body: `你有 ${sy.ahead} 個還沒推送的 commit，遠端有 ${sy.behind} 個新的 commit。會先把遠端的更新合併進來（產生一個 merge commit，有衝突會停下來讓你處理），再推上去。`,
        check: { label: '改用 rebase（把我的 commit 重新接在遠端後面，歷史一直線）', checked: false }, ok: '合併並同步',
      });
      if (!ans) return done();
      mode = ans.check ? 'rebase' : 'merge';
    }
    const r = await busy(`同步：合併 ${sy.upstream} 的 ${got} 個 commit…`, () => sr.pull({ mode }));
    if (!r) return done();
    const conflicts = r.paths || r.conflicts || [];
    if (r.type === 'conflict' || conflicts.length) {
      S.view = { kind: 'wip' }; S.sel = null;
      toast(`合併遠端更新時有 ${conflicts.length} 個檔案衝突，先停在這裡，還沒推送。\n在變更區點標 C 的檔案逐處選擇要哪一邊，完成後再按一次「同步」。`, 'err');
      return done();
    }
    await refresh();
    sy = S.sync;
  }
  let pushed = 0;
  if (sy?.ahead) {
    const n = sy.ahead;
    const p = await busy(`同步：推送 ${n} 個 commit…`, () => sr.push());
    if (!p) return done();
    pushed = p.ahead || n;
  }
  S.filter = null; S.view = got ? null : S.view;
  await done();
  const parts = [got && `拿到 ${got} 個新的 commit`, pushed && `推送了 ${pushed} 個 commit`].filter(Boolean);
  toast(parts.length ? `同步完成：${parts.join('，')}。` : `已經是最新的：${info.upstream} 沒有新的 commit，你也沒有要推送的 commit。`, parts.length ? 'ok' : '');
}

/** 進行到一半的操作:說明現在要做什麼,並提供中止 / 略過 */
function renderOpBanner() {
  const op = S.op, b = $('merge-banner');
  b.hidden = !op;
  if (!op) return;
  const n = S.status?.conflicts.length ?? 0;
  const left = n ? `還有 ${n} 個衝突：在變更區點標 C 的檔案，右邊可以逐處選擇要哪一邊。` : '衝突都解決了。';
  const subject = (op.message || '').split('\n')[0];
  const btn = (label, fn, title) => h('button', { class: 'small-btn', title, onclick: fn }, label);
  let text;
  const acts = [];
  if (op.kind === 'merge') {
    text = `合併進行中(${subject || op.heads.map((x) => x.slice(0, 7)).join(', ')})。${left}${n ? '全部解決後' : ''}按下面的「完成合併並 Commit」。`;
    acts.push(btn('放棄合併', abortOp, '回到合併開始前的樣子(= git merge --abort)'));
  } else if (op.kind === 'cherry-pick' || op.kind === 'revert') {
    text = `${op.kind === 'revert' ? 'Revert' : 'Cherry-pick'} 進行中(${op.oid.slice(0, 7)})。${left}${n ? '全部解決後' : ''}按下面的 Commit 完成。`;
    acts.push(btn(`放棄 ${op.kind}`, abortOp, `回到 ${op.kind} 開始前的樣子`));
  } else if (op.kind === 'rebase') {
    text = `Rebase 進行中：第 ${op.step} / ${op.total} 個 commit「${subject}」有衝突。${left}${n ? '解決後' : ''}按下面的「繼續 Rebase」。`;
    acts.push(btn('略過這個 commit', rebaseSkip, '不要這個 commit,繼續套用下一個'), btn('放棄 rebase', abortOp, '分支回到 rebase 開始前的樣子'));
  } else text = '命令列的 rebase / am 進行中，請在命令列完成或中止。';
  b.replaceChildren(icon('alert'), h('div', { class: 'banner-body' }, h('span', {}, text), acts.length > 0 && h('div', { class: 'banner-acts' }, acts)));
}

// ---------- 左上:分支。點一下 = 中間只看這個分支;勾選框 / Ctrl+點 = 多選一起看;點兩下 = 切換過去;右鍵 = 操作選單
// S.filter:null = 目前分支,'all' = 所有分支,陣列 = 勾選的那幾個分支(ref 全名)
function setFilter(f) {
  if (Array.isArray(f)) {
    f = [...new Set(f)];
    if (!f.length || (f.length === 1 && f[0] === curRef())) f = null;
  }
  S.filter = f; S.logLimit = 400;
  cancelSearch(); // 換了範圍:回到篩選已載入的 commit(搜尋字還在,可以再按 Enter)
  renderRefs();
  renderLog();
}

const REF_PAGE = 300, REF_MORE = 1000;
/** 換掉 el 的子元素(不用 replaceChildren(...arr):陣列很長時展開成參數會超過呼叫堆疊) */
function setChildren(el, kids) {
  const frag = document.createDocumentFragment();
  for (const k of kids) if (k !== null && k !== undefined && k !== false && k !== '') frag.append(k);
  el.replaceChildren(frag);
}

/** 目前在歷史裡看的分支(ref 全名);'all' 時回傳空集合 */
function shownRefs() {
  if (S.filter === 'all') return new Set();
  if (Array.isArray(S.filter)) return new Set(S.filter);
  return new Set([curRef()].filter(Boolean));
}

/** 勾選 / 取消勾選一個分支(和其他勾選的分支一起看) */
function toggleShown(name) {
  const set = shownRefs();
  if (set.has(name)) set.delete(name); else set.add(name);
  setFilter([...set]);
}

/** 切換分支時留在這個分支上的修改:「N 個修改」,切回來會自動放回 */
function parkedTag(r, isCur) {
  const p = r.type === 'branch' && !isCur && S.parked?.get(r.short);
  return p ? h('span', { class: 'parked', title: `切換分支時留在 ${r.short} 上的修改，切回 ${r.short} 會自動放回` }, `${p.count} 個修改`) : null;
}

function renderRefs() {
  const cur = S.head.detached ? null : S.head.branch;
  const active = shownRefs();
  // 左鍵只決定中間看哪些分支:點一下 = 只看它;勾選框或 Ctrl / ⌘ + 點 = 加進來一起看
  // 合併、rebase、切換、刪除…這些操作放在右鍵(或 ⋯ 按鈕、鍵盤的選單鍵 / Shift+F10)
  const refItem = (r, iconName) => {
    const isCur = r.type === 'branch' && r.short === cur;
    const on = active.has(r.name);
    const box = h('span', {
      class: 'ref-check', role: 'checkbox', 'aria-checked': String(on),
      title: on ? '取消勾選：不在歷史裡顯示這個分支' : '勾選：和其他勾選的分支一起顯示',
    }, on && icon('check'));
    box.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); toggleShown(r.name); });
    box.addEventListener('dblclick', (e) => e.stopPropagation());
    const more = h('button', { class: 'more', type: 'button', tabIndex: -1, title: '操作選單(也可以按右鍵)', 'aria-label': `${r.short} 的操作選單` }, icon('more'));
    more.addEventListener('click', (e) => { e.stopPropagation(); refMenu(r, anchorOf(more)); });
    const li = h('li', {
      class: [isCur && 'current', on && 'active'].filter(Boolean).join(' '),
      'data-ref': r.name, 'aria-haspopup': 'menu',
      title: `${r.short}(${r.oid.slice(0, 7)})\n點一下：只看它的 commit\n勾選框或 Ctrl+點：和其他分支一起看${r.type === 'branch' && !isCur ? '\n點兩下：切換到這個分支' : ''}\n右鍵：合併、rebase、開分支…`,
      ondblclick: () => { closeMenu(); if (r.type === 'branch' && !isCur) checkout(r.short); },
    }, box, h('span', { class: 'ref-icon' }, icon(iconName)), h('span', { class: 'name' }, r.short),
    isCur && h('span', { class: 'here' }, '目前'), parkedTag(r, isCur), more);
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); refMenu(r, { x: e.clientX, y: e.clientY }); });
    li.addEventListener('keydown', (e) => {
      if (e.target === li && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) { e.preventDefault(); refMenu(r, anchorOf(li)); }
    });
    li.addEventListener('click', (e) => { if (e.ctrlKey || e.metaKey) { e.stopImmediatePropagation(); closeMenu(); toggleShown(r.name); } });
    return clickable(li, () => { closeMenu(); setFilter(isCur ? null : [r.name]); });
  };
  const all = clickable(h('li', { class: S.filter === 'all' ? 'active' : '', title: '顯示所有分支的 commit' },
    h('span', { class: 'ref-icon' }, icon('history')), h('span', { class: 'name all' }, '所有分支')), () => setFilter('all'));
  // 分支 / tag 很多時(Gitea 上幾萬個)只先畫一部分:全部畫會讓 DOM 很重,
  // 而且不能用 replaceChildren(...很長的陣列),展開成參數會超過呼叫堆疊(Maximum call stack size exceeded)
  const fill = (listId, refs, iconName, head = []) => {
    const n = S.refShow?.[listId] || REF_PAGE;
    const shown = refs.slice(0, n);
    const must = refs.filter((r) => (r.type === 'branch' && r.short === cur) || active.has(r.name));
    for (const r of must) if (!shown.includes(r)) shown.unshift(r);
    const kids = [...head, ...shown.map((r) => refItem(r, iconName))];
    if (refs.length > n) {
      kids.push(clickable(h('li', { class: 'more-refs', title: '分支很多時先只列出一部分' },
        h('span', { class: 'name' }, `再顯示 ${Math.min(REF_MORE, refs.length - n).toLocaleString()} 個(還有 ${(refs.length - n).toLocaleString()} 個沒列出)`)),
      () => { S.refShow = { ...S.refShow, [listId]: n + REF_MORE }; renderRefs(); }));
    }
    setChildren($(listId), kids);
  };
  const branchRefs = S.refs.filter((r) => r.type === 'branch');
  fill('branches', branchRefs, 'branch', [all]);
  $('refs-summary').textContent = `${branchRefs.length}`;
  const group = (type, listId, countId, detailsId, iconName) => {
    const refs = S.refs.filter((r) => r.type === type);
    $(countId).textContent = refs.length ? refs.length.toLocaleString() : '';
    $(detailsId).hidden = !refs.length;
    fill(listId, refs, iconName);
    if (refs.some((r) => active.has(r.name))) $(detailsId).open = true;
  };
  group('remote', 'remotes', 'n-remotes', 'grp-remotes', 'cloud');
  group('tag', 'tags', 'n-tags', 'grp-tags', 'tag');
  // stash:點一下只看內容;套用 / 刪除放在右鍵(或 ⋯ 按鈕、選單鍵 / Shift+F10),和分支一樣
  const st = S.stashes;
  $('n-stash').textContent = st.length || '';
  $('grp-stash').hidden = !st.length;
  if (st.length > (S.stashCount ?? st.length)) $('grp-stash').open = true; // 剛 stash 完:展開讓使用者看到它在哪
  S.stashCount = st.length;
  setChildren($('stashes'), st.map((s) => {
    const li = h('li', {
      class: S.view?.kind === 'commit' && S.view.oid === s.oid ? 'active' : '', 'data-stash': s.index, 'aria-haspopup': 'menu',
      title: `${s.name}\n${s.message}\n點一下：看內容\n右鍵：套用 / 刪除`,
    });
    const more = h('button', { class: 'more', type: 'button', tabIndex: -1, title: '套用 / 刪除(也可以按右鍵)', 'aria-label': `${s.name} 的操作選單` }, icon('more'));
    more.addEventListener('click', (e) => { e.stopPropagation(); stashMenu(s, anchorOf(more)); });
    li.append(h('span', { class: 'ref-icon' }, icon('archive')), h('span', { class: 'name stash-name' }, stashText(s)), more);
    li.addEventListener('contextmenu', (e) => { e.preventDefault(); stashMenu(s, { x: e.clientX, y: e.clientY }); });
    li.addEventListener('keydown', (e) => {
      if (e.target === li && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) { e.preventDefault(); stashMenu(s, anchorOf(li)); }
    });
    return clickable(li, () => { closeMenu(); selectCommit(s.oid); });
  }));
}

/** "WIP on main: abc1234 訊息" → "main · abc1234 訊息";"On main: 說明" → "說明" */
function stashText(s) {
  const named = s.message.match(/^On [^:]*: (.*)$/);
  if (named) return named[1];
  const wip = s.message.match(/^WIP on ([^:]*): (.*)$/);
  return wip ? `未命名 · ${wip[1]} ${wip[2]}` : s.message;
}

/** 路徑拆成「淡色資料夾 + 檔名」,長路徑時資料夾先被截斷,檔名保持可見 */
function pathEl(path, nameOnly = false) {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  const i = trimmed.lastIndexOf('/');
  const dir = i < 0 || nameOnly ? '' : trimmed.slice(0, i + 1);
  const file = trimmed.slice(i + 1) + (path.endsWith('/') ? '/' : '');
  return h('span', { class: 'path', title: path }, h('bdi', {}, dir && h('span', { class: 'dir' }, dir), h('span', { class: 'file' }, file)));
}

const STATUS_NAME = { A: '新增', M: '修改', D: '刪除', U: '新檔案(未追蹤)', C: '衝突' };
const stBadge = (st) => h('span', { class: `st st-${st}`, title: STATUS_NAME[st] || st, 'aria-label': STATUS_NAME[st] || st }, st);

// ---------- 未提交的變更:分成「已暫存」與「變更」兩區(和 git / VS Code 一樣)
// 同一個檔案部分暫存時,兩區都會出現;選取用 area + path 區分
const selKey = (area, path) => `${area}\u0000${path}`;

/** 已暫存區:HEAD → index */
function stagedEntries() {
  return S.status.staged.map((x) => ({ area: 'staged', path: x.path, st: x.status, oldOid: x.oldOid, newOid: x.newOid }));
}
/** 變更區:index → 工作目錄;衝突排最前面,新檔案標 U */
function changeEntries() {
  const out = S.status.conflicts.map((p) => ({ area: 'changes', path: p, st: 'C' }));
  for (const x of S.status.unstaged) out.push({ area: 'changes', path: x.path, st: x.status, oldOid: x.oldOid });
  for (const p of S.status.untracked) out.push({ area: 'changes', path: p, st: 'U' });
  return out.sort((a, b) => (b.st === 'C') - (a.st === 'C') || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
const wipCount = () => new Set([...S.status.staged, ...S.status.unstaged].map((x) => x.path).concat(S.status.untracked, S.status.conflicts)).size;

/** 只有工作目錄的兩區能暫存/取消暫存;舊 commit 的檔案是唯讀的 */
const stageOne = async (e) => {
  if (e.area === 'staged') return actFiles([e.path], () => S.repo.unstage([e.path]));
  if (e.area === 'changes') {
    if (!(await confirmNoMarkers([e.path]))) return;
    return actFiles([e.path], () => S.repo.stage([e.path]));
  }
};

/** 衝突檔裡還有 <<<<<<< 標記就暫存,會把標記一起 commit 進去;先問一下 */
async function confirmNoMarkers(paths) {
  const conflicted = paths.filter((p) => S.status.conflicts.includes(p));
  const bad = [];
  for (const p of conflicted) {
    const raw = await S.fs.read(p);
    if (raw && hasMarkers(new TextDecoder().decode(raw))) bad.push(p);
  }
  if (!bad.length) return true;
  return confirmDanger('檔案裡還有衝突標記', `下面的檔案裡還有 <<<<<<< 衝突標記：\n${bad.join('\n')}\n\n標記為已解決的話，這些標記會一起被 commit。點衝突檔可以在右邊逐處選擇要哪一邊。`, '仍要標記為已解決');
}

const AREA_TITLE = { staged: '已暫存:下次 commit 會包含', changes: '還沒暫存', commit: '這個 commit 改過的檔案(唯讀)' };

function fileLi(e, depth = null) {
  const acts = [];
  if (e.area === 'staged') {
    if (e.st === 'M' || e.st === 'D') acts.push(iconBtn('undo', '捨棄修改(暫存區和檔案都還原成上一個 commit 的內容)', () => discardStaged(e.path), 'danger'));
    acts.push(iconBtn('minus', '取消暫存', () => stageOne(e)));
  } else if (e.area === 'changes') {
    if (e.st === 'M' || e.st === 'D') acts.push(iconBtn('undo', '捨棄修改(還原成已暫存的內容)', () => discard(e.path), 'danger'));
    if (e.st === 'U' && !e.path.endsWith('/')) acts.push(iconBtn('trash', '刪除這個新檔案', () => deleteNewFile(e.path), 'danger'));
    acts.push(iconBtn('plus', '暫存', () => stageOne(e)));
  }
  const tree = depth !== null;
  const li = h('li', { 'data-path': e.path, 'data-area': e.area, title: tree ? `${e.path}\n${AREA_TITLE[e.area]}` : AREA_TITLE[e.area], class: tree ? 'tree' : null, style: tree ? `--d:${depth}` : null },
    stBadge(e.st), pathEl(e.path, tree), acts.length > 0 && h('span', { class: 'acts' }, acts));
  // 點兩下 = 暫存 / 取消暫存(和 Sourcetree 一樣);舊 commit 的檔案不會有反應
  li.addEventListener('dblclick', (ev) => { if (!ev.target.closest('button')) stageOne(e); });
  return clickable(li, () => selectFile(e.area, e.path));
}

// 檔案很多時(幾千個)先列 FILE_PAGE 個,避免 DOM 太重;底下可以「再顯示」一批或「全部列出」
// 已經展開的數量記在 S.fileShow[cls](同一個畫面重畫時保留,換看別的 commit / stash 時重設)
const FILE_PAGE = 2000, FILE_MORE = 2000;
// ---------- 平鋪 / 樹狀、篩選(未暫存、已暫存、commit 和 stash 的檔案清單共用)
const TREE_KEY = 'webgit.fileTree';
let fileTree = (() => { try { return localStorage.getItem(TREE_KEY) === 'tree'; } catch { return false; } })();
const dirOpen = new Map(); // `${cls}\0${資料夾}` → 有沒有展開;沒記過的照預設(檔案很多時收合)
const fileQuery = () => $('file-filter').value.trim();
const matchFiles = (entries) => {
  const q = fileQuery().toLowerCase();
  return q ? entries.filter((e) => e.path.toLowerCase().includes(q)) : entries;
};

function buildTree(entries) {
  const root = { name: '', path: '', dirs: new Map(), files: [] };
  for (const e of entries) {
    const parts = (e.path.endsWith('/') ? e.path.slice(0, -1) : e.path).split('/');
    parts.pop();
    let d = root;
    for (const part of parts) {
      if (!d.dirs.has(part)) d.dirs.set(part, { name: `${part}/`, path: `${d.path}${part}/`, dirs: new Map(), files: [] });
      d = d.dirs.get(part);
    }
    d.files.push(e);
  }
  return root;
}
/** 只有一個子資料夾、沒有檔案的資料夾併成一行(src/components/) */
function compactDir(d) {
  while (d.dirs.size === 1 && !d.files.length) {
    const [c] = d.dirs.values();
    d = { ...c, name: d.name + c.name };
  }
  return d;
}
const dirFiles = (d, out = []) => { out.push(...d.files); d.dirs.forEach((c) => dirFiles(c, out)); return out; };

function treeRows(ul, entries, cls, filtering) {
  const big = entries.length > FILE_PAGE;
  const walk = (d, depth) => {
    for (const c of [...d.dirs.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const node = compactDir(c);
      const open = filtering || (dirOpen.get(`${cls}\0${node.path}`) ?? !big);
      ul.append(dirLi(node, depth, open, cls));
      if (open) walk(node, depth + 1);
    }
    for (const e of d.files) ul.append(fileLi(e, depth));
  };
  walk(buildTree(entries), 0);
}

/** 資料夾那一行:點了收合 / 展開;右邊可以整個資料夾暫存、取消暫存、還原 */
function dirLi(node, depth, open, cls) {
  const files = dirFiles(node);
  const area = files[0].area;
  const acts = [];
  const real = files.filter((e) => !e.path.endsWith('/')); // 巢狀 repo 不能暫存或還原
  if (area === 'staged') {
    const disc = real.filter((e) => e.st === 'M' || e.st === 'D');
    if (disc.length) acts.push(iconBtn('undo', `捨棄 ${node.path} 裡 ${disc.length} 個檔案的修改(暫存區和檔案都還原成上一個 commit 的內容)`, () => discardDir(node.path, disc, 'staged'), 'danger'));
    if (real.length) acts.push(iconBtn('minus', `取消暫存 ${node.path} 的 ${real.length} 個檔案`, () => stageDir(node.path, real, 'staged')));
  } else if (area === 'changes') {
    const disc = real.filter((e) => e.st === 'M' || e.st === 'D' || e.st === 'U');
    if (disc.length) acts.push(iconBtn('undo', `還原 ${node.path} 的 ${disc.length} 個檔案(修改還原成已暫存的內容，新檔案刪掉)`, () => discardDir(node.path, disc, 'changes'), 'danger'));
    if (real.length) acts.push(iconBtn('plus', `暫存 ${node.path} 的 ${real.length} 個檔案`, () => stageDir(node.path, real, 'changes')));
  }
  const li = h('li', { class: 'dir', 'data-dir': node.path, 'data-area': area, 'data-cls': cls, 'aria-expanded': String(open), style: `--d:${depth}`, title: `${node.path}(${files.length} 個改動)` },
    h('span', { class: 'twisty' }, icon('chevron')),
    h('span', { class: 'dname' }, h('bdi', {}, node.name)),
    h('span', { class: 'n', 'aria-label': `${files.length} 個改動` }, files.length),
    acts.length > 0 && h('span', { class: 'acts' }, acts));
  // 資料夾上按空白鍵:整個暫存 / 取消暫存(點一下是收合,所以不用點兩下)
  li.stageAll = real.length && area !== 'commit' ? () => stageDir(node.path, real, area) : null;
  li.tabIndex = 0;
  li.addEventListener('click', (ev) => { if (!ev.target.closest('button')) toggleDir(cls, node.path, !open); });
  li.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target === li) { ev.preventDefault(); toggleDir(cls, node.path, !open); } });
  return li;
}

function toggleDir(cls, path, open) {
  if (fileQuery()) return; // 篩選時資料夾都展開
  dirOpen.set(`${cls}\0${path}`, open);
  redrawFiles();
  [...$('files').querySelectorAll('li.dir')].find((x) => x.dataset.cls === cls && x.dataset.dir === path)?.focus();
}

/** 只重畫檔案清單(篩選、切換平鋪 / 樹狀、收合資料夾):不重讀 commit、不重算 diff */
function redrawFiles() {
  if (!S.drawFiles) return;
  const box = $('files');
  const top = box.scrollTop;
  box.replaceChildren(S.drawFiles());
  box.scrollTop = top;
  markSelectedFile();
}

function setFileTree(on) {
  fileTree = on;
  try { localStorage.setItem(TREE_KEY, on ? 'tree' : 'flat'); } catch { /* 無痕模式 */ }
  renderFilesBar();
  redrawFiles();
}

function renderFilesBar(show = !$('files-bar').hidden) {
  $('files-bar').hidden = !show;
  $('mode-flat').classList.toggle('on', !fileTree);
  $('mode-tree').classList.toggle('on', fileTree);
  $('mode-flat').setAttribute('aria-pressed', String(!fileTree));
  $('mode-tree').setAttribute('aria-pressed', String(fileTree));
}

/** 整個資料夾暫存 / 取消暫存:記進操作紀錄,可以用頂端「復原」退回 */
async function stageDir(dir, files, area) {
  const paths = files.map((e) => e.path);
  const what = dir ? `${dir} 的 ${paths.length} 個檔案` : `符合篩選的 ${paths.length} 個檔案`;
  if (area === 'staged') return actFiles(paths, undoable(`取消暫存 ${what}`, { paths }, () => S.repo.unstage(paths).then(() => true)), `已取消暫存 ${what}`);
  if (!(await confirmNoMarkers(paths))) return;
  return actFiles(paths, undoable(`暫存 ${what}`, { paths }, () => S.repo.stage(paths).then(() => true)), `已暫存 ${what}`);
}

/** 整個資料夾還原:修改還原(已暫存的連暫存區一起),新檔案刪掉;可以復原 */
async function discardDir(dir, files, area) {
  const paths = files.map((e) => e.path);
  const added = files.filter((e) => e.st === 'U').map((e) => e.path);
  const tracked = files.filter((e) => e.st !== 'U').map((e) => e.path);
  const what = `${dir} 的 ${paths.length} 個檔案`;
  if (!S.undo && !(await confirmDanger(`還原 ${what}？`, `${area === 'staged' ? '暫存區和檔案都會還原成上一個 commit 的內容' : '修改會還原成上次暫存的內容'}${added.length ? `，${added.length} 個新檔案會被刪掉` : ''}。這個動作無法復原。`, '還原'))) return;
  await actFiles(paths, undoable(`還原 ${what}`, { paths, extra: added }, async () => {
    if (area === 'staged') await S.repo.unstage(tracked);
    if (tracked.length) await S.repo.discard(tracked);
    for (const p of added) await S.fs.remove(p);
    return true;
  }), `已還原 ${what}`);
}

function fileList(all, emptyText, cls) {
  const ul = h('ul', { class: 'files' });
  if (!all.length) { ul.append(h('li', { class: 'empty' }, emptyText)); return ul; }
  const entries = matchFiles(all);
  if (!entries.length) { ul.append(h('li', { class: 'empty' }, `沒有符合「${fileQuery()}」的檔案`)); return ul; }
  if (fileTree) { treeRows(ul, entries, cls, !!fileQuery()); return ul; }
  S.fileShow ??= {};
  let shown = 0;
  const add = (n) => {
    ul.querySelector(':scope > li.more-files')?.remove();
    const end = Math.min(entries.length, shown + n);
    const frag = document.createDocumentFragment();
    for (let i = shown; i < end; i++) frag.append(fileLi(entries[i]));
    ul.append(frag);
    shown = end;
    S.fileShow[cls] = Math.max(shown, FILE_PAGE);
    const rest = entries.length - shown;
    if (rest <= 0) return;
    const btn = (label, k, title) => h('button', { class: 'small-btn', type: 'button', title, onclick: (e) => {
      e.stopPropagation();
      add(k);
      if (S.sel) ul.querySelectorAll('li[data-path]').forEach((li) => li.classList.toggle('sel', li.dataset.area === S.sel.area && li.dataset.path === S.sel.path));
    } }, label);
    ul.append(h('li', { class: 'more-files' },
      h('span', { class: 'more-files-text' }, `還有 ${rest.toLocaleString()} 個檔案沒有列出`),
      btn(`再顯示 ${Math.min(FILE_MORE, rest).toLocaleString()} 個`, FILE_MORE, '多列一批'),
      rest > FILE_MORE && btn('全部列出', Infinity, '一次列出全部(檔案很多時會慢一點)')));
  };
  add(S.fileShow[cls] || FILE_PAGE);
  return ul;
}

/** action(要做的檔案):篩選時只對符合的檔案做,按鈕文字也跟著說 */
function fileSection(title, entries, actionLabel, action, emptyText, cls, filteredLabel) {
  const shown = matchFiles(entries);
  const filtering = shown.length !== entries.length;
  return h('section', { class: `fsec ${cls}` },
    h('div', { class: 'fsec-head' },
      h('h3', {}, title, h('span', { class: 'n', title: filtering ? `符合篩選的 ${shown.length} 個 / 共 ${entries.length} 個` : null }, filtering ? `${shown.length} / ${entries.length}` : entries.length || '')),
      shown.length > 0 && action && h('button', { class: 'ghost small-btn', onclick: () => action(shown) }, filtering ? filteredLabel(shown.length) : actionLabel)),
    fileList(entries, emptyText, cls));
}

/** 沒有修改時,變更區直接寫出下一步(和頂端按鈕一致) */
function cleanHint() {
  if (!S.head.oid) return '還沒有任何檔案。把檔案放進這個資料夾，就會出現在這裡，再按頂端的按鈕存成第一個 commit。';
  const st = nextStep();
  const sy = S.sync;
  if (!st) return '沒有修改，工作區是乾淨的。';
  if (st.run === publish) return '沒有修改。下一步是發布：按頂端的「發布到遠端…」，貼上遠端網址就能推上去。';
  if (sy && !sy.detached && sy.upstream && !sy.gone && sy.behind) return `沒有修改。遠端有 ${sy.behind} 個新的 commit，下一步是按頂端的「同步」拿進來。`;
  if (sy && !sy.detached && (!sy.upstream || sy.gone)) return `沒有修改。下一步是推送：${branchLabel()} 還沒推到遠端，按頂端的「推送到遠端」。`;
  if (sy?.ahead) return `沒有修改。下一步是推送：你有 ${sy.ahead} 個 commit 還沒推上去，按頂端的「推送 ${sy.ahead} 個 commit」。`;
  if (sy) return '沒有修改，也和遠端同步好了。';
  return '沒有修改，工作區是乾淨的。';
}

function renderWipPane() {
  const staged = stagedEntries(), changes = changeEntries();
  const canStash = wipCount() > 0 && !S.op && !!S.head.oid;
  $('sel-head').hidden = false;
  $('sel-head').replaceChildren(
    h('div', { class: 'sel-title-row' },
      h('div', { class: 'sel-title' }, '未提交的變更'),
      canStash && h('button', { id: 'btn-stash', class: 'ghost small-btn', title: '把修改先收起來，工作目錄回到乾淨狀態(git stash)', onclick: doStash }, icon('archive'), 'Stash')),
    h('div', { class: 'sel-sub' }, S.head.oid ? `commit 後會接在 ${branchLabel()}(${S.head.oid.slice(0, 7)})之後` : '這會是第一個 commit'));
  $('commit-form').hidden = false;
  autoGrow(); // 合併訊息是在表單隱藏時填進去的,顯示後要重新量高度
  const clean = !staged.length && !changes.length;
  S.drawFiles = () => (clean
    ? h('p', { class: 'files-empty' }, cleanHint())
    : h('div', {},
      // 沒有暫存任何檔案時不顯示「已暫存」區:不用先懂「暫存」,直接按「全部暫存並 Commit」就好
      staged.length > 0 && fileSection('已暫存', staged, '全部取消暫存', (list) => {
        const ps = list.map((x) => x.path);
        if (list.length === staged.length) actFiles(ps, () => S.repo.unstage(ps));
        else stageDir(null, list, 'staged');
      }, '', 'staged', (k) => `取消暫存這 ${k} 個`),
      fileSection('變更', changes, '全部暫存', async (list) => {
        const paths = list.filter((x) => !x.path.endsWith('/')).map((x) => x.path);
        if (list.length !== changes.length) return stageDir(null, list.filter((x) => !x.path.endsWith('/')), 'changes');
        if (await confirmNoMarkers(paths)) actFiles(paths, () => S.repo.stage(paths));
      }, '沒有其他修改。', 'changes', (k) => `暫存這 ${k} 個`)));
  renderFilesBar(!clean);
  $('files').replaceChildren(S.drawFiles());

  const n = staged.length;
  const op = S.op;
  const who = S.repo.identity();
  let can, label, title = `commit 到 ${branchLabel()}，作者 ${who.name} <${who.email}>(可以在設定更改)`;
  if (op?.kind === 'rebase') {
    can = !S.status.conflicts.length;
    label = `繼續 Rebase(${op.step} / ${op.total})`;
    title = can ? '用下面的訊息 commit 這個解好的 commit，再接著套用剩下的' : '先解決所有衝突並暫存';
  } else if (op?.kind === 'merge') { can = true; label = '完成合併並 Commit'; }
  else if (op?.kind === 'cherry-pick' || op?.kind === 'revert') { can = n > 0; label = `完成 ${op.kind} 並 Commit`; }
  else if (n) { can = op?.kind !== 'cli'; label = `Commit ${n} 個已暫存的檔案`; }
  else if (changes.length) {
    // 沒有暫存任何檔案:一鍵把「變更」區全部暫存再 commit(不用先按「全部暫存」)
    S.commitAll = changes.map((x) => x.path);
    can = op?.kind !== 'cli';
    label = `全部暫存並 Commit(${changes.length} 個檔案)`;
    title = `把「變更」區的 ${changes.length} 個檔案(含新檔案)全部暫存後 commit 到 ${branchLabel()}，作者 ${who.name} <${who.email}>`;
  } else { can = false; label = '沒有要 commit 的修改'; }
  if (op || n || !changes.length) S.commitAll = null;
  $('btn-commit').disabled = !can;
  $('commit-label').textContent = label;
  $('btn-commit').title = title;
  return [...staged, ...changes];
}

async function renderCommitPane(oid) {
  const repo = S.repo;
  const c = await repo.readCommit(oid);
  const stash = S.stashes.find((s) => s.oid === oid);
  let changes = await repo.commitChanges(oid);
  // stash 的未追蹤新檔案存在第 3 個 parent 裡,也列出來(標 U)
  if (stash && c.parents[2]) {
    const u = await repo.flattenTree((await repo.readCommit(c.parents[2])).tree);
    changes = [...changes, ...[...u].map(([path, f]) => ({ path, status: 'U', newOid: f.oid }))].sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  S.commitChanges = changes;
  const [title, ...rest] = c.message.split('\n');
  const body = rest.join('\n').trim();
  $('commit-form').hidden = true;
  const empty = c.parents.length > 1 ? '這是 merge commit，相對於第一個 parent 沒有檔案變更。' : '這個 commit 沒有檔案變更。';
  if (!stash) {
    // 一般的 commit:標題、作者、hash 和操作按鈕都已經在中間的歷史裡(點了會往下展開),左欄只列檔案
    $('sel-head').hidden = true;
    $('sel-head').replaceChildren();
    S.drawFiles = () => fileSection('改過的檔案', changes.map((ch) => ({ area: 'commit', path: ch.path, st: ch.status })), null, null, empty, 'commit');
    renderFilesBar(changes.length > 0);
    $('files').replaceChildren(S.drawFiles());
    return changes.map((ch) => ({ area: 'commit', path: ch.path }));
  }
  // stash 不在中間的歷史裡:說明和「套用 / 刪除」放在左上
  $('sel-head').hidden = false;
  $('sel-head').replaceChildren(
    stash ? h('div', { class: 'sel-kicker' }, icon('archive'), `${stash.name} · 收起來的修改`) : '',
    h('div', { class: 'sel-title', title: c.message }, stash ? stashText(stash) : title),
    body && h('div', { class: 'sel-body' }, body),
    h('div', { class: 'sel-sub' },
      h('span', { title: c.author.email }, c.author.name),
      h('span', { title: new Date(c.author.time * 1000).toLocaleString() }, relTime(c.author.time)),
      h('span', { class: 'mono', title: c.oid }, c.oid.slice(0, 7)),
      c.parents.length > 1 && !stash && h('span', {}, 'merge')),
    h('div', { class: 'sel-actions' }, stash
      ? [h('button', { class: 'small-btn', title: '套用並刪除這個 stash(pop)', onclick: () => doStashApply(stash, true) }, icon('unarchive'), '套用並刪除'),
        h('button', { class: 'small-btn danger', title: '刪除這個 stash', onclick: () => doStashDrop(stash) }, icon('trash'), '刪除')]
      : commitActions(c).map((a) => h('button', { class: 'small-btn', title: a.title || a.label, disabled: a.disabled, onclick: a.run }, icon(a.icon), a.short || a.label))));
  S.drawFiles = () => fileList(changes.map((ch) => ({ area: 'commit', path: ch.path, st: ch.status })), empty, 'stash');
  renderFilesBar(changes.length > 0);
  $('files').replaceChildren(S.drawFiles());
  return changes.map((ch) => ({ area: 'commit', path: ch.path }));
}

/** 依目前選取(未提交的變更 / 某個 commit)更新左下的檔案與右邊的 diff */
async function renderSelection() {
  const showKey = S.view?.kind === 'commit' ? S.view.oid : 'wip'; // 換看別的 commit / stash:檔案清單回到只列前 FILE_PAGE 個
  if (S.fileShowKey !== showKey) { S.fileShow = {}; S.fileShowKey = showKey; }
  $('wip-row').classList.toggle('sel', S.view.kind === 'wip');
  document.querySelectorAll('#log .row').forEach((r) => r.classList.toggle('sel', S.view.kind === 'commit' && r.dataset.oid === S.view.oid));
  document.querySelectorAll('#stashes li').forEach((li) => li.classList.toggle('active', S.view.kind === 'commit' && S.stashes[li.dataset.stash]?.oid === S.view.oid));
  let files;
  if (S.view.kind === 'commit') {
    try { files = await renderCommitPane(S.view.oid); } catch { S.view = { kind: 'wip' }; files = renderWipPane(); }
  } else files = renderWipPane();
  applyHeadSize();
  placeDetail();
  // 保留原本選的檔案;它換區了(例如剛暫存)就跟過去;都不在才選第一個
  const has = (a, p) => files.some((f) => f.area === a && f.path === p);
  // 逐行還原到和舊版一樣的檔案不在清單裡了,但 diff 留著(可以再恢復)
  if (!S.sel || !(has(S.sel.area, S.sel.path) || (S.view.kind === 'wip' && lineRv.has(rvKey(S.sel.area, S.sel.path))))) {
    const moved = S.sel && files.find((f) => f.path === S.sel.path);
    S.sel = moved ? { area: moved.area, path: moved.path } : files[0] ? { area: files[0].area, path: files[0].path } : null;
  }
  markSelectedFile();
  await showSelectedDiff();
}

function markSelectedFile() {
  $('files').querySelectorAll('li[data-path]').forEach((li) => li.classList.toggle('sel', !!S.sel && li.dataset.area === S.sel.area && li.dataset.path === S.sel.path));
}

async function selectFile(area, path) {
  S.sel = { area, path };
  markSelectedFile();
  await busy('計算差異…', showSelectedDiff);
}

async function selectWip() {
  S.view = { kind: 'wip' };
  await busy('讀取…', renderSelection);
}

/** 點 commit:選取並在歷史裡往下展開它的完整說明;再點一次同一個 = 收合 */
async function selectCommit(oid, { keepDetail = false } = {}) {
  if (S.view?.kind === 'commit' && S.view.oid === oid) {
    if (keepDetail) return;
    S.detailOpen = !S.detailOpen;
    placeDetail();
    return;
  }
  S.view = { kind: 'commit', oid };
  if (!keepDetail) S.detailOpen = true;
  await busy('讀取 commit…', async () => { await shrinkCore(); await renderSelection(); });
}

/**
 * 歷史清單用鍵盤移動:↑ ↓ 換 commit(右邊的檔案與 diff 跟著換),Home / End 到第一 / 最後一筆;
 * Enter / 空白鍵展開或收合說明(clickable 處理)。按住方向鍵時游標先走,停下來才讀 commit。
 */
let keySelTimer;
function moveInHistory(e) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
  const cur = e.target.closest('.row[data-oid], #wip-row');
  if (!cur || e.target !== cur) return;
  const rows = [...document.querySelectorAll('#wip-row:not([hidden]), #log .row[data-oid]')];
  const i = rows.indexOf(cur);
  const j = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : i + (e.key === 'ArrowDown' ? 1 : -1);
  const next = rows[Math.max(0, Math.min(rows.length - 1, j))];
  e.preventDefault();
  if (!next || next === cur) return;
  next.focus({ preventScroll: true });
  next.scrollIntoView({ block: 'nearest' });
  clearTimeout(keySelTimer);
  keySelTimer = setTimeout(() => {
    if (document.activeElement !== next) return;
    if (next.id === 'wip-row') selectWip(); else selectCommit(next.dataset.oid, { keepDetail: true });
  }, 120);
}

// ---------- diff:同一份 WASM 結果,可切換「並排(左舊右新)」與「單欄」兩種顯示
let diffMode = (() => { try { return localStorage.getItem('webgit.diffMode') || 'split'; } catch { return 'split'; } })();
let currentDiffs = [];   // [{path, st, d}]
let currentNote = null;
const MAX_DIFF_LINES = 3000;

/** 把 hunk 的行分成「前後文」與「變更區塊(連續的刪除 + 連續的新增)」 */
function diffBlocks(lines) {
  const out = [];
  let dels = [], adds = [];
  const flush = () => { if (dels.length || adds.length) out.push({ dels, adds }); dels = []; adds = []; };
  for (const ln of lines) {
    if (ln[0] === ' ') { flush(); out.push({ ctx: ln }); }
    else if (ln[0] === '-') { if (adds.length) flush(); dels.push(ln); }
    else adds.push(ln);
  }
  flush();
  return out;
}

/** 行內差異:去掉共同的開頭與結尾,中間就是實際被改的字 */
function inlineParts(oldText, newText) {
  let p = 0;
  const max = Math.min(oldText.length, newText.length);
  while (p < max && oldText[p] === newText[p]) p++;
  let s = 0;
  while (s < max - p && oldText[oldText.length - 1 - s] === newText[newText.length - 1 - s]) s++;
  // 幾乎整行都不同時,標整行只是雜訊,乾脆不標
  if (p + s < Math.min(oldText.length, newText.length) * 0.25 && p + s < 3) return null;
  const cut = (t) => [t.slice(0, p), t.slice(p, t.length - s), t.slice(t.length - s)];
  return [cut(oldText), cut(newText)];
}

function textCell(text, parts, cls) {
  if (!parts || !parts[1]) return h('td', { class: 't' }, text);
  return h('td', { class: 't' }, parts[0], h('mark', { class: cls }, parts[1]), parts[2]);
}

/** 這一行的代號(逐行還原用):刪除的行 'o' + 舊行號,新增的行 'n' + 新行號 */
const lineId = (ln) => (ln[0] === '-' ? 'o' + ln[2] : ln[0] === '+' ? 'n' + ln[3] : null);

/** 可以逐行還原時,每一行最前面的按鈕格;ids = 這一列包含的行(並排時一列可能有刪除和新增各一行) */
function actCell(f, ids) {
  if (!f.rv) return null;
  if (!ids.length) return h('td', { class: 'act' });
  const done = ids.every((id) => f.rv.set.has(id));
  const tip = done ? '恢復成新的(Shift 點選或拖曳行號可以選好幾行)' : '還原成舊的(Shift 點選或拖曳行號可以選好幾行)';
  return h('td', { class: 'act' }, h('button', { class: 'lr-btn', type: 'button', 'aria-label': done ? '恢復這一行' : '還原這一行', title: tip }, icon(done ? 'redo' : 'undo')));
}
/** 一列的屬性:可以還原的列標上它包含的行,已經還原的加 rv */
function rowAttrs(f, cls, ids) {
  if (!f.rv || !ids.length) return { class: cls };
  const done = ids.every((id) => f.rv.set.has(id));
  return { class: `${cls} lr${done ? ' rv' : ''}`, 'data-ids': ids.join(' ') };
}

function renderUnified(hk, f) {
  const tb = h('table', { class: 'unified' }, h('colgroup', {}, f.rv && h('col', { class: 'c-act' }), h('col', { class: 'c-n' }), h('col', { class: 'c-n' }), h('col', { class: 'c-sign' }), h('col')));
  const row = (ln, parts) => {
    const [tag, text, o, n] = ln;
    const cls = tag === '+' ? 'a' : tag === '-' ? 'd' : 'c';
    const ids = tag === ' ' ? [] : [lineId(ln)];
    return h('tr', rowAttrs(f, cls, ids), actCell(f, ids), h('td', { class: 'n' }, o ?? ''), h('td', { class: 'n' }, n ?? ''),
      h('td', { class: 'sign' }, tag === ' ' ? '' : tag === '-' ? '−' : '+'), textCell(text, parts, tag === '+' ? 'add' : 'del'));
  };
  for (const b of diffBlocks(hk.lines)) {
    if (b.ctx) { tb.append(row(b.ctx)); continue; }
    const pairs = b.dels.map((dl, i) => (b.adds[i] ? inlineParts(dl[1], b.adds[i][1]) : null));
    b.dels.forEach((dl, i) => tb.append(row(dl, pairs[i]?.[0])));
    b.adds.forEach((al, i) => tb.append(row(al, pairs[i]?.[1])));
  }
  return tb;
}

function renderSplit(hk, f) {
  const tb = h('table', { class: 'split' }, h('colgroup', {}, f.rv && h('col', { class: 'c-act' }), h('col', { class: 'c-n' }), h('col', { class: 'c-half' }), h('col', { class: 'c-n' }), h('col', { class: 'c-half' })));
  const side = (ln, parts, kind) => ln
    ? [h('td', { class: `n ${kind}` }, kind === 'd' ? ln[2] : ln[3]), textCell(ln[1], parts, kind === 'a' ? 'add' : 'del')]
    : [h('td', { class: 'n none' }), h('td', { class: 't none' })];
  for (const b of diffBlocks(hk.lines)) {
    if (b.ctx) {
      const [, text, o, n] = b.ctx;
      tb.append(h('tr', { class: 'c' }, f.rv && h('td', { class: 'act' }), h('td', { class: 'n' }, o), h('td', { class: 't' }, text), h('td', { class: 'n' }, n), h('td', { class: 't' }, text)));
      continue;
    }
    const rows = Math.max(b.dels.length, b.adds.length);
    for (let i = 0; i < rows; i++) {
      const dl = b.dels[i], al = b.adds[i];
      const parts = dl && al ? inlineParts(dl[1], al[1]) : null;
      const ids = [dl && lineId(dl), al && lineId(al)].filter(Boolean); // 並排時同一列的舊行和新行一起還原
      const cells = [...side(dl, parts?.[0], 'd'), ...side(al, parts?.[1], 'a')];
      cells[0].classList.toggle('d', !!dl); cells[1].classList.toggle('d', !!dl);
      cells[2].classList.toggle('a', !!al); cells[3].classList.toggle('a', !!al);
      tb.append(h('tr', rowAttrs(f, 'x', ids), actCell(f, ids), cells));
    }
  }
  return tb;
}

function renderDiff(f) {
  const { st, d } = f;
  const box = h('div', { class: 'diff-file' });
  if (d.binary) { box.append(h('div', { class: 'note' }, '二進位檔案，不顯示內容差異。')); return box; }
  if (!d.hunks.length) { box.append(h('div', { class: 'note' }, '內容相同，可能只有換行字元或檔案權限不同。')); return box; }
  if (diffMode === 'split') box.append(h('div', { class: 'split-head' }, h('span', {}, st === 'A' || st === 'U' ? '舊版(無)' : '舊版'), h('span', {}, st === 'D' ? '新版(已刪除)' : '新版')));
  // 超大檔(例如 lock 檔)先畫前 MAX_DIFF_LINES 行,避免瀏覽器卡住;底下可以再多顯示或全部顯示
  const total = d.hunks.reduce((n, x) => n + x.lines.length, 0);
  const limit = f.limit || MAX_DIFF_LINES;
  let budget = limit;
  for (const hk of d.hunks) {
    if (budget <= 0) break;
    const part = hk.lines.length > budget ? { ...hk, lines: hk.lines.slice(0, budget) } : hk;
    budget -= part.lines.length;
    box.append(h('div', { class: 'hunk' }, hk.header));
    box.append(diffMode === 'split' ? renderSplit(part, f) : renderUnified(part, f));
  }
  if (f.rv) wireLineRevert(box, f);
  if (total > limit) {
    const more = (n) => () => { f.limit = n; box.replaceWith(renderDiff(f)); }; // 只重畫這個檔案,捲動位置不變
    const fmt = (n) => n.toLocaleString('en-US');
    box.append(h('div', { class: 'note diff-more' },
      h('span', {}, `差異很長，目前顯示前 ${fmt(limit)} 行(共 ${fmt(total)} 行)。`),
      total - limit > MAX_DIFF_LINES && h('button', { class: 'small-btn', type: 'button', onclick: more(limit + MAX_DIFF_LINES) }, `再顯示 ${fmt(MAX_DIFF_LINES)} 行`),
      h('button', { class: 'small-btn', type: 'button', onclick: more(Infinity) }, `全部顯示(還有 ${fmt(total - limit)} 行)`)));
  }
  return box;
}

/** 顯示一批檔案的 diff;items: [{path, st, a, b}] */
function showDiffs(items, note = null) {
  currentDiffs = items.map(({ path, st, a, b, area, rv }) => ({ path, st, area, rv: rv || null, d: core.diff(a, b, 3) }));
  currentNote = note;
  drawDiffs();
}

function drawDiffs() {
  const any = currentDiffs.some((x) => !x.d.binary && x.d.hunks.length);
  S.conflict = null;
  $('diff-tools').hidden = !currentDiffs.length;
  $('diff-mode').hidden = false;
  $('diff-nav').hidden = !any;
  const f = currentDiffs[0];
  const areaTag = f?.area === 'staged' ? h('span', { class: 'area-tag staged', title: '上一個 commit → 暫存區' }, '已暫存') : f?.area === 'changes' ? h('span', { class: 'area-tag', title: '暫存區 → 工作目錄' }, '未暫存') : null;
  $('diff-file').replaceChildren(...(f ? [stBadge(f.st), h('span', { class: 'fpath', title: f.path }, f.path), areaTag,
    !f.d.binary && h('span', { class: 'stat' }, h('span', { class: 'plus' }, `+${f.d.added}`), h('span', { class: 'minus' }, `−${f.d.removed}`)),
    f.rv?.set.size > 0 && h('span', { class: 'rv-count', title: '劃掉的行已經改回舊的；點那一行前面的按鈕可以再恢復' }, `已還原 ${lineCount(f, [...f.rv.set])} 行`)].filter(Boolean) : []));
  // ↑ replaceChildren 不像 h() 會略過 null / false,會把它們畫成文字,所以要先濾掉
  $('hunk-pos').textContent = '';
  $('mode-split').classList.toggle('on', diffMode === 'split');
  $('mode-unified').classList.toggle('on', diffMode === 'unified');
  $('mode-split').setAttribute('aria-pressed', diffMode === 'split');
  $('mode-unified').setAttribute('aria-pressed', diffMode === 'unified');
  $('diff').className = `diff ${diffMode}`;
  if (!currentDiffs.length) {
    const clean = S.view?.kind === 'wip' && S.status && !wipCount();
    $('diff').replaceChildren(h('div', { class: 'detail-empty' },
      h('strong', {}, clean ? '沒有要看的差異' : '選一個檔案看差異'),
      h('span', {}, clean ? '工作區是乾淨的。在中間點一個 commit，看它改了什麼。' : '點左邊的檔案；中間可以切換要看的 commit。')));
  } else setChildren($('diff'), [currentNote && h('div', { class: 'note top' }, currentNote), ...currentDiffs.map(renderDiff)]);
  hunkIdx = -1;
}

function setDiffMode(m) {
  diffMode = m;
  try { localStorage.setItem('webgit.diffMode', m); } catch { /* 無痕模式 */ }
  drawDiffs();
}

/** 在變更之間跳(上一處 / 下一處) */
let hunkIdx = -1;
function jumpHunk(dir) {
  const hunks = [...$('diff').querySelectorAll('.hunk')];
  if (!hunks.length) return;
  hunkIdx = Math.max(0, Math.min(hunks.length - 1, hunkIdx + dir));
  hunks.forEach((x, i) => x.classList.toggle('cur', i === hunkIdx));
  hunks[hunkIdx].scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  $('hunk-pos').textContent = `${hunkIdx + 1} / ${hunks.length}`;
}

// ------------------------------------------------------------ 逐行還原
// 還原過的檔案記一個 session:diff 繼續顯示原本的新版,標出哪些行已經還原,點一下可以再恢復。
// states:檔案內容(sha1)→ 那時還原了哪些行。頂端「復原」把檔案放回之前的內容時,也認得出是哪個狀態。
const lineRv = new Map();
const rvKey = (area, path) => `${area}:${path}`;
const canRevertLines = (area) => !!S.undo && S.view?.kind === 'wip' && (area === 'changes' || area === 'staged');
const headOid = () => S.status?.head?.oid ?? null;
/** 幾「行」:和並排時一樣,改過的一行(同一列的刪除 + 新增)算一行 */
function lineCount(f, ids) {
  if (!f.rowOf) {
    f.rowOf = new Map();
    let k = 0;
    for (const hk of f.d.hunks) for (const b of diffBlocks(hk.lines)) {
      if (b.ctx) continue;
      for (let i = 0; i < Math.max(b.dels.length, b.adds.length); i++, k++) {
        if (b.dels[i]) f.rowOf.set(lineId(b.dels[i]), k);
        if (b.adds[i]) f.rowOf.set(lineId(b.adds[i]), k);
      }
    }
  }
  return new Set(ids.map((id) => f.rowOf.get(id) ?? id)).size;
}

async function indexOid(path) {
  return (await S.repo.readIndex()).entries.find((e) => e.path === path && e.stage === 0)?.oid ?? null;
}

/** 目前的內容是逐行還原做出來的:回傳 session(set = 已還原的行);不是就丟掉舊的 session */
function rvSession(area, path, aOid, b) {
  const k = rvKey(area, path);
  const s = lineRv.get(k);
  if (!s) return null;
  const set = s.aOid === (aOid ?? null) && (area !== 'staged' || s.head === headOid()) && s.states.get(core.sha1(b));
  if (!set) { lineRv.delete(k); return null; }
  s.set = new Set(set);
  return s;
}

/** 第一次還原前的樣子(還沒存進 lineRv) */
async function rvFresh(area, path, st, aOid, a, b) {
  let raw = b, crlf = false, exists = b.length > 0 || st !== 'D';
  if (area === 'changes') {
    exists = !!(await S.fs.stat(path));
    raw = exists ? (await S.fs.read(path)) || new Uint8Array() : new Uint8Array();
    // 工作檔是 CRLF、比對時轉成 LF:寫回時保留每一行原本的行尾,放回來的舊行也用 CRLF
    crlf = raw.length !== b.length && raw.includes(13);
  }
  return { area, path, st, a, b, raw, crlf, exists, aOid: aOid ?? null, head: area === 'staged' ? headOid() : null, set: new Set(), states: new Map([[core.sha1(b), []]]) };
}

/** 把 ids 這幾行還原(revert = true)或恢復成新的 */
async function revertLines(f, ids, revert) {
  const s = f.rv;
  const todo = ids.filter((id) => s.set.has(id) !== revert);
  if (!todo.length) return;
  const set = new Set(s.set);
  for (const id of todo) if (revert) set.add(id); else set.delete(id);
  const verb = revert ? '還原' : '恢復';
  const n = lineCount(f, todo);
  const label = `${verb} ${s.path} 的 ${n} 行`;
  await actFiles([s.path], undoable(label, { paths: [s.path] }, async () => {
    const back = !set.size; // 全部恢復:放回原本的位元組
    const out = back ? s.raw : rebuild(s.a, s.raw, f.d.hunks, set, { crlf: s.crlf });
    let now;
    if (s.area === 'changes') {
      if (back && !s.exists) { if (await S.fs.stat(s.path)) await S.fs.remove(s.path); now = new Uint8Array(); }
      else { await S.fs.write(s.path, out); now = await worktreeBlob(s.path); }
    } else {
      // 暫存區原本沒有這個檔案(新檔案)而且全部還原:等於取消暫存
      const gone = back ? !s.exists : !s.aOid && !out.length;
      await S.repo.setIndexBlob(s.path, gone ? null : out);
      now = gone ? new Uint8Array() : out;
    }
    s.states.set(core.sha1(now), [...set]);
    lineRv.set(rvKey(s.area, s.path), s);
    if (lineRv.size > 30) lineRv.delete(lineRv.keys().next().value);
    return true;
  }), `已${verb} ${n} 行`);
}

/** diff 上的點選、Shift 點選、拖曳選行,和底下「已選 N 行」的工具列 */
function wireLineRevert(box, f) {
  const rows = () => [...box.querySelectorAll('tr.lr')];
  let anchor = null, drag = null;
  const picked = () => rows().filter((tr) => tr.classList.contains('sel'));
  const idsOf = (trs) => trs.flatMap((tr) => tr.dataset.ids.split(' '));
  const bar = h('div', { class: 'lr-bar', hidden: true });
  const paint = () => {
    const sel = picked();
    if (!sel.length) { bar.hidden = true; return; }
    const ids = idsOf(sel);
    const canRevert = ids.some((id) => !f.rv.set.has(id)), canRestore = ids.some((id) => f.rv.set.has(id));
    bar.replaceChildren(h('span', {}, `已選 ${lineCount(f, ids)} 行`),
      canRevert && h('button', { class: 'small-btn primary', type: 'button', onclick: () => revertLines(f, ids, true) }, icon('undo'), '還原成舊的'),
      canRestore && h('button', { class: 'small-btn', type: 'button', onclick: () => revertLines(f, ids, false) }, icon('redo'), '恢復成新的'),
      h('button', { class: 'small-btn ghost', type: 'button', onclick: () => { clear(); } }, '取消選取'));
    bar.hidden = false;
  };
  const clear = () => { rows().forEach((tr) => tr.classList.remove('sel')); anchor = null; paint(); };
  const range = (a, b) => {
    const all = rows();
    const [i, j] = [all.indexOf(a), all.indexOf(b)].sort((x, y) => x - y);
    all.forEach((tr, k) => tr.classList.toggle('sel', k >= i && k <= j));
    paint();
  };
  const actOn = (tr) => {
    // 點的這一列在選取範圍裡:對整個選取範圍動作
    const sel = tr.classList.contains('sel') && picked().length > 1 ? picked() : [tr];
    const ids = idsOf(sel);
    revertLines(f, ids, !ids.every((id) => f.rv.set.has(id)));
  };
  box.addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tr.lr');
    if (!tr || e.button !== 0 || !e.target.closest('td.act, td.n, td.sign')) return;
    e.preventDefault(); // 不要變成選取文字
    if (e.shiftKey && anchor) { range(anchor, tr); return; }
    drag = { start: tr, moved: false, onBtn: !!e.target.closest('.lr-btn') };
    const up = () => {
      document.removeEventListener('mouseup', up);
      const d = drag; drag = null;
      if (!d || d.moved) return;
      if (d.onBtn) { actOn(d.start); return; }
      // 點行號:選這一列(再點一次取消)
      const was = d.start.classList.contains('sel') && picked().length === 1;
      rows().forEach((x) => x.classList.remove('sel'));
      if (!was) { d.start.classList.add('sel'); anchor = d.start; } else anchor = null;
      paint();
    };
    document.addEventListener('mouseup', up);
  });
  box.addEventListener('mouseover', (e) => {
    if (!drag) return;
    const tr = e.target.closest('tr.lr');
    if (!tr || (tr === drag.start && !drag.moved)) return;
    drag.moved = true;
    anchor = drag.start;
    range(drag.start, tr);
  });
  // 鍵盤:Tab 到按鈕按 Enter / 空白鍵(滑鼠點擊已在 mousedown / mouseup 處理,detail = 0 才是鍵盤)
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('.lr-btn');
    if (!btn || e.detail !== 0) return;
    const tr = btn.closest('tr.lr');
    if (e.shiftKey && anchor) { range(anchor, tr); return; }
    actOn(tr);
  });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && picked().length) { e.stopPropagation(); clear(); } });
  box.append(bar);
}

// ------------------------------------------------------------ 解衝突
const CHOICE_NAME = { ours: '用目前的', theirs: '用傳入的', both: '兩個都要', 'both-theirs-first': '兩個都要(傳入的在前)' };
const choiceName = (c) => CHOICE_NAME[c] || '手動編輯';
const stripEol = (lines) => lines.map((l) => l.replace(/\r?\n$/, ''));

async function showConflict(path) {
  const raw = await S.fs.read(path);
  const key = `conflict:${path}:${raw ? core.sha1(raw) : '-'}`;
  if (key === S.diffKey && S.conflict?.path === path) return;
  S.diffKey = key;
  const v = await S.repo.conflictVersions(path);
  let text = null;
  if (raw && !raw.subarray(0, 8000).includes(0)) {
    // 只處理合法 UTF-8;其他編碼(例如 Big5)逐處改寫會弄壞內容,只能整個選一邊
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); } catch { text = null; }
  }
  S.conflict = { path, v, missing: !raw, text, segs: text !== null ? parseConflicts(text) : [], choices: [], editing: -1 };
  drawConflict();
}

function drawConflict(scrollTo = -1) {
  const c = S.conflict;
  const blocks = c.segs.filter((s) => s.type === 'conflict');
  const n = blocks.length;
  const done = blocks.filter((_, k) => c.choices[k] !== undefined).length;
  // rebase 時「目前的」是正在重建的新基底,不是原本的分支
  const oursName = S.op?.kind === 'rebase' ? '新的基底' : branchLabel();
  const theirsName = blocks[0]?.theirsLabel || (S.merge ? S.merge.heads[0].slice(0, 7) : '傳入的分支');

  $('diff-tools').hidden = false;
  $('diff-mode').hidden = true;
  $('diff-nav').hidden = n === 0;
  $('hunk-pos').textContent = '';
  $('diff-file').replaceChildren(stBadge('C'), h('span', { class: 'fpath', title: c.path }, c.path), h('span', { class: 'area-tag conflict' }, '衝突'));
  $('diff').className = 'diff conflict-view';

  const canSave = c.text !== null && done === n;
  const status = n ? `共 ${n} 處衝突，已選 ${done} 處`
    : c.text !== null ? '這個檔案裡已經沒有衝突標記了(可能你已經在編輯器改好)。確認內容沒問題後，按「標記為已解決」。'
      : c.missing ? '這個檔案在工作目錄裡已被刪除，只能整個選一邊。'
        : '這是二進位檔或不是 UTF-8 的文字檔，只能整個選一邊。';
  const whole = (side, label) => h('button', { class: 'small-btn', 'data-whole': side, onclick: () => resolveWhole(side) },
    label, !c.v[side] && ' (刪除檔案)');
  const bar = h('div', { class: 'resolve-bar' },
    h('div', { class: 'resolve-status' }, status),
    h('div', { class: 'resolve-actions' },
      whole('ours', `整個用目前的(${oursName})`),
      whole('theirs', `整個用傳入的(${theirsName})`),
      c.text !== null && h('button', {
        id: 'btn-resolve-save', class: 'primary small-btn', disabled: !canSave,
        title: canSave ? '寫回檔案並暫存' : '每一處衝突都選好之後才能儲存', onclick: saveResolution,
      }, icon('check'), n ? '儲存並標記為已解決' : '標記為已解決')));

  const parts = [bar];
  if (c.text !== null) {
    let k = 0;
    for (const seg of c.segs) parts.push(seg.type === 'text' ? textSeg(seg.lines) : conflictCard(seg, k++, n, oursName, theirsName));
  }
  setChildren($('diff'), parts);
  hunkIdx = -1;
  if (scrollTo >= 0) $('diff').querySelectorAll('.cblock')[scrollTo]?.scrollIntoView({ block: 'nearest' });
}

/** 衝突之間的一般內容:太長就只留頭尾幾行 */
function textSeg(lines) {
  const ls = stripEol(lines);
  const keep = 3;
  const shown = ls.length > keep * 2 + 2
    ? [...ls.slice(0, keep).map((t) => h('div', {}, t || ' ')), h('div', { class: 'cfold' }, `… 省略 ${ls.length - keep * 2} 行相同的內容 …`), ...ls.slice(-keep).map((t) => h('div', {}, t || ' '))]
    : ls.map((t) => h('div', {}, t || ' '));
  return h('div', { class: 'ctext' }, shown);
}

function conflictCard(block, k, n, oursName, theirsName) {
  const c = S.conflict;
  const choice = c.choices[k];
  const pre = (lines, empty) => h('pre', {}, stripEol(lines).join('\n') || empty);
  const head = h('div', { class: 'hunk chead' }, `衝突 ${k + 1} / ${n}`,
    choice !== undefined && h('span', { class: 'cdone' }, icon('check'), `已選：${choiceName(choice)}`));
  const choose = (ch) => { c.choices[k] = ch; c.editing = -1; drawConflict(nextOpen(k)); };

  if (choice !== undefined) {
    return h('div', { class: 'cblock done', 'data-k': k }, head,
      h('div', { class: 'cresult' }, pre(resolveBlock(block, choice), '(這一處會變成空白)')),
      h('div', { class: 'cbtns' }, h('button', { class: 'ghost small-btn', onclick: () => { delete c.choices[k]; drawConflict(); } }, '重新選擇')));
  }
  if (c.editing === k) {
    const ta = h('textarea', { class: 'cedit', spellcheck: 'false', 'aria-label': `手動編輯衝突 ${k + 1}` });
    ta.value = stripEol([...block.ours, ...block.theirs]).join('\n');
    ta.rows = Math.min(16, block.ours.length + block.theirs.length + 1);
    setTimeout(() => ta.focus(), 0);
    return h('div', { class: 'cblock', 'data-k': k }, head,
      h('p', { class: 'muted small cedit-hint' }, '下面先放了兩邊的內容，改成你要的結果後按「套用」。'),
      ta,
      h('div', { class: 'cbtns' },
        h('button', { class: 'primary small-btn', onclick: () => choose({ custom: ta.value }) }, '套用'),
        h('button', { class: 'ghost small-btn', onclick: () => { c.editing = -1; drawConflict(); } }, '取消')));
  }
  return h('div', { class: 'cblock', 'data-k': k }, head,
    block.base && h('details', { class: 'cbase' }, h('summary', {}, '共同祖先的版本(兩邊改之前)'), pre(block.base, '(空白)')),
    h('div', { class: 'csides' },
      h('div', { class: 'cside ours' }, h('div', { class: 'cside-head' }, `目前 · ${oursName}`), pre(block.ours, '(空白)')),
      h('div', { class: 'cside theirs' }, h('div', { class: 'cside-head' }, `傳入 · ${theirsName}`), pre(block.theirs, '(空白)'))),
    h('div', { class: 'cbtns' },
      h('button', { class: 'small-btn', 'data-choice': 'ours', onclick: () => choose('ours') }, '用目前的'),
      h('button', { class: 'small-btn', 'data-choice': 'theirs', onclick: () => choose('theirs') }, '用傳入的'),
      h('button', { class: 'small-btn', 'data-choice': 'both', title: '目前的在前、傳入的在後', onclick: () => choose('both') }, '兩個都要'),
      h('button', { class: 'ghost small-btn', 'data-choice': 'edit', onclick: () => { c.editing = k; drawConflict(); } }, '手動編輯')));
}

/** 選完一處後,捲到下一個還沒選的衝突 */
function nextOpen(k) {
  const n = S.conflict.segs.filter((s) => s.type === 'conflict').length;
  for (let i = 1; i <= n; i++) { const j = (k + i) % n; if (S.conflict.choices[j] === undefined) return j; }
  return k;
}

async function saveResolution() {
  const c = S.conflict;
  const out = applyChoices(c.segs, c.choices);
  await act(async () => {
    await S.fs.write(c.path, new TextEncoder().encode(out));
    await S.repo.stage([c.path]);
    return true;
  }, `已解決 ${c.path}`);
}

async function resolveWhole(side) {
  const c = S.conflict;
  const name = side === 'ours' ? '目前的' : '傳入的';
  const del = !c.v[side];
  if (!(await (del
    ? confirmDanger(`刪除 ${c.path}？`, `${name}版本已經刪除了這個檔案。要刪除它來解決衝突嗎？`, '刪除檔案')
    : confirmDanger(`整個 ${c.path} 都用${name}版本？`, '檔案裡的其他內容(包括你在這裡選到一半的)都會被取代。', `整個用${name}版本`)))) return;
  await act(() => S.repo.resolveConflict(c.path, side).then(() => true), del ? `已刪除 ${c.path}` : `已用${name}版本解決 ${c.path}`);
}

/** 依選取的檔案算出新舊內容並畫 diff;內容沒變時不重畫(保留捲動位置) */
async function showSelectedDiff() {
  const sel = S.sel;
  const none = () => { S.diffKey = null; showDiffs([]); };
  if (!sel) return none();
  const { area, path } = sel;
  let a, b, st, aOid = null, rv = null, note = null;
  const work = async () => (!path.endsWith('/') && (await S.fs.stat(path)) ? worktreeBlob(path) : new Uint8Array());
  const sess = canRevertLines(area) ? lineRv.get(rvKey(area, path)) : null;
  if (area === 'staged') {
    // 已暫存:上一個 commit → 暫存區(= git diff --staged)
    const e = stagedEntries().find((x) => x.path === path);
    if (e) {
      st = e.st; aOid = e.oldOid;
      a = await S.repo.blobBytes(e.oldOid);
      b = await S.repo.blobBytes(e.newOid);
    } else if (sess) {
      // 逐行還原到和上一個 commit 一樣:清單裡沒有了,diff 留著讓你可以再恢復
      st = sess.st; aOid = sess.aOid; a = sess.a;
      const io = await indexOid(path);
      b = io ? await S.repo.blobBytes(io) : new Uint8Array();
    } else return none();
  } else if (area === 'changes') {
    // 變更:暫存區 → 工作目錄(= git diff);新檔案左邊是空的
    const e = changeEntries().find((x) => x.path === path);
    if (e?.st === 'C') return showConflict(path);
    if (e) {
      st = e.st; aOid = e.oldOid;
      a = await S.repo.blobBytes(e.oldOid);
      b = e.st === 'D' ? new Uint8Array() : await work();
    } else if (sess) {
      st = sess.st; aOid = await indexOid(path);
      a = await S.repo.blobBytes(aOid);
      b = await work();
    } else return none();
  } else {
    const ch = (S.commitChanges || []).find((x) => x.path === path);
    if (!ch) return none();
    st = ch.status;
    a = await S.repo.blobBytes(ch.oldOid);
    b = await S.repo.blobBytes(ch.newOid);
  }
  const key = `${S.view.kind}:${S.view.oid || ''}:${area}:${path}:${core.sha1(a)}:${core.sha1(b)}:${!!S.undo}`;
  if (key === S.diffKey && $('diff').childElementCount) return;
  S.diffKey = key;
  if (canRevertLines(area)) {
    rv = rvSession(area, path, aOid, b);
    if (rv) ({ a, b, st } = rv); // 顯示第一次還原前的新版,還原過的行另外標出來
    else if (!stagedEntries().concat(changeEntries()).some((x) => x.area === area && x.path === path)) return none();
    else rv = await rvFresh(area, path, st, aOid, a, b);
  }
  showDiffs([{ path, st, a, b, area, rv }], note);
}

async function worktreeBlob(path) {
  const raw = (await S.fs.read(path)) || new Uint8Array();
  if (!(S.repo.crlfInFor ? await S.repo.crlfInFor(path, null, raw) : S.repo.crlfIn)) return raw;
  // 與 git 一樣先正規化成 LF 再比
  return new TextEncoder().encode(new TextDecoder().decode(raw).replace(/\r\n/g, '\n'));
}

// ------------------------------------------------------------ 歷史 + 線圖
const LANE_W = 16, ROW_H = 30, LANES = 6;
const laneColor = (i) => `var(--lane-${i % LANES})`;

function layoutGraph(commits) {
  const lanes = [];
  return commits.map((c) => {
    const before = lanes.slice();
    let col = lanes.indexOf(c.oid);
    if (col < 0) { col = lanes.indexOf(null); if (col < 0) col = lanes.length; lanes[col] = c.oid; }
    const merging = [];
    lanes.forEach((o, i) => { if (o === c.oid && i !== col) { merging.push(i); lanes[i] = null; } });
    lanes[col] = c.parents[0] ?? null;
    const parentCols = [col];
    for (const p of c.parents.slice(1)) {
      let pc = lanes.indexOf(p);
      if (pc < 0) { pc = lanes.indexOf(null); if (pc < 0) pc = lanes.length; lanes[pc] = p; }
      parentCols.push(pc);
    }
    while (lanes.length && lanes.at(-1) === null) lanes.pop();
    return { col, before, after: lanes.slice(), merging, parentCols };
  });
}

function graphSvg(row, width, isHead) {
  const x = (i) => i * LANE_W + LANE_W / 2 + 2;
  const mid = ROW_H / 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', width);
  svg.setAttribute('height', ROW_H);
  svg.setAttribute('aria-hidden', 'true');
  const line = (x1, y1, x2, y2, lane) => {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', x1 === x2 ? `M${x1} ${y1} V${y2}` : `M${x1} ${y1} C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`);
    p.setAttribute('class', 'g-line');
    p.style.stroke = laneColor(lane);
    svg.append(p);
  };
  row.before.forEach((o, i) => {
    if (o === null) return;
    if (i === row.col || row.merging.includes(i)) line(x(i), 0, x(row.col), mid, i);
    else { const j = row.after.indexOf(o); line(x(i), 0, x(j >= 0 ? j : i), ROW_H, i); }
  });
  if (row.after[row.col] !== undefined && row.after[row.col] !== null) line(x(row.col), mid, x(row.col), ROW_H, row.col);
  row.parentCols.slice(1).forEach((pc) => line(x(row.col), mid, x(pc), ROW_H, pc));
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('cx', x(row.col)); dot.setAttribute('cy', mid);
  dot.setAttribute('r', isHead ? 5.5 : 4.5);
  dot.setAttribute('class', isHead ? 'g-head' : 'g-dot');
  if (isHead) dot.style.stroke = laneColor(row.col); else dot.style.fill = laneColor(row.col);
  svg.append(dot);
  return svg;
}

/** 左邊選的分支決定歷史的範圍:{starts, showWip, label} */
function logRange() {
  const f = S.filter;
  if (f === 'all') return { starts: [S.head.oid, ...S.refs.filter((r) => r.type !== 'tag').map((r) => r.oid)], showWip: true, label: '所有分支' };
  if (!f) return { starts: [S.head.oid], showWip: true, label: branchLabel() };
  // 勾選的幾個分支一起看;含目前分支時,未提交的變更也照樣顯示在最上面
  const picked = f.map((n) => S.refs.find((x) => x.name === n)).filter(Boolean);
  const withCur = f.includes(curRef());
  const starts = picked.map((r) => r.oid);
  if (withCur) starts.unshift(S.head.oid);
  return { starts, showWip: withCur, label: picked.map((r) => r.short).join('、') || branchLabel() };
}

/** commit → 指向它的分支、標籤(只存資料;畫那一列時才建元素,分支很多時不用為看不到的 commit 建幾萬個標籤) */
function refLabels() {
  const labels = new Map();
  const add = (oid, x) => { if (!labels.has(oid)) labels.set(oid, []); labels.get(oid).push(x); };
  if (S.head.detached && S.head.oid) add(S.head.oid, { cls: 'head', rank: 0, title: '目前位置(不在分支上)', short: 'HEAD' });
  for (const r of S.refs) {
    const isCur = r.type === 'branch' && !S.head.detached && r.short === S.head.branch;
    add(r.oid, { cls: isCur ? 'current' : r.type, type: r.type, short: r.short, rank: isCur ? 0 : { branch: 1, remote: 2, tag: 3 }[r.type] ?? 4,
      title: isCur ? '目前分支' : r.type === 'remote' ? '遠端分支' : r.type === 'tag' ? '標籤' : '分支' });
  }
  return labels;
}

const MAX_ROW_LABELS = 4;
/** 一個 commit 的標籤元素:最多 MAX_ROW_LABELS 個(目前分支優先),其他收成「+N」 */
function labelEls(list) {
  if (!list?.length) return [];
  const sorted = list.length > 1 ? [...list].sort((a, b) => a.rank - b.rank) : list;
  const els = sorted.slice(0, MAX_ROW_LABELS).map((x) => h('span', { class: `label ${x.cls}`, title: x.title },
    x.type === 'tag' && icon('tag'), x.type === 'remote' && icon('cloud'), x.short));
  const rest = sorted.length - MAX_ROW_LABELS;
  if (rest > 0) {
    const names = sorted.slice(MAX_ROW_LABELS, MAX_ROW_LABELS + 20).map((x) => x.short).join('\n');
    els.push(h('span', { class: 'label more', title: `還有 ${rest.toLocaleString()} 個分支 / 標籤指向這個 commit:\n${names}${rest > 20 ? '\n…' : ''}` }, `+${rest.toLocaleString()}`));
  }
  return els;
}

/** 歷史的一列;lead 是左邊的線圖(或篩選時的空白);lane 是它在線圖的第幾條線:分支標籤、選取的邊條用那條線的顏色 */
function commitRow(c, labels, lead, lane) {
  const isSel = S.view?.kind === 'commit' && S.view.oid === c.oid;
  const row = h('div', { class: ['row', c.oid === S.head.oid && 'head-row', isSel && 'sel'].filter(Boolean).join(' '), role: 'listitem', 'data-oid': c.oid },
    lead,
    h('span', { class: 'msg' }, labelEls(labels.get(c.oid)), c.oid === S.head.oid && h('span', { class: 'label here', title: '工作目錄目前在這個 commit 上，新的 commit 會接在它後面' }, '目前位置'), c.message.split('\n')[0]),
    h('span', { class: 'meta author' }, c.author.name),
    h('span', { class: 'meta mono' }, c.oid.slice(0, 7)),
    h('span', { class: 'meta', title: new Date(c.committer.time * 1000).toLocaleString() }, relTime(c.committer.time)));
  if (lane !== undefined) row.style.setProperty('--lc', laneColor(lane));
  row.title = `${c.message.split('\n')[0]}\n點一下：展開說明；右鍵：cherry-pick、revert 等操作`;
  row.addEventListener('contextmenu', (e) => { e.preventDefault(); commitMenu(c, { x: e.clientX, y: e.clientY }); });
  return clickable(row, () => selectCommit(c.oid));
}

/** 歷史最上面「未提交的變更」那一列的數字 */
function renderWipRow() {
  const n = S.status ? wipCount() : 0;
  $('chg-count').textContent = n || '';
  $('wip-row').classList.toggle('dirty', n > 0);
  $('wip-base').textContent = n ? '' : '沒有修改';
}

/** reuse:分支、tag、目前位置、篩選都沒變時不重畫歷史(重新整理多半只是工作檔變了;大專案重畫一次要上百毫秒) */
async function renderLog({ reuse = false } = {}) {
  if (S.search) { renderSearch(true); return; }
  $('search-status').hidden = true;
  const { starts, showWip, label } = logRange();
  const key = JSON.stringify([starts, S.logLimit, $('log-filter').value.trim(), S.head.oid, S.head.ref, S.refs.map((r) => r.name + r.oid).join()]);
  if (reuse && key === S.logKey && $('log').firstChild) {
    $('wip-row').hidden = !showWip;
    renderWipRow();
    placeDetail();
    return;
  }
  S.logKey = null;
  S.logMore = false;
  await busy('讀取歷史…', async () => {
    const repo = S.repo;
    $('wip-row').hidden = !showWip;
    renderWipRow();
    $('log-filter').placeholder = `搜尋 ${label || ''} 的 commit(Enter 搜尋整個歷史)`;
    const commits = await repo.log(starts.filter(Boolean), S.logLimit);
    if (S.search) return; // 讀取時按了 Enter
    const labels = refLabels();
    const q = $('log-filter').value.trim();
    const match = commitMatcher(q);
    const rows = layoutGraph(commits);
    let lanes = 1; // 不用 Math.max(...rows):載入很多列時展開成參數會超過呼叫堆疊
    for (const r of rows) lanes = Math.max(lanes, r.before.length, r.after.length, r.col + 1);
    lanes = Math.min(12, lanes);
    const width = lanes * LANE_W + 6;
    const frag = document.createDocumentFragment();
    S.graph = new Map(commits.map((c, i) => [c.oid, { row: rows[i], width, flat: !!q }]));
    S.commitByOid = new Map(commits.map((c) => [c.oid, c]));
    let shown = 0;
    commits.forEach((c, i) => {
      if (match && !match(c)) return;
      shown++;
      frag.append(commitRow(c, labels, q ? h('span', { style: `width:${width}px;flex:none` }) : graphSvg(rows[i], width, c.oid === S.head.oid), q ? undefined : rows[i].col));
    });
    $('log').replaceChildren(frag);
    placeDetail();
    const more = commits.length >= S.logLimit;
    S.logMore = more && !q; // 篩選時不自動載入(要找更早的請用「搜尋整個歷史」)
    if (q) {
      // 打字時只篩選已載入的;更早的 commit 要按「搜尋整個歷史」(或 Enter)
      const tail = h('div', { class: 'log-more' }, !shown && h('div', {}, `已載入的 ${commits.length} 筆裡找不到「${q}」。`));
      if (more) {
        const btn = h('button', { class: 'small-btn search-all-btn', type: 'button', title: `從 ${label} 一路找到最早的 commit(Enter)` }, icon('search'), '搜尋整個歷史');
        btn.addEventListener('click', startSearch);
        tail.append(h('div', { class: 'search-all' }, h('span', {}, `只篩選了已載入的 ${commits.length} 筆。`), btn));
      } else if (shown) tail.append(h('div', {}, `已涵蓋 ${label} 的全部 ${commits.length} 個 commit。`));
      $('log').append(tail);
    } else if (more) {
      const btn = h('button', { class: 'small-btn log-more-btn', type: 'button', title: '捲到底會自動載入' }, `載入更多(目前 ${commits.length} 筆)`);
      btn.addEventListener('click', loadMoreLog);
      $('log').append(h('div', { class: 'log-more' }, btn));
    }
    S.logKey = key;
  });
  nearBottom();
}

async function loadMoreLog() {
  if (S.logLoading || S.search) return;
  S.logLoading = true;
  try {
    S.logLimit += 400;
    await renderLog();
  } finally { S.logLoading = false; }
}

/** 捲到離底部不到 300px:commit 列表載入下一批 400 筆,搜尋結果繼續找下一批 */
function nearBottom() {
  const t = $('timeline');
  if (!t || t.scrollTop + t.clientHeight < t.scrollHeight - 300 || !t.clientHeight) return;
  const s = S.search;
  if (s) { if (!s.running && !s.done && !s.stopped && !s.error) continueSearch(); }
  else if (S.logMore && !S.logLoading) loadMoreLog();
}

// ---------- 搜尋整個歷史:從左邊選的範圍一路找到最早的 commit,結果用平鋪清單(一次 400 筆)
const fmtN = (n) => n.toLocaleString('en-US');

function startSearch() {
  const q = $('log-filter').value.trim();
  if (!q || !S.repo) return;
  cancelSearch();
  const { starts, label } = logRange();
  S.search = { q, label, starts: starts.filter(Boolean), results: [], partial: [], cursor: null, done: false, scanned: 0, running: false, stopped: false, error: '' };
  continueSearch();
}

function cancelSearch() {
  S.search?.ctrl?.abort();
  S.search = null;
}

/** 清除搜尋:清空搜尋框,回到分支線 */
function clearSearch() {
  cancelSearch();
  $('log-filter').value = '';
  renderLog();
}

async function continueSearch() {
  const s = S.search;
  if (!s || s.running) return;
  Object.assign(s, { running: true, stopped: false, error: '', partial: [], ctrl: new AbortController() });
  renderSearch();
  let lastN = 0, lastT = Date.now();
  try {
    const r = await S.repo.searchLog(s.starts, s.q, {
      limit: 400, cursor: s.cursor, signal: s.ctrl.signal,
      onProgress: (p) => {
        if (S.search !== s) return;
        s.scanned = p.scanned;
        s.partial = p.commits;
        // 找到新的就把列加上去(最多每 300ms 重畫一次),否則只更新進度文字
        if (p.commits.length !== lastN && (!lastN || Date.now() - lastT > 300)) { lastN = p.commits.length; lastT = Date.now(); renderSearch(); } else searchStatus();
      },
    });
    if (S.search !== s) return;
    for (const c of r.commits) s.results.push(c);
    Object.assign(s, { cursor: r.cursor, done: r.done, stopped: r.aborted, scanned: r.scanned ?? s.scanned });
  } catch (e) {
    if (S.search === s) s.error = e.message;
  } finally {
    if (S.search === s) {
      s.running = false;
      s.partial = [];
      renderSearch();
    }
  }
}

/** 搜尋框下面的進度列:看過幾個、找到幾筆,停止 / 繼續 / 清除 */
function searchStatus() {
  const s = S.search;
  const el = $('search-status');
  if (!s) { el.hidden = true; return; }
  el.hidden = false;
  const found = s.results.length + s.partial.length;
  const remote = !!S.fs?.cli;
  let text;
  if (s.error) text = `搜尋失敗：${s.error}`;
  else if (s.running) text = remote ? `在遠端搜尋「${s.q}」…` : `搜尋中… 已看過 ${fmtN(s.scanned)} 個 commit，找到 ${fmtN(found)} 筆`;
  else if (s.stopped) text = remote ? `已停止，找到 ${fmtN(found)} 筆` : `已停止：看過 ${fmtN(s.scanned)} 個 commit，找到 ${fmtN(found)} 筆`;
  else if (s.done) text = `搜尋完成：看過 ${s.label} 的全部 ${fmtN(s.scanned || 0)} 個 commit，找到 ${fmtN(found)} 筆`;
  else text = remote ? `已列出前 ${fmtN(found)} 筆` : `已看過 ${fmtN(s.scanned)} 個 commit，先列出 ${fmtN(found)} 筆`;
  const btn = (label, fn, cls = '') => {
    const b = h('button', { class: `small-btn ${cls}`.trim(), type: 'button' }, label);
    b.addEventListener('click', fn);
    return b;
  };
  el.replaceChildren(...[
    s.running && h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    h('span', { class: 'search-text', role: 'status' }, text),
    s.running && btn('停止', () => s.ctrl?.abort(), 'search-stop'),
    !s.running && (s.stopped || s.error) && btn('繼續搜尋', continueSearch, 'search-resume'),
    !s.running && btn('清除搜尋', clearSearch, 'search-clear'),
  ].filter(Boolean)); // replaceChildren 會把 false 變成文字
}

/** 畫搜尋結果;結果只會往後增加,所以只補上新的列(full = 整個重畫,例如重新整理後標籤變了) */
function renderSearch(full = false) {
  const s = S.search;
  S.logKey = null; // 歷史被搜尋結果蓋掉了:之後要重畫
  $('wip-row').hidden = true;
  searchStatus();
  const list = [...s.results, ...s.partial];
  const log = $('log');
  log.querySelector(':scope > .log-more')?.remove();
  const drawn = !full && S.searchDrawn?.s === s ? S.searchDrawn.n : 0;
  if (!drawn) { log.replaceChildren(); S.commitByOid = new Map(); S.graph = new Map(); }
  const labels = refLabels();
  const frag = document.createDocumentFragment();
  for (const c of list.slice(drawn)) {
    S.commitByOid.set(c.oid, c);
    S.graph.set(c.oid, { row: null, width: 0, flat: true });
    frag.append(commitRow(c, labels, null));
  }
  log.append(frag);
  S.searchDrawn = { s, n: list.length };
  if (!drawn || list.length > drawn) placeDetail();
  if (s.running || s.error) return;
  if (!list.length && (s.done || s.stopped)) $('log').append(h('div', { class: 'log-more' }, s.done ? `${s.label} 的整個歷史裡都找不到「${s.q}」。` : `目前還沒找到「${s.q}」。`));
  if (!s.done && !s.stopped) {
    const btn = h('button', { class: 'small-btn log-more-btn search-more-btn', type: 'button', title: '捲到底會自動繼續找' }, `載入更多結果(目前 ${fmtN(list.length)} 筆)`);
    btn.addEventListener('click', continueSearch);
    $('log').append(h('div', { class: 'log-more' }, btn));
    nearBottom();
  }
}

function relTime(t) {
  const s = Date.now() / 1000 - t;
  if (s < 60) return '剛剛';
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return new Date(t * 1000).toLocaleDateString();
}

// ------------------------------------------------------------ 歷史裡往下展開的 commit 說明
/** 在選取的 commit 下面插入完整訊息與操作按鈕;線圖的線穿過展開區,看起來是連續的 */
function placeDetail() {
  placeDetailRow();
}

function placeDetailRow() {
  $('log').querySelector('.row-detail')?.remove();
  if (S.view?.kind !== 'commit' || !S.detailOpen) return;
  const row = $('log').querySelector(`.row[data-oid="${S.view.oid}"]`);
  const c = S.commitByOid?.get(S.view.oid);
  if (!row || !c) return;
  row.setAttribute('aria-expanded', 'true');
  const g = S.graph.get(c.oid);
  const [title, ...rest] = c.message.split('\n');
  const body = rest.join('\n').trim();
  const when = (p) => new Date(p.time * 1000).toLocaleString();
  const parentLinks = c.parents.map((p) => h('button', { class: 'link mono', title: `看 parent ${p}`, onclick: () => selectCommit(p) }, p.slice(0, 7)));
  const d = h('div', { class: 'row-detail', role: 'region', 'aria-label': `commit ${c.oid.slice(0, 7)} 的說明` },
    g && !g.flat && laneLines(g),
    h('div', { class: 'rd-inner', style: `margin-left:${g ? g.width : 0}px` },
      h('div', { class: 'rd-title' }, title),
      body && h('div', { class: 'rd-body' }, body),
      h('dl', { class: 'rd-meta' },
        h('dt', {}, '作者'), h('dd', {}, `${c.author.name} <${c.author.email}>`, h('span', { class: 'muted' }, ` · ${when(c.author)}`)),
        (c.committer.name !== c.author.name || c.committer.time !== c.author.time) && [h('dt', {}, 'Commit'), h('dd', {}, c.committer.name, h('span', { class: 'muted' }, ` · ${when(c.committer)}`))],
        h('dt', {}, 'Hash'), h('dd', { class: 'mono' }, c.oid),
        c.parents.length > 0 && [h('dt', {}, c.parents.length > 1 ? 'Parents' : 'Parent'), h('dd', {}, parentLinks)]),
      h('div', { class: 'rd-acts' }, commitActions(c).map((a) => h('button', { class: 'small-btn', title: a.title || a.label, disabled: a.disabled, onclick: a.run }, icon(a.icon), a.short || a.label)))));
  if (g && !g.flat) d.style.setProperty('--lc', laneColor(g.row.col));
  row.after(d);
}

/** 展開區裡延續線圖的直線(只畫這一列之後還在延續的分支線) */
function laneLines(g) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'rd-lanes');
  svg.setAttribute('width', g.width);
  svg.setAttribute('aria-hidden', 'true');
  g.row.after.forEach((o, i) => {
    if (o === null || o === undefined) return;
    const l = document.createElementNS(ns, 'line');
    const x = i * LANE_W + LANE_W / 2 + 2;
    l.setAttribute('x1', x); l.setAttribute('x2', x); l.setAttribute('y1', 0); l.setAttribute('y2', '100%');
    l.setAttribute('class', 'g-line');
    l.style.stroke = laneColor(i);
    svg.append(l);
  });
  return svg;
}

/** 某個 commit 能做的事(展開區按鈕、左邊按鈕、右鍵選單共用) */
function commitActions(c) {
  const cur = branchLabel();
  const isHead = c.oid === S.head.oid;
  const single = c.parents.length === 1;
  const why = S.op ? `${OP_NAME[S.op.kind]}還沒完成` : '';
  return [
    { icon: 'cherry', short: 'Cherry-pick', label: `Cherry-pick 到 ${cur}`, title: why || (single ? `把這個 commit 的變更複製一份，接到 ${cur} 最後面` : '不支援 merge commit / 第一個 commit'), disabled: isHead || !!S.op || !single, run: () => doCherryPick(c) },
    { icon: 'undo', short: 'Revert', label: 'Revert(新增一個抵銷它的 commit)', title: why || (single ? '新增一個 commit，內容剛好抵銷這個 commit 的變更' : '不支援 merge commit / 第一個 commit'), disabled: !!S.op || !single, run: () => doRevert(c) },
    { icon: 'plus', short: '開分支', label: '從這個 commit 開新分支', run: () => newBranch(c.oid, '', c.oid.slice(0, 7)) },
    { icon: 'commit', short: 'Checkout', label: '把工作區切到這個 commit(不在任何分支上)', disabled: isHead, run: () => checkout(c.oid) },
    { icon: 'copy', short: '複製 hash', label: '複製 commit hash', run: () => copyText(c.oid, '已複製 commit hash') },
  ];
}

function copyText(text, msg) {
  navigator.clipboard.writeText(text).then(() => toast(msg, 'ok'), () => toast('瀏覽器不允許複製', 'err'));
}

// ------------------------------------------------------------ 選單
let menuReturn = null;
/** 選單要出現的位置:元素下方(左鍵)或滑鼠位置(右鍵) */
/** 左鍵選單出現在左欄右邊(不會蓋住其他分支,可以直接點下一個);右鍵則出現在滑鼠位置 */
const anchorOf = (el) => { const r = el.closest('.sidebar')?.getBoundingClientRect() || el.getBoundingClientRect(); const t = el.getBoundingClientRect(); return { x: r.right + 4, y: t.top - 4 }; };

function closeMenu() {
  const m = $('menu');
  if (m.hidden) return;
  m.hidden = true;
  m.replaceChildren();
  if (menuReturn?.isConnected) menuReturn.focus({ preventScroll: true });
  menuReturn = null;
}

/** items: [{icon, label, hint, title, danger, disabled, run}],'-' = 分隔線 */
function openMenu(at, title, items) {
  const m = $('menu');
  menuReturn = document.activeElement;
  const kids = [h('div', { class: 'menu-title' }, title)];
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { if (kids.at(-1)?.classList.contains('menu-item')) kids.push(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
    kids.push(h('button', {
      class: `menu-item${it.danger ? ' danger' : ''}`, role: 'menuitem', disabled: it.disabled, title: it.title || '',
      onclick: () => { closeMenu(); it.run(); },
    }, icon(it.icon), h('span', { class: 'menu-label' }, it.label), it.hint && h('span', { class: 'menu-hint' }, it.hint)));
  }
  if (kids.at(-1)?.classList.contains('menu-sep')) kids.pop();
  m.replaceChildren(...kids);
  m.hidden = false;
  let { x, y } = at;
  const mw = m.offsetWidth, mh = m.offsetHeight;
  if (x + mw > innerWidth - 8) x = innerWidth - mw - 8;
  if (y + mh > innerHeight - 8) y = Math.max(8, innerHeight - mh - 8);
  m.style.left = `${Math.max(8, x)}px`;
  m.style.top = `${y}px`;
  m.querySelector('.menu-item:not(:disabled)')?.focus({ preventScroll: true });
}

document.addEventListener('pointerdown', (e) => { if (!$('menu').hidden && !e.target.closest('#menu')) closeMenu(); }, true);
// 使用者捲動才關(畫面重繪造成的捲動不算,否則點 stash 時選單會馬上消失)
document.addEventListener('wheel', (e) => { if (!e.target.closest?.('#menu')) closeMenu(); }, { capture: true, passive: true });
window.addEventListener('resize', closeMenu);
$('menu').addEventListener('keydown', (e) => {
  const items = [...$('menu').querySelectorAll('.menu-item:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
  else if (e.key === 'End') { e.preventDefault(); items.at(-1)?.focus(); }
  else if (e.key === 'Tab') closeMenu();
});

function refMenu(r, at) {
  const cur = branchLabel();
  const isCur = r.type === 'branch' && !S.head.detached && r.short === S.head.branch;
  const why = S.op ? `${OP_NAME[S.op.kind]}還沒完成` : '';
  const items = [];
  if (r.type === 'branch' && !isCur) items.push({ icon: 'switch', label: `切換到 ${r.short}`, hint: '雙擊', run: () => checkout(r.short) });
  if (r.type === 'remote') items.push({ icon: 'plus', label: '建立同名的本機分支', run: () => newBranch(r.oid, r.short.split('/').slice(1).join('/'), r.short) });
  if (r.type === 'tag') items.push({ icon: 'commit', label: '切換到這個標籤(不在分支上)', run: () => checkout(r.oid) });
  if (!isCur) {
    items.push('-',
      { icon: 'merge', label: `把 ${r.short} 合併到 ${cur}`, title: why || `${r.short} 上有、${cur} 還沒有的 commit 會合併進來`, disabled: !!S.op || !S.head.oid, run: () => doMerge(r) },
      { icon: 'rebase', label: `把 ${cur} rebase 到 ${r.short} 上`, title: why || (S.head.detached ? '目前不在分支上' : `把 ${cur} 自己的 commit 重新接到 ${r.short} 最新的 commit 後面`), disabled: !!S.op || S.head.detached || !S.head.oid, run: () => doRebase(r) });
  } else if (wipCount() > 0) {
    items.push('-', { icon: 'archive', label: 'Stash 目前的修改', disabled: !!S.op, title: why, run: doStash });
  }
  items.push('-', { icon: 'plus', label: `從 ${r.short} 開新分支`, run: () => newBranch(r.oid, '', r.short) },
    { icon: 'copy', label: '複製名稱', run: () => copyText(r.short, `已複製 ${r.short}`) });
  if (r.type === 'branch' && !isCur) items.push('-', { icon: 'trash', label: `刪除分支 ${r.short}`, danger: true, run: () => deleteBranch(r.short) });
  openMenu(at, r.short, items);
}

function commitMenu(c, at) {
  const acts = commitActions(c);
  const cur = branchLabel();
  const why = S.op ? `${OP_NAME[S.op.kind]}還沒完成` : '';
  const target = { short: c.oid.slice(0, 7), name: c.oid, oid: c.oid, type: 'commit' };
  openMenu(at, `${c.oid.slice(0, 7)} ${c.message.split('\n')[0]}`, [
    acts[0], acts[1],
    { icon: 'merge', label: `把這個 commit 合併到 ${cur}`, title: why, disabled: !!S.op || c.oid === S.head.oid, run: () => doMerge(target) },
    { icon: 'rebase', label: `把 ${cur} rebase 到這個 commit 上`, title: why, disabled: !!S.op || S.head.detached || c.oid === S.head.oid, run: () => doRebase(target) },
    '-', acts[2], acts[3], acts[4],
  ]);
}

function stashMenu(s, at) {
  const why = S.op ? `${OP_NAME[S.op.kind]}還沒完成` : '';
  openMenu(at, `${s.name} ${stashText(s)}`, [
    { icon: 'unarchive', label: '套用並刪除(pop)', title: why || '修改放回工作目錄，成功後刪掉這個 stash', disabled: !!S.op, run: () => doStashApply(s, true) },
    { icon: 'unarchive', label: '套用但保留', title: why || '修改放回工作目錄，stash 留著', disabled: !!S.op, run: () => doStashApply(s, false) },
    '-', { icon: 'trash', label: '刪除這個 stash', danger: true, run: () => doStashDrop(s) },
  ]);
}

// ------------------------------------------------------------ 操作:確認對話框 + 執行
/** 頁內確認框。回傳 null(取消)或 {check, input} */
function askOp({ title, body = '', ok = '確定', danger = false, check = null, input = null }) {
  const dlg = $('dlg-op');
  $('op-title').textContent = title;
  $('op-body').textContent = body;
  $('op-input-wrap').hidden = !input;
  if (input) { $('op-input-label').textContent = input.label; $('op-input').value = input.value || ''; $('op-input').placeholder = input.placeholder || ''; }
  $('op-check-wrap').hidden = !check;
  if (check) { $('op-check-label').textContent = check.label; $('op-check').checked = !!check.checked; }
  $('op-ok').textContent = ok;
  $('op-ok').className = danger ? 'danger-btn' : 'primary';
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok' ? { check: !!check && $('op-check').checked, input: $('op-input').value } : null);
    dlg.showModal();
    // 危險的動作:預設停在「取消」,不小心按 Enter 不會執行
    (input ? $('op-input') : danger ? dlg.querySelector('button[value=cancel]') : $('op-ok')).focus();
  });
}

/** 會丟掉東西的動作先確認;按鈕寫出要做的事(例如「捨棄修改」),不是「確定」 */
const confirmDanger = (title, body, ok) => askOp({ title, body, ok, danger: true }).then(Boolean);

/** 執行會動到歷史的操作;有衝突就切到「未提交的變更」讓使用者處理 */
async function runOp(text, fn, okMsg) {
  const r = await busy(text, fn);
  if (r) {
    const conflicts = r.paths || r.conflicts || [];
    if (r.type === 'conflict' || conflicts.length) {
      S.view = { kind: 'wip' };
      S.sel = null;
      toast(`${r.step ? `第 ${r.step} / ${r.total} 個 commit ` : ''}有 ${conflicts.length} 個檔案衝突，先停在這裡。\n在變更區點標 C 的檔案，右邊可以逐處選擇要哪一邊。`, 'err', undoAction());
    } else {
      // 完成後回到目前分支的歷史,看剛產生的結果
      S.filter = null;
      S.view = null;
      toast(okMsg(r), 'ok', undoAction());
    }
  }
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1; // 給自動化測試等待用
}

async function doMerge(r) {
  const cur = branchLabel();
  const ans = await askOp({
    title: `把 ${r.short} 合併到 ${cur}`,
    body: `${r.short} 上有、${cur} 還沒有的 commit 會合併進來。沒有衝突就直接完成；有衝突會停下來，讓你在右邊逐處選擇要哪一邊。`,
    check: { label: '一定建立 merge commit(即使可以直接快轉)', checked: false }, ok: '合併',
  });
  if (!ans) return;
  await runOp('合併中…', undoable(`合併 ${r.short}`, {}, () => S.repo.merge(r.type === 'commit' ? r.oid : r.short, { noFF: ans.check })), (x) =>
    x.type === 'up-to-date' ? `${cur} 已經包含 ${r.short} 的所有 commit，不用合併。`
      : x.type === 'ff' ? `已快轉到 ${r.short}(兩邊沒有分岔，不需要 merge commit)` : `已合併 ${r.short}(${x.oid.slice(0, 7)})`);
}

async function doRebase(r) {
  const cur = branchLabel();
  const ans = await askOp({
    title: `把 ${cur} rebase 到 ${r.short} 上`,
    body: `${cur} 上、${r.short} 沒有的 commit，會依序重新接到 ${r.short} 最新的 commit 後面，歷史變成一直線。\n這些 commit 的 hash 會改變；如果 ${cur} 已經推到遠端、別人也在用，建議改用合併。`,
    ok: 'Rebase',
  });
  if (!ans) return;
  await runOp('Rebase 中…', undoable(`把 ${cur} rebase 到 ${r.short}`, {}, () => S.repo.rebase(r.type === 'commit' ? r.oid : r.short)), (x) =>
    x.type === 'up-to-date' ? `${cur} 已經接在 ${r.short} 最新的 commit 後面，不用 rebase。`
      : x.type === 'ff' ? `${cur} 沒有自己的 commit，已直接移到 ${r.short}。` : `Rebase 完成：重新套用了 ${x.count} 個 commit。`);
}

// ---- Fetch 選分支:先列出本機記得的遠端分支(不連網),按「重新整理」才問遠端;選擇依 repo 記住
const fetchSelKey = () => `webgit.fetchsel.${S.recentId || S.name}`;
const loadFetchSel = () => { try { const v = JSON.parse(localStorage.getItem(fetchSelKey()) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; } };
const saveFetchSel = (a) => { try { localStorage.setItem(fetchSelKey(), JSON.stringify(a)); } catch { /* 無痕模式 */ } };
const FETCH_LIST_MAX = 500; // 分支很多(Gitea 上幾千個)時只畫前 500 個,其他用篩選找

/** 回傳 {all:true}(全部抓取)、{branches, prune}(只抓勾選的)或 null(取消) */
async function pickFetchBranches(sr) {
  const info = await busy('讀取遠端分支…', () => sr.remoteBranches());
  if (!info) return null;
  const { remote, upstream } = info;
  const saved = loadFetchSel();
  const items = new Map(info.branches.map((b) => [b.name, { ...b, state: '' }]));
  for (const n of [upstream, ...(saved || [])]) if (n && !items.has(n)) items.set(n, { name: n, local: n === upstream, state: '' });
  for (const b of items.values()) b.on = saved ? saved.includes(b.name) : b.local || b.name === upstream;
  // 順序:upstream、本機有的、其他(字母順);打開 / 重新整理時排一次,勾選時不跳動
  let order = [];
  const sortItems = () => {
    const rank = (b) => (b.name === upstream ? 0 : b.local ? 1 : b.state === 'gone' ? 3 : 2);
    order = [...items.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  };
  sortItems();
  const dlg = $('dlg-fetch'), list = $('fetch-list'), filter = $('fetch-filter'), note = $('fetch-note');
  $('fetch-title').textContent = `Fetch:從 ${remote} 抓哪些分支`;
  const setNote = (t, err = false) => { note.textContent = t; note.classList.toggle('err', err); };
  setNote(`清單是上次 Fetch 時記下的 ${remote} 分支(沒有連網)。要看遠端最新有哪些分支,按「重新整理」。`);
  filter.value = '';
  const visible = () => { const q = filter.value.trim().toLowerCase(); return order.filter((b) => !q || b.name.toLowerCase().includes(q)); };
  const count = () => {
    const n = order.filter((b) => b.on && b.state !== 'gone').length;
    $('fetch-count').textContent = `已勾 ${n} 個 / 共 ${order.filter((b) => b.state !== 'gone').length} 個分支`;
    $('fetch-ok').textContent = n ? `抓取勾選的分支(${n})` : '抓取勾選的分支';
    $('fetch-ok').disabled = !n;
  };
  const render = () => {
    list.replaceChildren();
    const vis = visible();
    if (!order.length) list.append(h('li', { class: 'empty' }, `還沒有記下任何 ${remote} 的分支。按「重新整理」向遠端取得清單,或直接按「全部抓取」。`));
    else if (!vis.length) list.append(h('li', { class: 'empty' }, `沒有符合「${filter.value.trim()}」的分支`));
    for (const b of vis.slice(0, FETCH_LIST_MAX)) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = b.on && b.state !== 'gone';
      cb.disabled = b.state === 'gone';
      cb.dataset.name = b.name;
      cb.onchange = () => { b.on = cb.checked; count(); };
      const tags = [];
      if (b.name === upstream) tags.push(h('span', { class: 'tag' }, '目前分支的 upstream'));
      else if (b.local) tags.push(h('span', { class: 'tag' }, '本機有'));
      if (b.state === 'new') tags.push(h('span', { class: 'tag new' }, '新'));
      if (b.state === 'gone') tags.push(h('span', { class: 'tag gone' }, '遠端已刪除'));
      list.append(h('li', { class: b.state, 'data-name': b.name }, h('label', { class: 'check' }, cb, h('span', { class: 'bname', title: b.name }, b.name), ...tags)));
    }
    if (vis.length > FETCH_LIST_MAX) list.append(h('li', { class: 'empty' }, `還有 ${vis.length - FETCH_LIST_MAX} 個分支沒列出,請用上面的篩選找`));
    count();
  };
  filter.oninput = render;
  filter.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
  const setAll = (on) => { for (const b of visible()) if (b.state !== 'gone') b.on = on; render(); };
  $('fetch-all-on').onclick = () => setAll(true);
  $('fetch-all-off').onclick = () => setAll(false);
  const rb = $('fetch-refresh');
  rb.disabled = false;
  rb.onclick = async () => {
    rb.disabled = true;
    setNote(`向 ${remote} 取得分支清單…`);
    try {
      const names = await sr.lsRemoteBranches();
      const there = new Set(names);
      for (const b of items.values()) { b.state = there.has(b.name) ? (b.state === 'new' ? 'new' : '') : 'gone'; if (b.state === 'gone') b.on = false; }
      for (const n of names) if (!items.has(n)) items.set(n, { name: n, local: false, state: 'new', on: false });
      const nNew = [...items.values()].filter((b) => b.state === 'new').length, nGone = [...items.values()].filter((b) => b.state === 'gone').length;
      setNote(`已向 ${remote} 取得最新的清單:${names.length} 個分支${nNew ? `,新的 ${nNew} 個(標「新」)` : ''}${nGone ? `,遠端已刪除 ${nGone} 個(Fetch 時會從本機移除)` : ''}。`);
      sortItems();
      render();
    } catch (e) {
      setNote(e.message, true);
    } finally { rb.disabled = false; }
  };
  render();
  dlg.returnValue = '';
  const how = await new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue);
    dlg.showModal();
    ($('fetch-ok').disabled ? $('fetch-everything') : $('fetch-ok')).focus();
  });
  if (how === 'all') return { all: true };
  if (how !== 'ok') return null;
  const branches = order.filter((b) => b.on && b.state !== 'gone').map((b) => b.name);
  saveFetchSel(branches);
  return { branches, prune: order.filter((b) => b.state === 'gone').map((b) => b.name) };
}

async function doFetch() {
  const sr = await syncer();
  if (!sr) return;
  const pick = await pickFetchBranches(sr);
  if (!pick) return;
  const f = await busy(pick.all ? 'Fetch 中…' : `Fetch ${pick.branches.length} 個分支…`, () => sr.fetch(pick.all ? {} : pick));
  S.view = S.view?.kind === 'wip' ? S.view : null;
  await refresh();
  const sy = S.sync;
  const from = f?.remote ? `(${f.remote}${f.branches ? `,${f.branches.length} 個分支` : ''})` : '';
  const gone = f?.gone?.length ? `\n遠端已刪除、從本機移除:${f.gone.join('、')}` : '';
  S.opSeq = (S.opSeq || 0) + 1;
  if (sy?.upstream && !sy.gone) toast((sy.behind ? `Fetch 完成${from}:遠端有 ${sy.behind} 個新的 commit,可以按 Pull。` : `Fetch 完成${from}:目前分支沒有新的 commit。`) + gone, 'ok');
  else if (f) toast(`Fetch 完成${from}。${gone}`, 'ok');
}

async function doPull() {
  const sr = await syncer();
  if (!sr) return;
  await refresh();
  const sy = S.sync;
  let mode = 'ff-only';
  if (sy?.ahead && sy?.behind) {
    const ans = await askOp({
      title: `Pull:${branchLabel()} 和 ${sy.upstream} 分岔了`,
      body: `本機有 ${sy.ahead} 個還沒推送的 commit,遠端有 ${sy.behind} 個新的 commit。預設用合併(產生一個 merge commit,有衝突會停下來讓你處理)。`,
      check: { label: '改用 rebase(把我的 commit 重新接在遠端後面,歷史一直線)', checked: false }, ok: 'Pull',
    });
    if (!ans) return;
    mode = ans.check ? 'rebase' : 'merge';
  }
  await runOp('Pull 中…', () => sr.pull({ mode }), (x) =>
    x.type === 'up-to-date' ? '已經是最新的,沒有新的 commit。'
      : x.type === 'ff' ? `Pull 完成:已快轉到 ${S.sync?.upstream || '遠端'} 最新。`
        : x.type === 'done' ? `Pull(rebase)完成:重新套用了 ${x.count} 個 commit,記得再 Push。` : `Pull 完成:已合併遠端更新(${x.oid.slice(0, 7)}),記得再 Push。`);
}

async function doPush() {
  const sr = await syncer();
  if (!sr) return;
  if (sr === S.syncRepo && !S.sync) await refresh();
  const sy = S.sync;
  if (sy && !sy.upstream && sy.remotes?.length > 1) {
    const ans = await askOp({ title: `Push ${branchLabel()}`, body: `這個分支還沒有 upstream,會推到 ${sy.remotes.includes('origin') ? 'origin' : sy.remotes[0]} 並建立對應的遠端分支。`, ok: 'Push' });
    if (!ans) return;
  }
  const r = await busy('Push 中…', () => sr.push());
  if (r) toast(r.type === 'up-to-date' ? '沒有需要推送的 commit。' : `Push 完成:${r.ahead ? `${r.ahead} 個 commit 已推到 ` : '已推到 '}${r.upstream}${r.created ? '(新建立 upstream)' : ''}`, r.type === 'up-to-date' ? '' : 'ok');
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1;
}

async function doCherryPick(c) {
  const cur = branchLabel();
  const subject = c.message.split('\n')[0];
  const ans = await askOp({ title: `Cherry-pick 到 ${cur}`, body: `把「${subject}」(${c.oid.slice(0, 7)})的變更複製一份，接到 ${cur} 最後面。作者和訊息會保留。`, ok: 'Cherry-pick' });
  if (!ans) return;
  await runOp('Cherry-pick 中…', undoable(`Cherry-pick「${subject}」`, {}, () => S.repo.cherryPick(c.oid)), (x) => `已複製到 ${cur}(${x.oid.slice(0, 7)})`);
}

async function doRevert(c) {
  const subject = c.message.split('\n')[0];
  const ans = await askOp({ title: `Revert「${subject}」`, body: `新增一個 commit，內容剛好抵銷 ${c.oid.slice(0, 7)} 的變更。原本的 commit 會留在歷史裡。`, ok: 'Revert' });
  if (!ans) return;
  await runOp('Revert 中…', undoable(`Revert「${subject}」`, {}, () => S.repo.revert(c.oid)), (x) => `已新增 revert commit(${x.oid.slice(0, 7)})`);
}

async function doStash() {
  const nu = S.status.untracked.filter((p) => !p.endsWith('/')).length;
  const ans = await askOp({
    title: 'Stash：先把修改收起來',
    body: '還沒 commit 的修改(包括已暫存的)會先收起來，工作目錄回到乾淨狀態，可以放心切換分支。之後在左邊「Stash」點它就能套用回來。',
    input: { label: '說明(可以不填)', placeholder: '例如：做到一半的登入頁' },
    check: nu > 0 ? { label: `也收起 ${nu} 個未追蹤的新檔案`, checked: true } : null, ok: 'Stash',
  });
  if (!ans) return;
  await runOp('Stash 中…', async () => { await S.repo.stashPush(ans.input, { includeUntracked: ans.check }); return { type: 'done' }; },
    () => '已收起來。要拿回來：左邊「Stash」點它 → 套用。');
}

async function doStashApply(s, pop) {
  await runOp('套用 stash…', () => S.repo.stashApply(s.index, { pop }), () => (pop ? `已套用並刪除 ${s.name}` : `已套用 ${s.name}(stash 還留著)`));
}

async function doStashDrop(s) {
  // 本機資料夾可以復原,不用先確認;SSH 遠端沒有復原,照舊先問
  if (!S.undo && !(await askOp({ title: `刪除 ${s.name}？`, body: `「${stashText(s)}」裡收起來的修改會被丟掉，這個動作無法從 WebGit 復原。`, ok: '刪除', danger: true }))) return;
  if (S.view?.kind === 'commit' && S.view.oid === s.oid) S.view = null;
  await act(undoable(`刪除 ${s.name}(${stashText(s)})`, {}, () => S.repo.stashDrop(s.index).then(() => true)), `已刪除 ${s.name}`);
}

async function abortOp() {
  const op = S.op;
  if (!op) return;
  const what = OP_NAME[op.kind];
  const ans = await askOp({
    title: `放棄這次${what}？`,
    body: op.kind === 'rebase'
      ? '分支會回到 rebase 開始前的樣子，已經重新套用的 commit 也會撤銷。'
      : `已暫存的檔案和衝突檔都會回到${what}開始前的內容，你在衝突檔裡改的東西會不見。`,
    ok: `放棄${what}`, danger: true,
  });
  if (!ans) return;
  await runOp('還原中…', async () => { await S.repo.abortOp(); return { type: 'done' }; }, () => `已放棄${what}，回到開始前的樣子`);
}

async function rebaseSkip() {
  const op = S.op;
  const ans = await askOp({ title: '略過這個 commit？', body: `「${(op?.message || '').split('\n')[0]}」不會出現在 rebase 後的分支上，你在衝突檔裡改的東西也會不見。接著會繼續套用剩下的 commit。`, ok: '略過', danger: true });
  if (!ans) return;
  await runOp('繼續 rebase…', () => S.repo.rebaseSkip(), (x) => `Rebase 完成：共 ${x.count} 個 commit(略過了 1 個)`);
}

// ------------------------------------------------------------ 復原
/**
 * 把動作包成可以復原:做之前先備份分支位置、暫存區、會被動到的檔案(存在 .git/webgit)。
 * 只有本機資料夾有;SSH 遠端的檔案在另一台主機上,這一版還沒做,照舊先確認再做。
 */
function undoable(label, opts, fn) {
  if (!S.undo) return fn;
  return async () => {
    const last = (await S.undo.load()).at(-1)?.id;
    const r = await S.undo.record(label, opts, fn);
    S.undoFresh = S.undo.list.at(-1)?.id !== last;
    return r;
  };
}
/** 剛做完一個可以復原的動作:提示裡放「復原」按鈕 */
const undoAction = () => (S.undoFresh ? ((S.undoFresh = false), { label: '復原', run: () => undoTo(0) }) : null);

/** 復原最新的 k + 1 個動作(k = 0:只復原上一個) */
async function undoTo(k) {
  if (!S.undo) return;
  S.undoFresh = false;
  const done = [];
  await busy('復原中…', async () => { for (let i = 0; i <= k; i++) done.push(await S.undo.undo()); });
  const last = done.at(-1);
  if (last) {
    toast(last.reverted ? `「${last.label}」已經推到遠端，所以改成新增一個抵銷它的 commit(${last.reverted.slice(0, 7)})，原本的 commit 留在歷史裡。`
      : done.length > 1 ? `已回到「${last.label}」之前(復原了 ${done.length} 個動作)` : `已復原「${last.label}」`, 'ok');
    const keep = S.view?.kind === 'wip' ? S.sel : null; // 還停在工作區:留在原本看的檔案上
    S.view = null;
    S.sel = keep;
  }
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1;
}

async function renderUndo() {
  const g = $('undo-group');
  g.hidden = !S.repo;
  if (!S.repo) return;
  if (!S.undo) {
    $('btn-undo').disabled = $('btn-undo-list').disabled = true;
    $('btn-undo').title = 'SSH 遠端的專案還不能復原：備份要存在遠端那台主機上，這一版還沒做。';
    return;
  }
  const list = await S.undo.load();
  const last = list.at(-1);
  $('btn-undo').disabled = $('btn-undo-list').disabled = !last;
  $('btn-undo').title = last ? `復原「${last.label}」(Ctrl+Z)` : '還沒有可以復原的動作';
}

$('btn-undo').onclick = () => undoTo(0);
$('btn-undo-list').onclick = async (e) => {
  const list = (await S.undo?.load()) || [];
  const r = e.currentTarget.getBoundingClientRect();
  openMenu({ x: r.right - 300, y: r.bottom + 4 }, '操作紀錄：點一個動作，回到它之前', [...list].reverse().map((x, k) => ({
    icon: 'undo', label: x.label, hint: relTime(x.time / 1000),
    title: `回到「${x.label}」之前${k ? `(比它新的 ${k} 個動作也會一起復原)` : ''}`, run: () => undoTo(k),
  })));
};

// ------------------------------------------------------------ 動作
async function act(fn, okMsg) {
  const r = await busy('處理中…', fn);
  if (okMsg && r !== undefined) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok', undoAction());
  await refresh();
}

/**
 * 暫存 / 取消暫存 / 捨棄:只重算這幾個檔案的狀態,不重掃整個專案、不重畫歷史(大專案從幾秒變成一瞬間)。
 * 失敗時照舊整個重新整理,畫面不會停在不對的狀態。
 */
async function actFiles(paths, fn, okMsg) {
  const repo = S.repo;
  if (!repo.statusPaths || !S.status) return act(fn, okMsg);
  let done = false;
  const r = await busy('處理中…', async () => {
    const x = await fn();
    S.status = mergeStatus(S.status, await repo.statusPaths(paths), paths);
    done = true;
    return x;
  });
  if (!done) { await refresh(); return; }
  if (okMsg && r !== undefined) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok', undoAction());
  renderWipRow();
  renderNext();
  await busy('讀取…', renderSelection);
  await renderUndo();
}

async function discard(path) {
  if (!S.undo && !(await confirmDanger(`捨棄 ${path} 的修改？`, '檔案會還原成上次暫存的內容，這個動作無法復原。', '捨棄修改'))) return;
  await actFiles([path], undoable(`捨棄 ${path} 的修改`, { paths: [path] }, () => S.repo.discard([path]).then(() => true)), `已捨棄 ${path} 的修改`);
}

/** 已暫存的修改直接捨棄(= git restore --staged --worktree):不用先取消暫存再捨棄 */
async function discardStaged(path) {
  const alsoChanged = S.status.unstaged.some((x) => x.path === path);
  if (!S.undo && !(await confirmDanger(`捨棄 ${path} 的修改？`, `暫存區和檔案都會還原成上一個 commit 的內容${alsoChanged ? '(包括還沒暫存的修改)' : ''}，這個動作無法復原。`, '捨棄修改'))) return;
  await actFiles([path], undoable(`捨棄 ${path} 的修改`, { paths: [path] }, async () => { await S.repo.unstage([path]); await S.repo.discard([path]); return true; }), `已捨棄 ${path} 的修改`);
}

/** 未追蹤的新檔案:刪掉(git 沒有它的任何紀錄,刪了就找不回來) */
async function deleteNewFile(path) {
  if (!S.undo && !(await confirmDanger(`刪除 ${path}？`, '這個檔案還沒有被 git 追蹤，刪除後無法從 git 找回。', '刪除檔案'))) return;
  await actFiles([path], undoable(`刪除 ${path}`, { paths: [path], extra: [path] }, () => S.fs.remove(path).then(() => true)), `已刪除 ${path}`);
}

/**
 * 切換分支。本機資料夾:有還沒 commit 的修改也能切,修改留在原本的分支上(分支旁標「N 個修改」),
 * 切回來自動放回;提示裡的「改成帶過去」把修改帶到新的分支。SSH 遠端照舊要先 commit 或還原。
 */
async function checkout(target) {
  const name = target.length === 40 ? target.slice(0, 7) : target;
  if (!S.repo.switchBranch) { await act(async () => { await S.repo.checkout(target); return true; }, `已切換到 ${name}`); return; }
  const r = await busy('切換中…', () => S.repo.switchBranch(target));
  if (r) {
    const parts = [`已切換到 ${name}`];
    if (r.parked) parts.push(`${r.parked.branch} 的 ${r.parked.count} 個修改留在 ${r.parked.branch} 上，切回去會自動放回`);
    const bad = r.restored?.conflicts.length;
    if (r.restored) parts.push(bad ? `放回上次留在這裡的修改時有 ${bad} 個檔案衝突，請在變更區處理(內容也存了一份在 Stash)` : `放回了上次留在這裡的 ${r.restored.count} 個修改`);
    toast(parts.join('。'), bad ? 'err' : 'ok', r.parked && !r.restored ? { label: '改成帶過去', run: () => bringParked(r.parked.branch, name) } : null);
    const keep = S.view?.kind === 'wip' ? S.sel : null; // 還停在工作區:留在原本看的檔案上
    S.view = null;
    S.sel = keep;
  }
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1;
}

/** 把 branch 上留著的修改帶到目前的分支 */
async function bringParked(branch, here) {
  const r = await busy('帶過來…', () => S.repo.unpark(branch));
  if (r) toast(r.conflicts.length ? `帶過來時有 ${r.conflicts.length} 個檔案衝突，請在變更區處理(內容也存了一份在 Stash)` : `已把 ${r.count} 個修改帶到 ${here}`, r.conflicts.length ? 'err' : 'ok');
  S.view = null;
  S.sel = null;
  await refresh();
  S.opSeq = (S.opSeq || 0) + 1;
}

/** 頁內的建立分支對話框(取代瀏覽器的 prompt,可即時檢查名稱) */
function newBranch(startOid, suggest = '', fromLabel = '') {
  const dlg = $('dlg-branch');
  const input = $('branch-name');
  const err = $('branch-err');
  $('branch-from').textContent = `從 ${fromLabel || branchLabel() || '目前位置'} 建立`;
  input.value = suggest;
  err.hidden = true;
  const validate = () => {
    const n = input.value.trim();
    let msg = '';
    if (n && !isValidBranchName(n)) msg = '名稱不能有空白、~ ^ : ? * [ \\，也不能以 / 或 . 結尾。';
    else if (n && S.refs.some((r) => r.type === 'branch' && r.short === n)) msg = `已經有叫 ${n} 的分支了。`;
    err.textContent = msg;
    err.hidden = !msg;
    $('branch-ok').disabled = !n || !!msg;
  };
  input.oninput = validate;
  validate();
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'ok') return;
    const name = input.value.trim();
    const go = $('branch-switch').checked;
    const here = S.head.oid;
    await act(async () => {
      await S.repo.createBranch(name, startOid);
      if (!go) return true;
      if (!S.repo.switchBranch) { await S.repo.checkout(name); return true; }
      // 從目前位置開新分支並切過去:修改一起帶過去(= git switch -c)
      const r = await S.repo.switchBranch(name);
      if (r.parked && (!startOid || startOid === here)) await S.repo.unpark(r.parked.branch);
      return true;
    }, go ? `已建立並切換到 ${name}` : `已建立分支 ${name}`);
  };
  dlg.returnValue = '';
  dlg.showModal();
  input.focus();
  input.select();
}

async function deleteBranch(name) {
  if (!S.undo && !(await confirmDanger(`刪除分支 ${name}？`, '只會刪除分支名稱；如果需要，commit 還能從 git reflog 找回。', '刪除分支'))) return;
  await act(undoable(`刪除分支 ${name}`, {}, () => S.repo.deleteBranch(name).then(() => true)), `已刪除分支 ${name}`);
}

async function doCommit() {
  if ($('btn-commit').disabled) return;
  const msg = $('commit-msg').value;
  if (!msg.trim()) { toast('請先寫 commit 訊息。', 'err'); $('commit-msg').focus(); return; }
  if (S.op?.kind === 'rebase') {
    await runOp('繼續 rebase…', () => S.repo.rebaseContinue(msg), (x) => `Rebase 完成：重新套用了 ${x.count} 個 commit。`);
    return;
  }
  const all = S.commitAll;
  await act(undoable(`Commit「${msg.trim().split('\n')[0]}」`, {}, async () => {
    if (all) await S.repo.stage(all);
    const oid = await S.repo.commit(msg);
    $('commit-msg').value = '';
    autoGrow();
    return oid;
  }), (oid) => `Commit 完成(${oid.slice(0, 7)})`);
}

// ------------------------------------------------------------ 設定
function openSettings() {
  const st = settings();
  $('set-theme').value = st.theme || '';
  $('set-name').value = st.name || '';
  $('set-email').value = st.email || '';
  $('set-autocrlf').value = st.autocrlf || '';
  $('set-ignore').value = st.ignore || '';
  $('dlg-settings').returnValue = '';
  $('dlg-settings').showModal();
}
$('dlg-settings').addEventListener('close', async () => {
  if ($('dlg-settings').returnValue !== 'ok') return;
  localStorage.setItem('webgit.settings', JSON.stringify({
    theme: $('set-theme').value,
    name: $('set-name').value.trim(), email: $('set-email').value.trim(),
    autocrlf: $('set-autocrlf').value, ignore: $('set-ignore').value,
  }));
  applyTheme();
  if (S.fs) await openWithFs(S.fs, S.name);
  toast('設定已儲存', 'ok');
});

// ------------------------------------------------------------ 事件
$('btn-open').onclick = pickFolder;

// 把資料夾拖進視窗就開啟(歡迎頁或已開著專案都可以)
{
  let depth = 0;
  const isFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const show = (on) => { $('drop-hint').hidden = !on; };
  window.addEventListener('dragenter', (e) => { if (!isFiles(e) || S.fs?.cli) return; depth++; show(true); });
  window.addEventListener('dragleave', (e) => { if (!isFiles(e)) return; if (--depth <= 0) { depth = 0; show(false); } });
  window.addEventListener('dragover', (e) => { if (isFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    if (!isFiles(e)) return;
    e.preventDefault(); depth = 0; show(false);
    const item = [...e.dataTransfer.items].find((x) => x.kind === 'file');
    if (!item?.getAsFileSystemHandle) { toast('這個瀏覽器不能用拖曳開啟資料夾，請按「開啟專案資料夾」。', 'err'); return; }
    try {
      const handle = await item.getAsFileSystemHandle();
      if (handle?.kind !== 'directory') { toast('請拖一個資料夾進來（不是檔案）。', 'err'); return; }
      if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') { toast('需要允許「編輯檔案」才能開啟。', 'err'); return; }
      await openFolder(handle);
    } catch (err) { toast(err.message, 'err'); }
  });
}
$('btn-switch-repo').onclick = () => (S.fs?.remote || !$('ssh-target').disabled ? showWelcome() : pickFolder());
$('ssh-form').onsubmit = (e) => { e.preventDefault(); connectSsh($('ssh-target').value); };
$('btn-refresh').onclick = () => { S.repo?.forgetWorktree?.(); refresh(); }; // 按的時候整個重掃(萬一漏了變動通知)
$('btn-sync').onclick = () => S.next?.run?.();
$('btn-sync-more').onclick = () => { const r = $('btn-sync').getBoundingClientRect(); syncMenu({ x: r.left, y: r.bottom + 4 }); };
$('btn-settings').onclick = openSettings;
$('btn-new-branch').onclick = () => newBranch();
$('btn-commit').onclick = doCommit;
$('commit-msg').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doCommit(); });
// commit 訊息框:打字時自動長高(最多約 8 行)
function autoGrow() {
  const t = $('commit-msg');
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight + 2, 180)}px`;
}
$('commit-msg').addEventListener('input', autoGrow);
// 檔案清單:上下鍵換檔案,空白鍵暫存 / 取消暫存;樹狀時 ← → 收合 / 展開資料夾,資料夾上按空白鍵整個暫存
const fileRows = () => [...$('files').querySelectorAll('li[data-path], li.dir')];
const rowDepth = (li) => Number(li.style.getPropertyValue('--d')) || 0;
function focusRow(li) {
  if (!li) return;
  li.focus();
  li.scrollIntoView({ block: 'nearest' });
  if (li.dataset.path) selectFile(li.dataset.area, li.dataset.path);
}
$('files').addEventListener('keydown', (e) => {
  if (e.target.closest('button')) return;
  const li = e.target.closest('li[data-path], li.dir');
  if (!li) return;
  const dir = li.classList.contains('dir');
  if (e.key === ' ') {
    if (dir) { e.preventDefault(); li.stageAll?.(); }
    else if (li.dataset.area !== 'commit') { e.preventDefault(); stageOne({ area: li.dataset.area, path: li.dataset.path }); }
    return;
  }
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const open = li.getAttribute('aria-expanded') === 'true';
    if (dir && (e.key === 'ArrowRight') !== open && !fileQuery()) { e.preventDefault(); toggleDir(li.dataset.cls, li.dataset.dir, !open); return; }
    if (e.key === 'ArrowLeft' && (dir || li.classList.contains('tree'))) {
      // 回到上一層資料夾
      const rows = fileRows();
      const d = rowDepth(li);
      const parent = rows.slice(0, rows.indexOf(li)).reverse().find((x) => x.classList.contains('dir') && rowDepth(x) < d);
      if (parent) { e.preventDefault(); parent.focus(); }
    }
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const rows = fileRows();
  const i = rows.indexOf(li);
  const next = rows[i + (e.key === 'ArrowDown' ? 1 : -1)];
  e.preventDefault();
  if (next) focusRow(next);
  else if (e.key === 'ArrowUp' && !$('files-bar').hidden) $('file-filter').focus();
});
// 篩選框:打字就篩選;↓ 跳到第一個檔案,Esc 清掉
let fileFilterTimer;
$('file-filter').addEventListener('input', () => { clearTimeout(fileFilterTimer); fileFilterTimer = setTimeout(redrawFiles, 120); });
$('file-filter').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); clearTimeout(fileFilterTimer); redrawFiles(); focusRow(fileRows()[0]); }
  else if (e.key === 'Escape' && $('file-filter').value) { e.preventDefault(); e.stopPropagation(); $('file-filter').value = ''; redrawFiles(); }
});
$('mode-flat').onclick = () => setFileTree(false);
$('mode-tree').onclick = () => setFileTree(true);
let filterTimer;
$('log-filter').oninput = () => {
  clearTimeout(filterTimer);
  const v = $('log-filter').value.trim();
  if (S.search && v !== S.search.q) cancelSearch(); // 改了搜尋字:回到篩選已載入的 commit
  if (!v) renderLog(); else filterTimer = setTimeout(renderLog, 250);
};
$('log-filter').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); clearTimeout(filterTimer); startSearch(); }
  else if (e.key === 'Escape' && $('log-filter').value) { e.preventDefault(); e.stopPropagation(); clearSearch(); }
});
clickable($('wip-row'), selectWip);
$('timeline').addEventListener('keydown', moveInHistory);
let scrollTimer;
$('timeline').addEventListener('scroll', () => { clearTimeout(scrollTimer); scrollTimer = setTimeout(nearBottom, 80); }, { passive: true });
// ------------------------------------------------------------ 版面:拖曳調整欄寬、收起歷史、摺疊分支、diff 放大
const LAYOUT_KEY = 'webgit.layout';
const DEFAULT_LAYOUT = { side: 300, center: null, historyOpen: true, refsOpen: true, headH: null };
const SIDE_MIN = 220, SIDE_MAX = 560, CENTER_MIN = 280, DETAIL_MIN = 400, GUT = 6;
let layout = (() => { try { return { ...DEFAULT_LAYOUT, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') }; } catch { return { ...DEFAULT_LAYOUT }; } })();
const saveLayout = () => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* 無痕模式 */ } };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function applyLayout() {
  const app = $('app');
  const total = app.clientWidth || window.innerWidth;
  const sideW = clamp(layout.side, SIDE_MIN, SIDE_MAX);
  const room = total - sideW - GUT - GUT;
  // 預設:檔案清單約占剩下空間的 40%
  const want = layout.center ?? Math.round(room * 0.38);
  const centerW = clamp(want, CENTER_MIN, Math.max(CENTER_MIN, room - DETAIL_MIN));
  app.style.setProperty('--side-w', `${sideW}px`);
  app.style.setProperty('--center-w', `${centerW}px`);
  app.classList.toggle('no-history', !layout.historyOpen);
  $('btn-toggle-history').setAttribute('aria-pressed', String(layout.historyOpen));
  $('btn-toggle-history').title = layout.historyOpen ? '收起歷史，只留檔案和 diff(H)' : '展開歷史(H)';
  $('refs-pane').classList.toggle('folded', !layout.refsOpen);
  $('refs-toggle').setAttribute('aria-expanded', String(layout.refsOpen));
  $('gut-side').setAttribute('aria-valuenow', sideW);
  $('gut-center').setAttribute('aria-valuenow', centerW);
}

function startDrag(gutter, which) {
  gutter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    gutter.setPointerCapture(e.pointerId);
    gutter.classList.add('dragging');
    document.body.classList.add('resizing');
    const left = $('app').getBoundingClientRect().left;
    const move = (ev) => {
      if (which === 'side') layout.side = clamp(ev.clientX - left, SIDE_MIN, SIDE_MAX);
      else {
        const sideW = clamp(layout.side, SIDE_MIN, SIDE_MAX) + GUT;
        layout.center = Math.max(CENTER_MIN, ev.clientX - left - sideW - GUT / 2);
      }
      applyLayout();
    };
    const up = () => {
      gutter.classList.remove('dragging');
      document.body.classList.remove('resizing');
      gutter.removeEventListener('pointermove', move);
      gutter.removeEventListener('pointerup', up);
      gutter.removeEventListener('pointercancel', up);
      saveLayout();
    };
    gutter.addEventListener('pointermove', move);
    gutter.addEventListener('pointerup', up);
    gutter.addEventListener('pointercancel', up);
  });
  // 雙擊還原預設寬度
  gutter.addEventListener('dblclick', () => {
    if (which === 'side') layout.side = DEFAULT_LAYOUT.side; else layout.center = null;
    applyLayout(); saveLayout();
  });
  // 鍵盤:左右方向鍵調整(按住 Shift 一次 64px)
  gutter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.shiftKey ? 64 : 16) * (e.key === 'ArrowLeft' ? -1 : 1);
    if (which === 'side') layout.side = clamp(layout.side + step, SIDE_MIN, SIDE_MAX);
    else layout.center = Math.max(CENTER_MIN, parseInt(getComputedStyle($('app')).getPropertyValue('--center-w'), 10) + step);
    applyLayout(); saveLayout();
  });
}
startDrag($('gut-side'), 'side');
startDrag($('gut-center'), 'center');

// 左欄:commit 說明區和檔案清單之間可以上下拖曳(說明很長時拉大,檔案清單跟著變小)
const HEAD_MIN = 56;
function applyHeadSize() {
  const on = S.view?.kind === 'commit' && !$('sel-head').hidden; // 只剩 stash 有左上的說明區
  $('gut-head').hidden = !on;
  const sh = $('sel-head');
  const paneH = sh.parentElement.clientHeight;
  const hh = on && layout.headH ? clamp(layout.headH, HEAD_MIN, Math.max(HEAD_MIN, paneH - 100)) : null;
  sh.style.height = hh ? `${hh}px` : '';
  sh.classList.toggle('sized', !!hh);
  $('gut-head').setAttribute('aria-valuenow', hh || sh.offsetHeight);
}
(() => {
  const g = $('gut-head');
  g.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add('dragging');
    document.body.classList.add('resizing-v');
    const top = $('sel-head').getBoundingClientRect().top;
    const move = (ev) => { layout.headH = Math.round(ev.clientY - top); applyHeadSize(); };
    const up = () => {
      g.classList.remove('dragging');
      document.body.classList.remove('resizing-v');
      g.removeEventListener('pointermove', move);
      g.removeEventListener('pointerup', up);
      g.removeEventListener('pointercancel', up);
      saveLayout();
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => { layout.headH = null; applyHeadSize(); saveLayout(); });
  g.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    layout.headH = (layout.headH || $('sel-head').offsetHeight) + (e.shiftKey ? 64 : 16) * (e.key === 'ArrowUp' ? -1 : 1);
    applyHeadSize(); saveLayout();
  });
  window.addEventListener('resize', applyHeadSize);
})();
window.addEventListener('resize', applyLayout);

/** 收起歷史 = 專心改檔、commit 的模式,所以順便切回「未提交的變更」 */
function toggleHistory() {
  layout.historyOpen = !layout.historyOpen;
  applyLayout(); saveLayout();
  if (!layout.historyOpen && S.repo && S.view?.kind !== 'wip') selectWip();
}
function toggleRefs() {
  layout.refsOpen = !layout.refsOpen;
  applyLayout(); saveLayout();
}
function setFocus(on) {
  $('app').classList.toggle('focus-diff', on);
  $('btn-focus').setAttribute('aria-pressed', String(on));
  $('btn-focus').replaceChildren(icon(on ? 'minimize' : 'maximize'));
  $('btn-focus').title = on ? '回到三欄(Esc)' : '讓 diff 佔滿整個視窗(F,Esc 還原)';
  $('btn-focus').setAttribute('aria-label', on ? '還原版面' : '放大 diff');
}
$('btn-toggle-history').onclick = toggleHistory;
$('refs-toggle').onclick = toggleRefs;
$('btn-focus').onclick = () => setFocus(!$('app').classList.contains('focus-diff'));

$('mode-split').onclick = () => setDiffMode('split');
$('mode-unified').onclick = () => setDiffMode('unified');
$('hunk-prev').onclick = () => jumpHunk(-1);
$('hunk-next').onclick = () => jumpHunk(1);
document.addEventListener('keydown', (e) => {
  const typing = ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName) || document.querySelector('dialog[open]') || !$('menu').hidden;
  if (e.key === 'Escape' && $('app').classList.contains('focus-diff') && !document.querySelector('dialog[open]')) { setFocus(false); return; }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && !typing && S.undo && !$('btn-undo').disabled && $('busy').hidden) {
    e.preventDefault();
    undoTo(0);
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'r') refresh();
  else if (e.key === 'h') toggleHistory();
  else if (e.key === 'b') toggleRefs();
  else if (e.key === 'f' && !$('diff-tools').hidden) setFocus(!$('app').classList.contains('focus-diff'));
  else if (e.key === ']') jumpHunk(1);
  else if (e.key === '[') jumpHunk(-1);
});
// 從編輯器切回來時自動重新整理(忙碌中或對話框開著就略過)
window.addEventListener('focus', () => setTimeout(() => { if (S.repo && $('busy').hidden && !document.querySelector('dialog[open]') && $('menu').hidden) refresh(); }, 300));

// ------------------------------------------------------------ 啟動
hydrateIcons();
(async () => {
  if (!('showDirectoryPicker' in window)) { $('unsupported').hidden = false; $('btn-open').disabled = true; }
  // 用 serve.py 啟動才有 SSH;用其他靜態伺服器開時顯示說明
  const ssh = await sshAvailable();
  S.serve = await serveAvailable();
  $('ssh-off').hidden = ssh;
  // 用過 SSH 的人下次直接展開
  try { if (localStorage.getItem('webgit.sshOpen') === '1') $('ssh-box').open = true; } catch { /* 不能存就算了 */ }
  $('ssh-box').addEventListener('toggle', () => { try { localStorage.setItem('webgit.sshOpen', $('ssh-box').open ? '1' : '0'); } catch { /* 同上 */ } });
  $('ssh-target').disabled = $('btn-ssh').disabled = !ssh;
  try {
    core = await loadCore(await (await fetch('webgit_core.wasm')).arrayBuffer());
    $('wasm-state').textContent = `已載入(${(core.memoryBytes() / 1048576).toFixed(1)} MB)`;
  } catch (e) {
    $('wasm-state').textContent = '載入失敗:' + e.message;
  }
  renderRecent();
})();

// 給自動化測試用:可注入任意 fs 介面卡
window.webgit = { openWithFs, openFolder, refresh, state: S, wasmBytes: () => core?.memoryBytes() }; // openFolder / wasmBytes:測試用
