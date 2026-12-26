# WebGit — a Git GUI that runs in your browser

**No install. Open a web page, pick a folder with `.git`, and you get a full Git client** —
the Git engine is written in Rust and compiled to WebAssembly, so everything runs locally in the browser.

**Try it:** https://yenhenglin.github.io/webgit/ (desktop Chrome / Edge) · [中文說明](#中文說明)

![Changes and diff](docs/images/changes.png)

### Features

- **Status & diff** — staged / unstaged / untracked, side-by-side or unified diff, stage / unstage / discard
- **Commit**, **branches** (switch, create, delete), **merge**, **rebase**, **cherry-pick**, **revert**, **stash**
- **History graph**; search the whole history by message / author name or email / hash prefix (stoppable, results match `git log -i -F --grep` / `--author`)
- **Conflict resolution** — pick ours / theirs per hunk, then continue / skip / abort
- **SSH remote repos** — run `python serve.py` (or `start.cmd`) and open `user@host:/path`;
  the remote only needs `git`. Key or password login (enter the password once and WebGit installs your key)

### How it works

- `core/` — Rust → `wasm32-unknown-unknown` (~700 KB, no wasm-bindgen): zlib, SHA-1, loose objects,
  packfiles + delta, index v2/v3/v4, tree building, Myers diff, three-way merge
- `web/` — plain ES modules, no build step. Local folders are read and written through the
  File System Access API; your files never leave your machine
- Tested against real `git`: Node integration tests compare every result with the git CLI and run `git fsck`
  after writes; Playwright drives the UI

![History graph](docs/images/history.png)

### Run locally

```
python serve.py        # http://localhost:8787  (Windows: double-click start.cmd)
```

Any static HTTPS host works for local-folder mode (the browser only allows folder access on `https://` or `localhost`);
SSH mode needs `serve.py`.

---

## 中文說明

不用安裝 App。用 Chrome / Edge 打開網頁、選一個含 `.git` 的資料夾,就能:

- 看**目前分支**、所有本機 / 遠端分支、標籤
- **畫面自己更新、大專案也快**:監看資料夾(FileSystemObserver),在編輯器存檔、在命令列 commit,畫面自己更新,而且只重新檢查變動的檔案(git/git 4,900 個檔:1.5 秒 → 0.1 秒);開專案先顯示歷史,不用等掃描完
- **變更**:點檔案看 diff,不用先懂暫存:直接按「全部暫存並 Commit」;要挑檔案時按 ＋ 暫存(有暫存的檔案才會出現「已暫存」區)。把資料夾拖進視窗就能開啟
- **從零開始**:選到還沒用 git 的資料夾,按「在這裡開始用 git」(= git init);沒有修改時變更區直接寫出下一步(例如「下一步是推送」)
- **一顆下一步按鈕**:頂端的主要按鈕跟著狀態換字——有修改時「Commit N 個檔案」,commit 完「推送 N 個 commit」,推完變灰色的「已同步」;沒有遠端時「發布到遠端…」,貼上網址就加上遠端並推送
- **樹狀檔案清單與篩選**:檔案清單上方切「平鋪 / 樹狀」(記住你的選擇),樹狀時照資料夾分層、可以收合,資料夾旁寫有幾個改動,只有一層的資料夾併成一行(src/components/);篩選框打檔名或路徑的一部分就只留符合的檔案。整個資料夾可以一次暫存、取消暫存、還原,都能「復原」;↑ ↓ 換檔案、← → 收合展開、空白鍵暫存。未暫存、已暫存、commit 和 stash 的檔案清單都一樣
- **逐行還原**:diff 裡每一行改動前面有按鈕,點一下還原成舊的、再點一下恢復成新的;在行號上拖曳或 Shift 點選可以一次還原好幾行。未暫存的修改直接改檔案,已暫存的只改暫存區;都能用「復原」退回
- **Commit**(Ctrl+Enter),作者可在設定裡指定
- **隨時復原**:commit、捨棄修改、刪新檔案、刪分支、刪 stash、合併、rebase、cherry-pick、revert 做完都能按「復原」或 Ctrl+Z 退回;▾ 打開操作紀錄,可以一次回到某個動作之前。做之前先把分支位置、暫存區、會被丟掉的檔案內容備份在 `.git/webgit`,重新整理頁面也還在。已經推到遠端的 commit 不直接拿掉,改成新增一個抵銷它的 commit(本機資料夾;SSH 遠端這一版還沒有)
- **分支**:點一下只看那個分支,勾選多個一起看;右鍵跳出選單 → 切換、**合併**、**rebase**、開分支、刪除
- **改到一半也能切分支**:還沒 commit 的修改留在原本的分支上(分支旁標「N 個修改」),切回來自動放回;提示裡的「改成帶過去」把修改帶到新的分支
- **歷史**:含分支線圖;搜尋框打字篩選已載入的 commit,按 Enter **搜尋整個歷史**(結果邊找邊出現、捲到底自動載入;訊息 / 作者名字與 email / hash 開頭,可停止,結果和 `git log -i -F --grep` / `--author` 相同;20,000 個 commit 瀏覽器約 0.2 秒搜完);點 commit 往下展開完整說明,可 **cherry-pick**、**revert**、開分支、checkout
- **Stash**:把修改先收起來(可含新檔案),之後套用 / 套用並刪除
- **解衝突**:合併、rebase、cherry-pick 遇到衝突時逐處選擇要哪一邊,可繼續 / 略過 / 放棄

