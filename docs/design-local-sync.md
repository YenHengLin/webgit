# 設計:本機資料夾模式的 fetch / pull / push

狀態:**方案 A 的第二種做法(File System Access 模式只把同步動作轉給 serve.py)已實作**(`web/localsync.js`、serve.py 的 `local:` 目標);方案 B 尚未評估。(SSH 遠端模式已完成,見 [3. 常用操作](03-常用操作.md)。)

## 問題

本機資料夾模式由 WASM 引擎讀寫 `.git`,沒有 git 程式可呼叫。瀏覽器直連 `https://github.com/...` 會被 CORS 擋(smart HTTP 端點不送 `Access-Control-Allow-Origin`),而且認證(token / credential helper)瀏覽器碰不到。

## 方案比較

| 方案 | 做法 | 優點 | 缺點 |
|---|---|---|---|
| A. serve.py 轉接本機 git | 瀏覽器用 File System Access 開的資料夾,伺服器端沒有路徑可用 → 需要使用者提供資料夾的**絕對路徑**,serve.py 在該路徑執行本機 git(等同 `WEBGIT_SSH_CMD=local`) | 完全沿用 CliRepo 的 fetch / pull / push 與測試;認證用本機現成的 credential helper / ssh-agent | 需要多輸入一次路徑;只有 serve.py 啟動時可用;serve.py 與瀏覽器讀同一個資料夾,要小心兩邊同時寫 index |
| B. serve.py 當 smart HTTP 反向代理 | `/api/git-proxy?url=...` 轉送 `info/refs`、`git-upload-pack`、`git-receive-pack`,瀏覽器用 WASM 實作協定(pkt-line、pack 解析 / 產生) | 不需要本機有 git | 要在核心實作 packfile 的解析(delta)與產生、認證、protocol v2;工作量大,認證也要自己處理 |
| C. 直接用 CORS 代理 | 第三方代理 | 最簡單 | token 經第三方,**不可接受** |

## 建議:分兩步

1. **先做 A**(小而可靠):
   - 開始畫面新增「以本機路徑開啟(使用 git 指令)」:輸入 `D:\project`,serve.py 以 `local` 模式開 session(`parse_target` 加 `local:` 前綴),整個專案改走 `CliRepo`(`fs.cli = true`)。本機有 git 的人立刻得到 fetch / pull / push 與 ahead/behind,連同 `.gitattributes`、hook、LFS 的完整支援。
   - 或在 File System Access 模式下,只把「同步」動作轉給 serve.py:使用者第一次按 Fetch / Pull / Push 時填入資料夾路徑(存在 localStorage),serve.py 在該路徑跑 git,完成後 WebGit 重新讀取。優點是平常仍用 WASM 引擎。
   - 安全:serve.py 只監聽 127.0.0.1,`/api/*` 已檢查 `X-WebGit` 標頭;路徑一律經 `quote_path`;不接受遠端來源。
2. **再評估 B**:只有在「使用者本機沒有 git」的需求出現時才做;需要核心支援 packfile 與 delta 的產生、認證另案設計(建議使用 GitHub device flow 或 fine-grained PAT,存在 serve.py 記憶體,不寫檔)。

## 與現有程式的關係

`CliRepo.fetch / pull / push / syncInfo` 已經只依賴 `fs.git(args)`,所以方案 A 只需要新增一種 `fs`(serve.py 的 `local` 轉接),不用改同步邏輯與 UI。