- **大型專案**:`.pack` 只讀需要的部分,2.6 GB 的 pack 不到 1 秒打開、WebAssembly 只用幾 MB;幾萬個分支 / tag 也打得開;選到子資料夾時列出底下的專案
- **SSH 遠端**:輸入 `帳號@主機:/路徑`,直接開 Linux 主機上的 repo(遠端只需要 git,由遠端的 git 計算狀態、歷史與合併)
- **同步(SSH 遠端、本機資料夾)**:一個「同步」按鈕做完抓取 → 合併 → 推送,分岔時先問合併或 rebase,有衝突就停下來不推送;個別的 Fetch / Pull / Push 收在旁邊的 ▾。Fetch 可以選要抓哪些分支(遠端分支很多時不用全部抓),頂部顯示 `↑ahead ↓behind`,Pull 可快轉 / 合併 / rebase,衝突沿用解衝突介面,被拒絕或需要認證時顯示中文說明

本機資料夾的檔案全程留在你的電腦,沒有任何伺服器端程式。

📖 **使用說明 wiki:[docs/README.md](docs/README.md)**(快速開始、畫面導覽、常用操作、設定、疑難排解)

## 啟動

```
start.cmd                      # Windows 雙擊即可,會開 http://localhost:8787
# 或
python serve.py               # 同上;不快取,改版後重新整理就是新版
```

> 瀏覽器只允許在 `https://` 或 `localhost` 使用資料夾存取 API,所以不能直接雙擊 index.html。
> `web/` 是純靜態檔,也可以放到任何 https 靜態主機(GitHub Pages、Nextcloud 等)使用。

## 架構

```
core/  Rust → wasm32-unknown-unknown(webgit_core.wasm,約 700KB,無 wasm-bindgen)
       zlib 解壓/壓縮、SHA-1、loose object、packfile + delta 還原、
       index v2/v3/v4 讀 + v2/v3 寫、tree 建構、Myers 文字 diff、
       三方合併(merge.rs,與 git merge-file 隨機比對:衝突判斷 100% 一致)
web/   wasm.js   載入 WASM 並包裝 C ABI
       git.js    儲存庫邏輯(refs、log、status、stage、commit、branch、checkout、
                 merge、rebase、cherry-pick、revert、stash),
                 透過 fs 介面卡存取檔案 → 瀏覽器與 Node 測試共用同一份程式
       fsa.js    File System Access API 介面卡 + 記住最近開啟的資料夾(IndexedDB)
       gitcli.js SSH 遠端的儲存庫:和 git.js 相同的介面,但每個操作都交給遠端的 git 指令
       remotefs.js 經 serve.py 的 /api/run 在遠端執行 git、讀寫工作目錄的檔案
       ignore.js .gitignore 比對
       conflict.js 解析與套用衝突標記(<<<<<<< ======= >>>>>>>)
       app.js / index.html / style.css  介面
serve.py       靜態伺服器(不快取)+ SSH 轉接:用電腦上的 ssh 在遠端開一個 sh,
               只執行 git 指令和固定的幾個讀寫檔案指令(遠端不用安裝任何東西)
tests/ run.mjs     Node 整合測試:用真 git 建 repo,逐項比對 WebGit 的結果,寫入後跑 git fsck
       remote_git.mjs   SSH 遠端模式:經 serve.py 操作 Linux 上的 repo(Windows 走 WSL),再用 Linux 的 git 驗證
       remote_sync.mjs fetch / pull / push:用 bare repo 當伺服器 + 另一份 clone 模擬同事,驗證快轉 / 合併 / rebase / 衝突 / 被拒 / 認證失敗
       ui_sync_test.mjs Playwright:SSH 模式的 ahead/behind 標記與 Fetch / Pull / Push 按鈕
       local_sync.mjs / ui_localsync_test.mjs  本機資料夾模式的同步(經 serve.py 的本機 git)
       ui_publish_test.mjs 下一步按鈕:新專案 → Commit → 發布到遠端 → 已同步 → 推送
       ui_test.py  Playwright 瀏覽器測試:實際點 UI 操作 repo,再用 git CLI 驗證
       ui_ssh_test.py   Playwright:從開始畫面輸入 SSH 位址連線、commit
       ssh_password_test.py 真的 ssh 到 WSL 的 sshd:密碼登入、自動設定金鑰、只收金鑰的主機
       search_fixture.mjs / ui_search_test.mjs / bench_search.mjs  搜尋整個歷史:fast-import 建大量 commit,和 git log 比對、計時
       status_partial.mjs  暫存後只重算幾個檔案的 status,要和完整掃描逐項相同(WASM 與 SSH 遠端共用)
       init_test.mjs       在這裡開始用 git:建出來的 .git 讓真正的 git 認得,WebGit 能接著 commit
       switch_test.mjs     有修改也能切分支:切回來一模一樣、改成帶過去、來回 10 次不丟修改
       linerev_test.mjs    逐行還原:檔案剛好只差選的那幾行;CRLF、檔尾沒有換行;復原後一模一樣
       ui_filetree_test.mjs 樹狀檔案清單:平鋪 / 樹狀、合併單層資料夾、篩選、鍵盤、整個資料夾暫存 / 取消暫存 / 還原再復原
       undo_test.mjs       復原:每種動作做完再復原,分支、暫存區、stash、檔案都和做之前一樣
       ui_ux_test.mjs      體驗改善:只重算暫存的檔案、全部暫存並 Commit、復原、鍵盤移動、最近開啟、大 diff、窄視窗
       ui_design_test.mjs  視覺品質:文字對比、字級、點擊目標大小(深色、淺色主題)
       ui_bigrepo_test.mjs 大專案:15 萬個分支、160 MB 的 pack(記憶體不跟著變大、看完大檔案還回去)、選到子資料夾
       bigrepo_helper.mjs  把資料夾用 HTTP(支援 Range)提供給頁面
```

重新編譯 WASM:`sh build.sh`(需 `rustup target add wasm32-unknown-unknown`)

## 測試

全部測試都能在 Windows 上跑(遠端相關的走 WSL,`WEBGIT_WSL=發行版名稱`,預設 Ubuntu22.04);Linux / macOS 直接用本機 sh。

```
npm install && npx playwright install chromium   # 第一次:Node 版 Playwright(瀏覽器測試用)
pip install playwright                           # Python 版 Playwright
npm test                                         # 一次跑全部,最後印總表
node tests/all.mjs local_sync ui_test            # 只跑指定的幾個
```

| 測試 | 內容 |
|---|---|
| `run.mjs [既有 repo...]` | WASM 引擎逐項和 git CLI 比對(既有 repo 只做唯讀比對) |
| `remote_git.mjs` / `remote_sync.mjs` | SSH 遠端模式;fetch / pull / push |
| `undo_test.mjs` | 復原:commit、捨棄、刪新檔案、刪分支、刪 stash、合併(含衝突)、rebase(含衝突)、cherry-pick、revert 各做一次再復原,用 git CLI 比對分支、暫存區、stash、檔案和做之前一模一樣;已推送的 commit 改成新增抵銷的 commit、別的程式改過時不復原 |
| `init_test.mjs` | 在這裡開始用 git:git 認得(分支 main、檔案是未追蹤)、檔案沒被動到、WebGit 接著 commit、git fsck 通過、已經是 git 專案時不再 init |
| `linerev_test.mjs` | 逐行還原:所有組合剩下的改動剛好是沒還原的行;未暫存的寫檔案、已暫存的只改暫存區(git diff / git diff --cached 驗證);CRLF 工作檔保留行尾、檔尾沒有換行;經過 UndoLog 復原後暫存區和檔案一模一樣 |
| `ui_linerev_test.mjs` | 逐行還原畫面:點一下還原、再點恢復、拖曳行號、Shift 點選、鍵盤 Enter、全部還原後再恢復一行、頂端「復原」、已暫存的修改(單欄) |
| `ui_filetree_test.mjs` | 樹狀檔案清單:預設平鋪、切樹狀後重新整理還在、只有一層的資料夾併成一行、改動數、收合;篩選(不分大小寫、可打路徑、自動展開、沒有符合時說明);↑ ↓ ← → 和空白鍵;整個資料夾暫存、取消暫存、還原(含新檔)都用 git CLI 驗證,再用頂端「復原」退回;commit 的檔案清單也是樹狀、也能篩選 |
| `switch_test.mjs` | 有修改也能切分支:已暫存、暫存後又改、刪除、新檔案留在原本的分支,切回來暫存區和檔案一模一樣;改成帶過去;來回切換 10 次修改都不丟;分支動過時合併放回;切不過去時放回原處 |
| `local_sync.mjs` | 本機資料夾模式的 fetch / pull / push(路徑含空白、中文、單引號) |
| `ui_publish_test.mjs` | 下一步按鈕和發布到遠端:新專案(還沒有 commit)→「Commit 1 個檔案」→「發布到遠端…」貼網址 → 遠端收到、設好 upstream →「已同步」→ 再 commit →「推送 1 個 commit」;網址以 - 開頭會被擋 |
| `run_timeout.py` | serve.py 指令逾時後能重連 |
| `ui_test.py`、`ui_ssh_test.py`、`ui_sync_test.mjs`、`ui_localsync_test.mjs`、`ui_logmore_test.mjs`、`ui_recent_test.mjs`、`ui_search_test.mjs`、`ui_ux_test.mjs`、`ui_bigrepo_test.mjs` | Playwright 實際點畫面(`ui_bigrepo_test`:分支很多、pack 很大、選到子資料夾;`ui_recent_test`:同名資料夾的「最近開過」;`ui_search_test`:20,000 個 commit 的搜尋整個歷史、停止、清空;`ui_ux_test`:暫存只重算那幾個檔案、復原(提示裡的按鈕、Ctrl+Z、操作紀錄)、歷史用鍵盤移動等體驗改善) |
| `ui_design_test.mjs [--report]` | 視覺品質:深色、淺色兩種主題的 9 個畫面,量每段看得到的文字和底色的對比(WCAG AA)、字級(不小於 12px)、按鈕和勾選框大小(至少 24×24);`--report` 只印數字 |
| `bench_search.mjs [N] [--remote]` | 不在 npm test 裡:量搜尋整個歷史的時間(預設 20,000 個 commit) |
| `ssh_password_test.py` | 真的 ssh 到 WSL 的 sshd(需要 openssh-server,會建立測試帳號 wgtest) |

## 限制(誠實說明)

- **Fetch / Pull / Push**:SSH 遠端模式由遠端主機的 git 執行;**本機資料夾模式要用 `python serve.py` 開啟**,第一次按同步時 serve.py 會在常用位置找出資料夾的完整路徑(找不到再自己填),之後由本機的 git 執行(認證用你電腦上現成的 SSH 金鑰 / credential helper)。電腦上沒有 git、或用 GitHub Pages 線上版時不能同步(瀏覽器直連 GitHub 會被 CORS 擋,設計見 docs/design-local-sync.md)。
- **指令逾時**:serve.py 執行的單一 git 指令超過 15 分鐘沒結束(例如網路卡住)會被中斷並提示,再按一次自動重連;可用環境變數 `WEBGIT_RUN_TIMEOUT`(秒)調整。
- **本機資料夾只支援桌機版 Chromium 系瀏覽器**(Chrome / Edge / Brave / Opera)。手機與 Firefox / Safari 沒有資料夾讀寫 API(SSH 遠端不受限)。
- **SSH 遠端**:主機要密碼時會跳出密碼欄,預設輸入一次後自動設定金鑰,之後免密碼;遠端需要 git 和一般的 Linux 指令(sh、head、cat)。
- 讀不到 repo 外的設定(`~/.gitconfig`、`~/.config/git/ignore`、系統 `core.autocrlf`),
  請在「⚙ 設定」裡填作者、autocrlf、全域忽略規則。
- 切換分支採保守策略:有未提交變更就拒絕(不做 git 的「可攜帶變更」判斷)。
- **merge / rebase / cherry-pick / revert / stash**:狀態檔與 git 相同位置與格式,可以和命令列混用。
  合併以檔案路徑為準、不偵測改名;不支援互動式 rebase、cherry-pick merge commit;
  工作目錄有未 commit 的修改時會請你先 commit 或 stash。
- **submodule**:只保留指標(gitlink),不會誤報變更、暫存或切換分支時也不會把它從 index 刪掉;不顯示 submodule 內部的變更。
- `.gitattributes` 的換行規則(`text`、`text=auto`、`eol=lf/crlf`、`binary`,含子目錄與 `.git/info/attributes`)照 git 處理。
- 未支援:`.gitattributes` 的 filter(含 Git LFS)、
  split index / sparse index(偵測到會拒絕寫入 index,不會弄壞 repo)。
