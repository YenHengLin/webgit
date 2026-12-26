"""瀏覽器端 UI 測試(Playwright)。

資料夾選擇器無法自動化,所以把 Python 的檔案操作透過 expose_function 橋接成
與 web/fsa.js 相同介面的 fs 介面卡注入頁面,讓 UI 實際操作磁碟上的 git repo,
最後用真正的 git CLI 驗證結果。
用法: python tests/ui_test.py
"""
import base64, functools, http.server, os, shutil, socketserver, subprocess, sys, tempfile, threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
SHOTS = ROOT / "tests" / "screenshots"
ENV = {**os.environ, "GIT_AUTHOR_NAME": "T", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "T", "GIT_COMMITTER_EMAIL": "t@x"}

def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, env=ENV, capture_output=True, text=True, encoding="utf-8", check=True).stdout.strip()

def make_repo():
    d = Path(tempfile.mkdtemp(prefix="webgit-ui-"))
    git(d, "init", "-q", "-b", "main")
    git(d, "config", "core.autocrlf", "false")
    git(d, "config", "user.name", "Henry UI")
    git(d, "config", "user.email", "ui@test")
    (d / "README.md").write_text("# demo\n")
    (d / "src").mkdir()
    (d / "src/app.js").write_text("let a = 1;\nlet b = 2;\nconsole.log(a + b);\n")
    git(d, "add", "."); git(d, "commit", "-qm", "第一個 commit")
    git(d, "checkout", "-qb", "feature/login")
    (d / "login.js").write_text("export const login = () => true;\n")
    git(d, "add", "."); git(d, "commit", "-qm", "新增登入")
    git(d, "checkout", "-q", "main")
    git(d, "merge", "-q", "--no-ff", "feature/login", "-m", "Merge feature/login")
    (d / "src/app.js").write_text("let a = 1;\nlet b = 3;\nconsole.log(a + b);\n")
    git(d, "commit", "-qam", "改 b")
    git(d, "tag", "v0.1")
    # 工作區變更
    (d / "src/app.js").write_text("let a = 10;\nlet b = 3;\nconsole.log(a * b);\n")
    (d / "notes.txt").write_text("todo\n")
    return d

BRIDGE_JS = """
(() => {
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  window.bridgeFs = {
    read: async (p) => { const r = await window.py_read(p); return r === null ? null : unb64(r); },
    write: async (p, d) => window.py_write(p, b64(d)),
    remove: async (p) => window.py_remove(p),
    list: async (p) => window.py_list(p),
    stat: async (p) => window.py_stat(p),
  };
})();
"""

def main():
    repo = make_repo()
    SHOTS.mkdir(parents=True, exist_ok=True)
    abs_ = lambda p: repo / p if p else repo

    def py_read(p):
        f = abs_(p)
        return base64.b64encode(f.read_bytes()).decode() if f.is_file() else None
    def py_write(p, data):
        f = abs_(p); f.parent.mkdir(parents=True, exist_ok=True); f.write_bytes(base64.b64decode(data))
    def py_remove(p):
        f = abs_(p)
        shutil.rmtree(f) if f.is_dir() else f.unlink()
    def py_list(p):
        d = abs_(p)
        return [{"name": e.name, "kind": "dir" if e.is_dir() else "file"} for e in d.iterdir()] if d.is_dir() else []
    def py_stat(p):
        f = abs_(p)
        if not f.is_file(): return None
        s = f.stat(); return {"size": s.st_size, "mtimeMs": s.st_mtime * 1000}

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = functools.partial(Quiet, directory=str(WEB))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    failures = []
    def check(name, cond, detail=""):
        print(("  ✓ " if cond else "  ✗ ") + name + ("" if cond else f"  {detail}"))
        if not cond: failures.append(name)

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1500, "height": 900})
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        # 這裡用的靜態伺服器不是 serve.py,沒有 /api/ping(偵測 SSH 功能)→ 404 是預期的
        page.on("console", lambda m: m.type == "error" and "/api/ping" not in (m.location or {}).get("url", "") and errors.append(m.text))
        for name, fn in [("py_read", py_read), ("py_write", py_write), ("py_remove", py_remove), ("py_list", py_list), ("py_stat", py_stat)]:
            page.expose_function(name, fn)
        page.goto(f"http://127.0.0.1:{port}/index.html")
        page.wait_for_function("document.getElementById('wasm-state').textContent.startsWith('已載入')")
        check("WASM 在瀏覽器載入", True)
        page.screenshot(path=str(SHOTS / "0-welcome.png"))

        def open_repo():
            page.evaluate(BRIDGE_JS)
            page.evaluate("window.webgit.openWithFs(window.bridgeFs, 'demo-repo')")
            page.wait_for_selector("#app:not([hidden])")
            page.wait_for_function("document.querySelectorAll('#files li[data-path]').length > 0")
            page.wait_for_selector("#busy[hidden]", state="attached")

        def idle():
            page.wait_for_selector("#busy[hidden]", state="attached")

        def file_row(path, area="changes"):
            return page.locator(f"#files li[data-area='{area}'][data-path='{path}']")

        def area_paths(area):
            return page.locator(f"#files li[data-area='{area}']").evaluate_all("els => els.map(e => e.dataset.path)")

        open_repo()
        check("顯示目前分支 main", page.inner_text("#cur-branch") == "main", page.inner_text("#cur-branch"))
        branches = page.locator("#branches li .name").all_inner_texts()
        check("分支清單:所有分支 + 本機分支", branches == ["所有分支", "feature/login", "main"], branches)
        tags = page.locator("#tags li .name").evaluate_all("els => els.map(e => e.textContent)")
        check("標籤收在可展開的群組裡", tags == ["v0.1"] and not page.is_visible("#tags"), tags)

        # ---------- 左邊:「已暫存」與「變更」兩區
        check("有變更時預設選「未提交的變更」", "sel" in page.get_attribute("#wip-row", "class") and page.is_visible("#commit-form"))
        check("還沒暫存任何檔案時不顯示「已暫存」區(直接按「全部暫存並 Commit」就好)", area_paths("staged") == [] and page.locator("#files .fsec.staged").count() == 0)
        check("變更區列出修改檔與新檔案", area_paths("changes") == ["notes.txt", "src/app.js"], area_paths("changes"))
        check("新檔案標 U、修改標 M", file_row("notes.txt").locator(".st").inner_text() == "U" and file_row("src/app.js").locator(".st").inner_text() == "M")
        check("沒暫存時 Commit 按鈕是「全部暫存並 Commit」", page.is_enabled("#btn-commit") and page.inner_text("#commit-label") == "全部暫存並 Commit(2 個檔案)", page.inner_text("#commit-label"))
        check("自動顯示第一個檔案的 diff", "notes.txt" in page.inner_text("#diff-file"), page.inner_text("#diff-file"))

        # ---------- 右邊:diff 滿版(並排 / 單欄 / 行內標示 / 跳轉)
        file_row("src/app.js").click()
        page.wait_for_function("document.querySelector('#diff-file').textContent.includes('src/app.js')")
        page.wait_for_selector("#diff table.split")
        diff_text = page.inner_text("#diff")
        check("工作區 diff 顯示新舊內容", "let a = 10;" in diff_text and "let a = 1;" in diff_text, diff_text[:200])
        pair = page.evaluate("""() => [...document.querySelectorAll('#diff table.split tr.x')].map(tr => [...tr.children].filter(td => !td.classList.contains('act')).map(td => td.textContent))""")  # 不算最前面放逐行還原按鈕的那一格
        check("並排模式:同一列左舊右新", ["1", "let a = 1;", "1", "let a = 10;"] in pair, pair)
        marks = page.locator("#diff mark").all_inner_texts()
        check("行內只標出改動的字(1→10 標 0、+→* 標 * 和 +)", "0" in marks and "*" in marks and "+" in marks, marks)
        heads = page.locator("#diff .split-head span").all_inner_texts()
        check("並排有左右標題", heads == ["舊版", "新版"], heads)
        check("檔名與 +/- 統計在 diff 工具列", "+2" in page.inner_text("#diff-file") and "−2" in page.inner_text("#diff-file"))
        detail_top = page.evaluate("document.querySelector('.detail').getBoundingClientRect().top")
        tools_top = page.evaluate("document.querySelector('#diff-tools').getBoundingClientRect().top")
        check("diff 從右欄最上面開始(右欄滿版)", abs(tools_top - detail_top) < 2, (detail_top, tools_top))
        page.screenshot(path=str(SHOTS / "1-changes-diff.png"))
        page.locator("#hunk-next").click()
        check("下一處變更:顯示位置 1 / 1", page.inner_text("#hunk-pos") == "1 / 1", page.inner_text("#hunk-pos"))
        page.click("#mode-unified")
        page.wait_for_selector("#diff table.unified tr.a")
        order = page.evaluate("""() => [...document.querySelectorAll('#diff table.unified tr')].map(tr => tr.className.split(' ')[0]).join('')""")  # 只看第一個 class(可以逐行還原的列另外有 lr)
        check("切成單欄:刪除行在上、新增行在下", order == "dacda", order)
        page.screenshot(path=str(SHOTS / "1b-changes-unified.png"))
        page.keyboard.press("ArrowUp")  # 焦點在按鈕上,不影響
        file_row("src/app.js").focus()
        page.keyboard.press("ArrowUp")
        page.wait_for_function("document.querySelector('#diff-file').textContent.includes('notes.txt')")
        check("檔案清單可用上下鍵切換", True)
        file_row("src/app.js").click()
        page.wait_for_function("document.querySelector('#diff-file').textContent.includes('src/app.js')")

        # ---------- 版面:拖曳、收起歷史、摺疊分支、放大、記憶
        width = lambda sel: page.evaluate(f"document.querySelector('{sel}').getBoundingClientRect().width")
        c0, d0 = width(".center"), width(".detail")
        g = page.locator("#gut-center").bounding_box()
        page.mouse.move(g["x"] + g["width"] / 2, g["y"] + 300)
        page.mouse.down()
        page.mouse.move(g["x"] - 150, g["y"] + 300, steps=8)
        page.mouse.up()
        c1, d1 = width(".center"), width(".detail")
        check("拖曳分隔線:commit 列表變窄、diff 變寬", c1 < c0 - 100 and d1 > d0 + 100, (c0, c1, d0, d1))
        # 收起歷史:只留「分支+檔案」和 diff,檔案和 commit 框都還在
        page.click("#btn-toggle-history")
        check("收起歷史:中間的 commit 列表不見、diff 更寬", not page.is_visible(".center") and width(".detail") > d1 + 100, (width(".detail"), d1))
        check("收起歷史:左邊檔案清單與 commit 框仍在", page.is_visible("#files") and page.is_visible("#commit-msg"))
        page.screenshot(path=str(SHOTS / "1d-no-history.png"))
        # 摺疊分支清單:檔案清單往上補
        files_h0 = page.evaluate("document.querySelector('.files-pane').getBoundingClientRect().height")
        page.click("#refs-toggle")
        files_h1 = page.evaluate("document.querySelector('.files-pane').getBoundingClientRect().height")
        check("摺疊分支清單:分支不見、檔案區變高", not page.is_visible("#branches") and files_h1 > files_h0 + 60, (files_h0, files_h1))
        check("摺起來的分支標題顯示分支數", page.inner_text("#refs-summary") == "2", page.inner_text("#refs-summary"))
        page.click("#btn-focus")
        check("放大模式:只剩 diff", not page.is_visible(".sidebar") and not page.is_visible(".center") and width(".detail") > 1400)
        page.screenshot(path=str(SHOTS / "1c-diff-focus.png"))
        page.keyboard.press("Escape")
        check("Esc 離開放大模式(回到收起歷史的兩欄)", page.is_visible(".sidebar") and not page.is_visible(".center"))
        page.reload()
        page.wait_for_function("document.getElementById('wasm-state').textContent.startsWith('已載入')")
        open_repo()
        check("重新整理後記得單欄模式", page.locator("#diff table.unified").count() > 0 or page.locator("#diff table").count() == 0)
        check("重新整理後記得收起的歷史與摺疊的分支", not page.is_visible(".center") and not page.is_visible("#branches"))
        page.keyboard.press("h")
        check("按 H 展開歷史,並記得拖過的寬度", page.is_visible(".center") and abs(width(".center") - c1) < 4, (width(".center"), c1))
        page.keyboard.press("b")
        check("按 B 展開分支清單", page.is_visible("#branches"))
        page.dblclick("#gut-center")
        check("雙擊分隔線還原預設寬度", abs(width(".center") - c0) < 40, (width(".center"), c0))
        file_row("src/app.js").click()
        page.wait_for_selector("#diff table")
        page.click("#mode-split")
        page.wait_for_selector("#diff table.split")

        # ---------- 暫存 / 取消暫存 / 部分暫存,然後 commit
        staged_sel = "#files li[data-area='staged'][data-path='src/app.js']"
        file_row("src/app.js").locator("button[title='暫存']").click()
        page.wait_for_selector(staged_sel)
        idle()
        check("按 ＋ 後移到已暫存區", area_paths("staged") == ["src/app.js"] and "src/app.js" not in area_paths("changes"))
        check("git 看到已暫存", git(repo, "status", "--porcelain", "src/app.js") == "M  src/app.js", git(repo, "status", "--porcelain"))
        check("Commit 按鈕顯示已暫存幾個檔案", page.inner_text("#commit-label") == "Commit 1 個已暫存的檔案" and page.is_enabled("#btn-commit"), page.inner_text("#commit-label"))
        check("暫存後 diff 跟著檔案到已暫存區,並標出「已暫存」", "src/app.js" in page.inner_text("#diff-file") and "已暫存" in page.inner_text("#diff-file") and "sel" in page.get_attribute(staged_sel, "class"))
        page.locator(staged_sel).locator("button[title='取消暫存']").click()
        page.wait_for_selector("#files li[data-area='changes'][data-path='src/app.js']")
        idle()
        check("按 − 取消暫存(git 顯示 ' M')", git(repo, "status", "--porcelain", "src/app.js") == "M src/app.js", git(repo, "status", "--porcelain"))
        # 部分暫存:暫存後再改一次,同一個檔案會同時出現在兩區,各自的 diff 不同
        file_row("src/app.js").locator("button[title='暫存']").click()
        page.wait_for_selector(staged_sel)
        idle()
        (repo / "src/app.js").write_text("let a = 10;\nlet b = 3;\nconsole.log(a * b);\n// 第二次修改\n", encoding="utf-8")
        page.click("#btn-refresh")
        page.wait_for_selector("#files li[data-area='changes'][data-path='src/app.js']")
        idle()
        check("部分暫存:同一個檔案同時出現在兩區", "src/app.js" in area_paths("staged") and "src/app.js" in area_paths("changes"))
        page.locator(staged_sel).click()
        page.wait_for_function("document.querySelector('#diff-file').textContent.includes('已暫存')")
        idle()
        staged_diff = page.inner_text("#diff")
        file_row("src/app.js").click()
        page.wait_for_function("document.querySelector('#diff-file').textContent.includes('未暫存')")
        idle()
        changes_diff = page.inner_text("#diff")
        check("已暫存的 diff 只有第一次修改(HEAD → 暫存區)", "let a = 10;" in staged_diff and "第二次修改" not in staged_diff, staged_diff[:200])
        check("變更的 diff 只有第二次修改(暫存區 → 工作檔)", "第二次修改" in changes_diff and "let a = 1;" not in changes_diff, changes_diff[:200])
        page.screenshot(path=str(SHOTS / "1e-partial-staged.png"))
        file_row("src/app.js").dblclick()
        page.wait_for_function("!document.querySelector(\"#files li[data-area='changes'][data-path='src/app.js']\")")
        idle()
        check("點兩下檔案 = 暫存(兩區合回一個)", area_paths("staged") == ["src/app.js"] and git(repo, "status", "--porcelain", "src/app.js") == "M  src/app.js", git(repo, "status", "--porcelain"))
        page.fill("#commit-msg", "從瀏覽器 commit\n\n用 WebGit 測試")
        msg_h = page.evaluate("document.getElementById('commit-msg').getBoundingClientRect().height")
        check("commit 訊息框會隨內容長高(3 行)", msg_h > 55, msg_h)
        page.click("#btn-commit")
        page.wait_for_function("!document.querySelector(\"#files li[data-path='src/app.js']\")")
        idle()
        check("commit 寫入 git", git(repo, "log", "-1", "--format=%s|%an") == "從瀏覽器 commit|Henry UI", git(repo, "log", "-1", "--format=%s|%an"))
        try:
            git(repo, "fsck", "--strict", "--no-progress"); check("git fsck 通過", True)
        except subprocess.CalledProcessError as e:
            check("git fsck 通過", False, e.stderr)

        # ---------- 中間:commit 列表 + 依分支篩選
        page.click("#branches li:has-text('所有分支')")
        page.wait_for_function("document.querySelectorAll('#log .row').length >= 5")
        idle()
        rows = page.locator("#log .row .msg").all_inner_texts()
        check("所有分支:列出 5 個 commit(含 merge)", len(rows) == 5, rows)
        check("最新 commit 在最上面且帶分支標籤", "main" in rows[0] and "從瀏覽器 commit" in rows[0], rows[0])
        oids = page.locator("#log .row .meta.mono").all_inner_texts()
        real = [x[:7] for x in git(repo, "rev-list", "--all").splitlines()]
        pos = {o: i for i, o in enumerate(oids)}
        ok_topo = all(pos[git(repo, "rev-parse", "--short=7", p)] > pos[o]
                      for o in oids for p in git(repo, "log", "-1", "--format=%P", o).split())
        check("歷史順序:child 一定在 parent 之前", ok_topo and sorted(oids) == sorted(real), oids)
        check("線圖有分叉(merge 產生第二條 lane)", page.locator("#log .row > svg circle").count() == 5 and page.evaluate("Math.max(...[...document.querySelectorAll('#log .row > svg circle')].map(c => +c.getAttribute('cx')))") > 10)
        head_rows = page.locator("#log .row.head-row .msg").all_inner_texts()
        check("目前所在的 commit 標示「目前位置」", len(head_rows) == 1 and "目前位置" in head_rows[0] and "從瀏覽器 commit" in head_rows[0], head_rows)
        page.click("#branches li:has-text('feature/login')")
        page.wait_for_function("document.querySelectorAll('#log .row').length === 2")
        idle()
        check("左鍵點分支:只切換顯示,不跳操作選單", not page.is_visible("#menu") and not page.is_visible("#dlg-op"))
        page.locator("#branches li", has_text="feature/login").click(button="right")
        page.wait_for_selector("#menu:not([hidden])")
        check("右鍵分支:打開操作選單(合併 / rebase / 切換…)", "把 feature/login 合併到 main" in page.inner_text("#menu") and "把 main rebase 到 feature/login 上" in page.inner_text("#menu"), page.inner_text("#menu"))
        box_menu, box_side = page.locator("#menu").bounding_box(), page.locator(".sidebar").bounding_box()
        box_li = page.locator("#branches li", has_text="feature/login").bounding_box()
        check("右鍵選單出現在滑鼠的位置(分支那一列旁邊)", abs(box_menu["y"] - (box_li["y"] + box_li["height"] / 2)) < 40 and box_menu["x"] < box_side["x"] + box_side["width"], (box_menu, box_li))
        page.screenshot(path=str(SHOTS / "6-branch-menu.png"))
        page.keyboard.press("Escape")
        check("Esc 關掉選單", not page.is_visible("#menu"))
        frows = page.locator("#log .row .msg").all_inner_texts()
        check("點 feature/login:只顯示它的 commit", any("新增登入" in r for r in frows) and any("第一個 commit" in r for r in frows), frows)
        check("看別的分支時不顯示「未提交的變更」", not page.is_visible("#wip-row"))
        check("篩選中的分支反白", "active" in page.locator("#branches li", has_text="feature/login").get_attribute("class"))
        check("搜尋框提示目前看的分支", "feature/login" in page.get_attribute("#log-filter", "placeholder"))
        page.click("#branches li:has-text('main')")
        page.wait_for_function("document.querySelectorAll('#log .row').length === 5")
        idle()
        check("左鍵點目前分支:不跳選單", not page.is_visible("#menu"))
        page.locator("#branches li", has_text="main").click(button="right")
        page.wait_for_selector("#menu:not([hidden])")
        check("右鍵目前分支的選單:沒有合併自己,但可以 stash", "合併到" not in page.inner_text("#menu") and "Stash 目前的修改" in page.inner_text("#menu"), page.inner_text("#menu"))
        page.keyboard.press("Escape")
        check("點目前分支 main:回到 main 的 commit 並顯示未提交的變更", page.is_visible("#wip-row"))

        # 點 commit:左邊變成它的檔案,右邊 diff
        page.locator("#log .row", has_text="改 b").click()
        page.wait_for_function("document.querySelector('#files .fsec-head h3')?.textContent.startsWith('改過的檔案')")
        idle()
        check("點 commit:左邊只列它改過的檔案(標題、作者已經在中間的歷史裡,不重複)", "src/app.js" in page.inner_text("#files") and not page.is_visible("#commit-form")
              and not page.is_visible("#sel-head") and "改 b" not in page.inner_text("#files"))
        check("點 commit:右邊直接顯示 diff", "src/app.js" in page.inner_text("#diff-file") and page.locator("#diff table").count() > 0)
        # 舊 commit 的檔案是唯讀的:不能有暫存/捨棄按鈕,點兩下與空白鍵也不能動到工作目錄
        (repo / "src/app.js").write_text("// 還沒 commit 的修改\n", encoding="utf-8")
        page.click("#btn-refresh")
        idle()
        before = git(repo, "status", "--porcelain")
        commit_file = page.locator("#files li[data-area='commit'][data-path='src/app.js']")
        check("舊 commit 的檔案列沒有多餘文字(例如 0)", "".join(commit_file.inner_text().split()) == "Msrc/app.js", repr(commit_file.inner_text()))
        check("舊 commit 的檔案沒有暫存/捨棄按鈕", commit_file.count() == 1 and commit_file.locator("button").count() == 0,
              commit_file.locator("button").evaluate_all("bs => bs.map(b => b.title)") if commit_file.count() else "找不到檔案")
        commit_file.dblclick()
        commit_file.focus()
        page.keyboard.press(" ")
        idle()
        check("在舊 commit 的檔案上點兩下/按空白鍵,工作目錄不受影響", git(repo, "status", "--porcelain") == before
              and (repo / "src/app.js").read_text(encoding="utf-8") == "// 還沒 commit 的修改\n", (before, git(repo, "status", "--porcelain")))
        git(repo, "checkout", "--", "src/app.js")
        page.click("#btn-refresh")
        idle()
        check("點的 commit 反白", "sel" in page.locator("#log .row", has_text="改 b").get_attribute("class"))
        page.screenshot(path=str(SHOTS / "2-history.png"))
        page.emulate_media(color_scheme="dark")
        page.screenshot(path=str(SHOTS / "2-history-dark.png"))
        page.click("#wip-row")
        page.wait_for_selector("#commit-form:not([hidden])")
        idle()
        page.screenshot(path=str(SHOTS / "1-changes-dark.png"))
        page.emulate_media(color_scheme="light")
        check("點「未提交的變更」回到可以 commit 的畫面", page.is_visible("#commit-msg") and "notes.txt" in page.inner_text("#files"))

        # 鍵盤:選到檔案按空白鍵暫存;再用「全部取消暫存 / 全部暫存」
        file_row("notes.txt").focus()
        page.keyboard.press(" ")
        page.wait_for_selector("#files li[data-area='staged'][data-path='notes.txt']")
        idle()
        check("空白鍵暫存新檔案", git(repo, "status", "--porcelain") == "A  notes.txt", git(repo, "status", "--porcelain"))
        page.click("#files .fsec.staged .fsec-head button")
        page.wait_for_selector("#files li[data-area='changes'][data-path='notes.txt']")
        idle()
        check("全部取消暫存", git(repo, "status", "--porcelain") == "?? notes.txt", git(repo, "status", "--porcelain"))
        page.click("#files .fsec.changes .fsec-head button")
        page.wait_for_selector("#files li[data-area='staged'][data-path='notes.txt']")
        idle()
        check("全部暫存:新檔案也一起暫存", git(repo, "status", "--porcelain") == "A  notes.txt", git(repo, "status", "--porcelain"))
        page.fill("#commit-msg", "add notes")
        page.click("#btn-commit")
        page.wait_for_function("document.querySelectorAll('#files li[data-path]').length === 0")
        idle()
        check("乾淨時檔案清單說明沒有修改", "沒有修改" in page.inner_text("#files"), page.inner_text("#files"))

        # 建立分支並切換(頁內對話框)
        dialog_msgs = []  # 瀏覽器內建的 confirm / alert 不應該出現(都改用 WebGit 自己的對話框)
        def on_dialog(d):
            dialog_msgs.append(d.message)
            d.dismiss()
        page.on("dialog", on_dialog)
        page.click("#btn-new-branch")
        page.wait_for_selector("#dlg-branch[open]")
        page.fill("#branch-name", "bad name")
        check("分支名稱不合法時顯示錯誤並停用按鈕", page.is_visible("#branch-err") and page.is_disabled("#branch-ok"))
        page.fill("#branch-name", "main")
        check("分支已存在時提示", "已經有" in page.inner_text("#branch-err"))
        page.fill("#branch-name", "web/new-ui")
        check("合法名稱可以送出", page.is_enabled("#branch-ok") and not page.is_visible("#branch-err"))
        page.screenshot(path=str(SHOTS / "2b-new-branch-dialog.png"))
        page.click("#branch-ok")
        page.wait_for_function("document.getElementById('cur-branch').textContent === 'web/new-ui'")
        check("建立並切換到 web/new-ui", git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "web/new-ui")

        page.locator("#branches li", has_text="feature/login").dblclick()
        page.wait_for_function("document.getElementById('cur-branch').textContent === 'feature/login'")
        idle()
        check("雙擊切換到 feature/login", git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "feature/login")
        check("切換後 git 工作區乾淨", git(repo, "status", "--porcelain") == "", git(repo, "status", "--porcelain"))
        check("切換後 notes.txt 不存在(屬於其他分支)", not (repo / "notes.txt").exists())
        page.screenshot(path=str(SHOTS / "3-switched.png"))

        # ---------- merge 衝突:在 WebGit 裡逐處選擇 / 手動編輯 / 整個檔案選一邊,然後完成合併
        def wtext(name, text):
            (repo / name).write_text(text, encoding="utf-8", newline="\n")
        conf = lambda t, r: f"name = app\ntimeout = {t}\na\nb\nc\nd\ne\nretries = {r}\nend\n"
        wtext("conf.txt", conf(10, 1)); git(repo, "add", "conf.txt"); git(repo, "commit", "-qm", "add conf")   # 在 feature/login
        git(repo, "checkout", "-q", "web/new-ui"); git(repo, "merge", "-q", "--no-edit", "feature/login")
        wtext("conf.txt", conf(30, 3)); wtext("README.md", "# ui side\n"); git(repo, "commit", "-qam", "ui 改設定")
        git(repo, "checkout", "-q", "feature/login")
        wtext("conf.txt", conf(60, 5)); wtext("README.md", "# feature side\n"); git(repo, "commit", "-qam", "feature 改設定")
        git(repo, "checkout", "-q", "web/new-ui")
        subprocess.run(["git", "merge", "feature/login"], cwd=repo, env=ENV, capture_output=True)
        page.click("#btn-refresh")
        page.wait_for_selector("#merge-banner:not([hidden])")
        idle()
        page.click("#wip-row")
        idle()
        check("UI 顯示合併中提示", "合併進行中" in page.inner_text("#merge-banner"))
        check("commit 訊息自動帶入 MERGE_MSG", "Merge branch 'feature/login'" in page.input_value("#commit-msg"), page.input_value("#commit-msg"))
        check("兩個衝突檔標 C、排在變更區最上面", area_paths("changes")[:2] == ["README.md", "conf.txt"]
              and all(page.locator(f"#files li[data-area='changes'][data-path='{p}'] .st").inner_text() == "C" for p in ["README.md", "conf.txt"]), area_paths("changes"))
        check("衝突檔不會被誤列在已暫存區", "README.md" not in area_paths("staged") and "conf.txt" not in area_paths("staged"), area_paths("staged"))
        check("沒有已暫存的檔案時不顯示「已暫存」區(也就不會有「已暫存 0」)", page.locator("#files .fsec.staged").count() == 0)
        msg_box_h = page.evaluate("document.getElementById('commit-msg').getBoundingClientRect().height")
        check("帶入的合併訊息完整顯示(訊息框有長高)", msg_box_h > 45, msg_box_h)

        # 還有衝突標記就按 ＋:先警告,選「取消」就不暫存
        file_row("conf.txt").locator("button[title='暫存']").click()
        page.wait_for_selector("#dlg-op[open]")
        check("暫存仍有衝突標記的檔案會先警告", "衝突標記" in page.inner_text("#op-body") and "conf.txt" in page.inner_text("#op-body") and page.inner_text("#op-ok") == "仍要標記為已解決", page.inner_text("#op-body"))
        check("警告預設停在「取消」", page.evaluate("document.activeElement.value") == "cancel")
        page.click("#dlg-op button[value=cancel]")
        idle()
        check("警告選取消:檔案仍在衝突中", git(repo, "ls-files", "-u", "conf.txt") != "")

        # 逐處選擇
        file_row("conf.txt").click()
        page.wait_for_selector("#diff .cblock")
        idle()
        check("右邊變成解衝突畫面:2 處衝突", page.locator("#diff .cblock").count() == 2 and "共 2 處衝突，已選 0 處" in page.inner_text(".resolve-status"), page.inner_text(".resolve-status"))
        check("每處並排顯示目前的與傳入的", "timeout = 30" in page.inner_text("#diff .cblock >> nth=0 >> .cside.ours")
              and "timeout = 60" in page.inner_text("#diff .cblock >> nth=0 >> .cside.theirs")
              and "web/new-ui" in page.inner_text("#diff .cblock >> nth=0 >> .cside.ours .cside-head")
              and "feature/login" in page.inner_text("#diff .cblock >> nth=0 >> .cside.theirs .cside-head"))
        check("還沒選完不能儲存", page.is_disabled("#btn-resolve-save"))
        page.screenshot(path=str(SHOTS / "5-conflict-resolver.png"))
        page.locator("#diff .cblock >> nth=0").locator("button[data-choice='theirs']").click()
        check("選了第 1 處:顯示結果與「已選：用傳入的」", "已選 1 處" in page.inner_text(".resolve-status")
              and "已選：用傳入的" in page.inner_text("#diff .cblock >> nth=0") and "timeout = 60" in page.inner_text("#diff .cblock >> nth=0 >> .cresult"))
        page.locator("#diff .cblock >> nth=0").locator("text=重新選擇").click()
        check("可以重新選擇", "已選 0 處" in page.inner_text(".resolve-status"))
        page.locator("#diff .cblock >> nth=0").locator("button[data-choice='theirs']").click()
        page.locator("#diff .cblock >> nth=1").locator("button[data-choice='edit']").click()
        page.fill("#diff .cedit", "retries = 9")
        page.locator("#diff .cblock >> nth=1").locator("button:has-text('套用')").click()
        check("手動編輯後全部選完,可以儲存", "已選 2 處" in page.inner_text(".resolve-status") and page.is_enabled("#btn-resolve-save"))
        page.screenshot(path=str(SHOTS / "5b-conflict-resolved.png"))
        page.click("#btn-resolve-save")
        page.wait_for_selector("#files li[data-area='staged'][data-path='conf.txt']")
        idle()
        check("儲存後檔案內容 = 選擇的結果", (repo / "conf.txt").read_text(encoding="utf-8") == conf(60, 9), (repo / "conf.txt").read_text(encoding="utf-8"))
        check("儲存後已暫存、不再衝突", git(repo, "ls-files", "-u", "conf.txt") == "" and "conf.txt" in area_paths("staged"))

        # 整個檔案選一邊
        file_row("README.md").click()
        page.wait_for_selector("#diff .cblock")
        idle()
        page.click("#diff button[data-whole='theirs']")
        page.wait_for_selector("#dlg-op[open]")
        page.click("#op-ok")
        page.wait_for_selector("#files li[data-area='staged'][data-path='README.md']")
        idle()
        check("整個用傳入的:內容 = 傳入的版本並已暫存", (repo / "README.md").read_text(encoding="utf-8") == "# feature side\n" and git(repo, "ls-files", "-u") == "")
        page.click("#btn-commit")
        page.wait_for_selector("#merge-banner[hidden]", state="attached")
        idle()
        check("UI commit 產生 merge commit(2 個 parent)", len(git(repo, "log", "-1", "--format=%P").split()) == 2, git(repo, "log", "-1", "--format=%P"))
        check("merge commit 內容 = 解衝突的結果", git(repo, "show", "HEAD:conf.txt") == conf(60, 9).strip() and git(repo, "show", "HEAD:README.md") == "# feature side")
        check("merge 完成後 git 工作區乾淨", git(repo, "status", "--porcelain") == "", git(repo, "status", "--porcelain"))
        try:
            git(repo, "fsck", "--strict", "--no-progress"); check("解衝突後 fsck 通過", True)
        except subprocess.CalledProcessError as e:
            check("解衝突後 fsck 通過", False, e.stderr)
        page.screenshot(path=str(SHOTS / "4-after-merge.png"))

        # ---------- 圖形化操作:點分支跳選單 → 合併 / rebase;右鍵 commit → cherry-pick;展開區 → revert;stash
        def menu_click(label):
            page.wait_for_selector("#menu:not([hidden])")
            page.locator("#menu .menu-item", has_text=label).click()
        def confirm_op(text=None, box=None):
            page.wait_for_selector("#dlg-op[open]")
            if text is not None: page.fill("#op-input", text)
            if box is not None: page.set_checked("#op-check", box)
            seq = page.evaluate("window.webgit.state.opSeq || 0")
            page.click("#op-ok")
            page.wait_for_function(f"(window.webgit.state.opSeq || 0) > {seq}")  # 等操作跑完、畫面重新整理
            idle()
        def refresh_ui():
            page.click("#btn-refresh"); idle()
        def branch(name):
            return page.locator(f"#branches li[data-ref='refs/heads/{name}']")

        # 1) 合併:點 topic 分支 → 選單「把 topic 合併到 web/new-ui」
        git(repo, "checkout", "-qb", "topic")
        wtext("topic.txt", "topic 1\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "topic 第一步")
        wtext("topic.txt", "topic 2\n"); git(repo, "commit", "-qam", "topic 第二步")
        git(repo, "checkout", "-q", "web/new-ui")
        wtext("ui.txt", "ui\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "ui 第三步")
        refresh_ui()
        # 複選:勾兩個分支一起看
        branch("topic").click(); idle()
        msgs = lambda: page.locator("#log .row .msg").all_inner_texts()
        check("點 topic:只看 topic(沒有 web/new-ui 的 commit)", any("topic 第二步" in m for m in msgs()) and not any("ui 第三步" in m for m in msgs()) and not page.is_visible("#menu"), msgs())
        branch("web/new-ui").locator(".ref-check").click(); idle()
        check("再勾 web/new-ui:兩個分支的 commit 一起顯示", any("topic 第二步" in m for m in msgs()) and any("ui 第三步" in m for m in msgs()), msgs())
        check("勾選的兩個分支都反白、勾選框打勾", all("active" in branch(b).get_attribute("class") and branch(b).locator(".ref-check").get_attribute("aria-checked") == "true" for b in ["topic", "web/new-ui"]))
        check("搜尋框提示寫出兩個分支", all(b in page.get_attribute("#log-filter", "placeholder") for b in ["topic", "web/new-ui"]), page.get_attribute("#log-filter", "placeholder"))
        page.screenshot(path=str(SHOTS / "6b-multi-branch.png"))
        branch("topic").click(modifiers=["Control"]); idle()
        check("Ctrl+點 topic:取消勾選,剩 web/new-ui", not any("topic 第二步" in m for m in msgs()) and any("ui 第三步" in m for m in msgs()) and "active" not in branch("topic").get_attribute("class"), msgs())
        branch("topic").click(modifiers=["Control"]); idle()
        check("Ctrl+點 topic:再加回來", any("topic 第二步" in m for m in msgs()) and any("ui 第三步" in m for m in msgs()), msgs())
        page.click("#branches li:has-text('所有分支')"); idle()
        check("「所有分支」照舊:勾選清空、看全部", page.locator("#branches .ref-check[aria-checked='true']").count() == 0 and "active" in page.locator("#branches li", has_text="所有分支").get_attribute("class"))
        branch("topic").click(button="right")
        menu_click("把 topic 合併到 web/new-ui")
        page.wait_for_selector("#dlg-op[open]")
        check("合併前先跳確認框說明會發生什麼", "把 topic 合併到 web/new-ui" in page.inner_text("#op-title") and "沒有衝突就直接完成" in page.inner_text("#op-body"))
        confirm_op()
        check("UI 合併:產生 merge commit,訊息和 git 一樣", git(repo, "log", "-1", "--format=%s") == "Merge branch 'topic' into web/new-ui"
              and len(git(repo, "log", "-1", "--format=%P").split()) == 2 and git(repo, "status", "--porcelain") == "" and (repo / "topic.txt").exists(),
              git(repo, "log", "-1", "--format=%s|%P"))
        page.wait_for_selector("#log .row-detail")
        idle()
        check("合併完成後選到新的 merge commit,並在歷史裡往下展開說明", "Merge branch 'topic' into web/new-ui" in page.inner_text("#log .row-detail .rd-title")
              and page.locator("#log .row.sel + .row-detail").count() == 1)
        check("展開區有完整 hash、作者與 parent 連結", git(repo, "rev-parse", "HEAD") in page.inner_text("#log .row-detail") and page.locator("#log .row-detail .rd-meta button.link").count() == 2)
        check("展開區延續線圖(2 條線穿過)", page.locator("#log .row-detail svg.rd-lanes line").count() >= 1)
        check("左邊說明區與 diff 工具列沒有多出 undefined / null 文字", not any(w in page.inner_text("#sel-head") + page.inner_text("#diff-file") for w in ["undefined", "null", "false"]),
              (page.inner_text("#sel-head"), page.inner_text("#diff-file")))
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / "7-inline-detail.png"))

        # 2) 長說明的 commit:展開區顯示全文;左邊不重複顯示說明;再點一次收合
        long_body = "\n".join(f"第 {i} 行說明:這次改動的背景與細節" for i in range(1, 16))
        wtext("long.txt", "x\n"); git(repo, "add", "."); git(repo, "commit", "-qm", f"一個說明很長的 commit\n\n{long_body}")
        refresh_ui()
        page.locator("#log .row", has_text="一個說明很長的 commit").click()
        page.wait_for_selector("#log .row-detail .rd-body")
        idle()
        check("展開區顯示完整的多行說明", "第 15 行說明" in page.inner_text("#log .row-detail .rd-body"))
        check("左邊不重複顯示說明、沒有說明區的拖曳把手,檔案清單從左欄上方開始", not page.is_visible("#sel-head") and not page.is_visible("#gut-head")
              and "第 15 行說明" not in page.inner_text("#files") and "long.txt" in page.inner_text("#files"))
        page.screenshot(path=str(SHOTS / "7b-long-commit.png"))
        page.locator("#log .row", has_text="一個說明很長的 commit").click()
        check("再點一次同一個 commit:收合說明,左邊仍然只有檔案", page.locator("#log .row-detail").count() == 0 and not page.is_visible("#sel-head") and "long.txt" in page.inner_text("#files"))
        page.click("#wip-row"); idle()
        check("回到未提交的變更:左上顯示「未提交的變更」", page.is_visible("#sel-head") and "未提交的變更" in page.inner_text("#sel-head") and not page.is_visible("#gut-head"))

        # 3) cherry-pick:看所有分支,在別的分支的 commit 上按右鍵
        git(repo, "checkout", "-qb", "hotfix", "main")
        wtext("fix.txt", "fix\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "hotfix 修正", "--author", "Alice <alice@x>")
        git(repo, "checkout", "-q", "web/new-ui")
        refresh_ui()
        page.click("#branches li:has-text('所有分支')"); idle()
        page.locator("#log .row", has_text="hotfix 修正").click(button="right")
        page.wait_for_selector("#menu:not([hidden])")
        check("右鍵 commit:選單有 cherry-pick / revert / 合併 / rebase", all(x in page.inner_text("#menu") for x in ["Cherry-pick 到 web/new-ui", "Revert", "把這個 commit 合併到 web/new-ui", "rebase 到這個 commit 上"]), page.inner_text("#menu"))
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / "7c-commit-menu.png"))
        menu_click("Cherry-pick 到 web/new-ui")
        confirm_op()
        check("UI cherry-pick:複製到目前分支,保留原作者", git(repo, "log", "-1", "--format=%s|%an") == "hotfix 修正|Alice" and (repo / "fix.txt").exists()
              and git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "web/new-ui", git(repo, "log", "-1", "--format=%s|%an"))

        # 4) revert:用展開區的按鈕
        page.wait_for_selector("#log .row-detail")
        idle()
        page.locator("#log .row-detail button", has_text="Revert").click()
        confirm_op()
        check("UI revert:新增抵銷的 commit", git(repo, "log", "-1", "--format=%s") == 'Revert "hotfix 修正"' and not (repo / "fix.txt").exists() and git(repo, "status", "--porcelain") == "",
              git(repo, "log", "-1", "--format=%s"))

        # 5) rebase 有衝突:停下來 → 解衝突 → 「繼續 Rebase」
        git(repo, "checkout", "-qb", "rb")
        wtext("conf.txt", conf(99, 9)); git(repo, "commit", "-qam", "rb 改 timeout")
        wtext("rb.txt", "rb\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "rb 新檔")
        git(repo, "checkout", "-q", "web/new-ui")
        wtext("conf.txt", conf(77, 7)); git(repo, "commit", "-qam", "ui 改 timeout")
        git(repo, "checkout", "-q", "rb")
        refresh_ui()
        branch("web/new-ui").click(button="right")
        menu_click("把 rb rebase 到 web/new-ui 上")
        page.wait_for_selector("#dlg-op[open]")
        check("rebase 前提醒 hash 會改變", "hash 會改變" in page.inner_text("#op-body"))
        confirm_op()
        page.wait_for_selector("#merge-banner:not([hidden])")
        idle()
        banner = page.inner_text("#merge-banner")
        check("rebase 衝突:提示第幾個 commit、可以略過或放棄", "Rebase 進行中：第 1 / 2 個 commit「rb 改 timeout」" in banner and "略過這個 commit" in banner and "放棄 rebase" in banner, banner)
        check("rebase 衝突:git 也認得", "rebase in progress" in git(repo, "status"))
        check("rebase 衝突:按鈕變成「繼續 Rebase」,解決前不能按", "繼續 Rebase(1 / 2)" in page.inner_text("#commit-label") and page.is_disabled("#btn-commit"), page.inner_text("#commit-label"))
        check("rebase 衝突:訊息帶入原 commit 的訊息", page.input_value("#commit-msg") == "rb 改 timeout", page.input_value("#commit-msg"))
        file_row("conf.txt").click()
        page.wait_for_selector("#diff .cblock")
        idle()
        check("rebase 衝突:解衝突畫面標出「新的基底」與被搬的 commit", "新的基底" in page.inner_text("#diff .cside.ours .cside-head") and "rb 改 timeout" in page.inner_text("#diff .cside.theirs .cside-head"), page.inner_text("#diff .csides"))
        page.screenshot(path=str(SHOTS / "8-rebase-conflict.png"))
        page.click("#diff button[data-whole='theirs']")
        page.wait_for_selector("#dlg-op[open]")
        page.click("#op-ok")
        page.wait_for_selector("#files li[data-area='staged'][data-path='conf.txt']")
        idle()
        check("解完衝突後可以按「繼續 Rebase」", page.is_enabled("#btn-commit"))
        seq = page.evaluate("window.webgit.state.opSeq || 0")
        page.click("#btn-commit")
        page.wait_for_function(f"(window.webgit.state.opSeq || 0) > {seq}")
        idle()
        check("UI rebase 完成:兩個 commit 接在 web/new-ui 後面", git(repo, "log", "--format=%s", "web/new-ui..rb") == "rb 新檔\nrb 改 timeout"
              and git(repo, "merge-base", "rb", "web/new-ui") == git(repo, "rev-parse", "web/new-ui") and git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "rb",
              git(repo, "log", "--format=%s", "web/new-ui..rb"))
        check("UI rebase 完成:內容是解好的版本、工作目錄乾淨", "timeout = 99" in git(repo, "show", "rb:conf.txt") and git(repo, "status", "--porcelain") == "" and not (repo / ".git/rebase-merge").exists())

        # 6) 合併有衝突時「放棄合併」
        git(repo, "checkout", "-q", "web/new-ui"); wtext("conf.txt", conf(55, 5)); git(repo, "commit", "-qam", "ui 再改"); git(repo, "checkout", "-q", "rb")
        before = git(repo, "rev-parse", "HEAD")
        refresh_ui()
        branch("web/new-ui").click(button="right")
        menu_click("把 web/new-ui 合併到 rb")
        confirm_op()
        page.wait_for_selector("#merge-banner:not([hidden])")
        idle()
        check("UI 合併有衝突:停下來並提示", "合併進行中" in page.inner_text("#merge-banner") and git(repo, "ls-files", "-u") != "")
        page.locator("#merge-banner button", has_text="放棄合併").click()
        page.wait_for_selector("#dlg-op[open]")
        check("放棄前警告衝突檔裡的修改會不見", "會不見" in page.inner_text("#op-body") and "danger-btn" in page.get_attribute("#op-ok", "class"))
        confirm_op()
        check("放棄合併:回到合併前、工作目錄乾淨", git(repo, "rev-parse", "HEAD") == before and git(repo, "status", "--porcelain") == "" and not (repo / ".git/MERGE_HEAD").exists() and page.is_hidden("#merge-banner"))

        # 6b) cherry-pick 有衝突、解到一半 →「放棄 cherry-pick」
        page.click("#branches li:has-text('所有分支')"); idle()
        page.locator("#log .row", has_text="ui 再改").first.click(button="right")
        menu_click("Cherry-pick 到 rb")
        confirm_op()
        page.wait_for_selector("#merge-banner:not([hidden])")
        idle()
        wtext("conf.txt", "解到一半\n")  # 使用者已經改了一部分
        refresh_ui()
        check("cherry-pick 有衝突:提示列有「放棄 cherry-pick」", "Cherry-pick 進行中" in page.inner_text("#merge-banner") and page.locator("#merge-banner button", has_text="放棄 cherry-pick").count() == 1, page.inner_text("#merge-banner"))
        page.screenshot(path=str(SHOTS / "8-abort-cherry-pick.png"))
        page.locator("#merge-banner button", has_text="放棄 cherry-pick").click()
        confirm_op()
        check("放棄 cherry-pick:回到開始前、解到一半的修改也還原", git(repo, "rev-parse", "HEAD") == before and git(repo, "status", "--porcelain") == ""
              and not (repo / ".git/CHERRY_PICK_HEAD").exists() and page.is_hidden("#merge-banner"), git(repo, "status", "--porcelain"))

        # 6c) rebase 停在衝突 →「放棄 rebase」:分支回到 rebase 前
        branch("web/new-ui").click(button="right")
        menu_click("把 rb rebase 到 web/new-ui")
        confirm_op()
        page.wait_for_selector("#merge-banner:not([hidden])")
        idle()
        check("rebase 有衝突:提示列有「放棄 rebase」", page.locator("#merge-banner button", has_text="放棄 rebase").count() == 1, page.inner_text("#merge-banner"))
        page.screenshot(path=str(SHOTS / "8b-abort-rebase.png"))
        page.locator("#merge-banner button", has_text="放棄 rebase").click()
        confirm_op()
        check("放棄 rebase:rb 回到 rebase 前、工作目錄乾淨", git(repo, "rev-parse", "HEAD") == before and git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "rb"
              and git(repo, "status", "--porcelain") == "" and not (repo / ".git/rebase-merge").exists() and page.is_hidden("#merge-banner"))

        # 7) stash:收起來(含新檔案)→ 左邊出現 → 點它看內容 → 套用並刪除
        wtext("README.md", "# stash me\n"); wtext("scratch.txt", "draft\n")
        refresh_ui()
        page.click("#wip-row"); idle()
        page.click("#btn-stash")
        page.wait_for_selector("#dlg-op[open]")
        check("stash 對話框:可以寫說明、預設也收起新檔案", page.is_visible("#op-input") and page.is_checked("#op-check") and "1 個未追蹤的新檔案" in page.inner_text("#op-check-wrap"))
        confirm_op(text="做到一半的 README")
        check("stash 後工作目錄乾淨,git stash list 認得", git(repo, "status", "--porcelain") == "" and git(repo, "stash", "list") == "stash@{0}: On rb: 做到一半的 README",
              (git(repo, "status", "--porcelain"), git(repo, "stash", "list")))
        check("左邊出現 Stash 群組並自動展開", page.is_visible("#stashes li") and "做到一半的 README" in page.inner_text("#stashes"))
        page.locator("#stashes li").first.click()
        page.wait_for_function("document.querySelector('#sel-head .sel-kicker')?.textContent.includes('stash@{0}')")
        idle()
        check("左鍵點 stash:左邊顯示它改了哪些檔案(含收起來的新檔案),不跳選單", "README.md" in page.inner_text("#files") and "scratch.txt" in page.inner_text("#files") and not page.is_visible("#menu"), page.inner_text("#files"))
        page.locator("#stashes li").first.click(button="right")
        page.wait_for_selector("#menu:not([hidden])")
        check("右鍵 stash:跳出套用 / 刪除選單", "套用並刪除" in page.inner_text("#menu") and "刪除這個 stash" in page.inner_text("#menu"), page.inner_text("#menu"))
        page.keyboard.press("Escape")
        page.locator("#stashes li").first.hover()
        page.locator("#stashes li .more").first.click()
        page.wait_for_selector("#menu:not([hidden])")
        check("stash 右邊的 ⋯ 按鈕也能打開同一個選單", "套用並刪除" in page.inner_text("#menu"))
        check("stash 不在歷史裡:左上保留說明與「套用並刪除 / 刪除」按鈕", page.is_visible("#sel-head") and "套用並刪除" in page.inner_text("#sel-head .sel-actions") and page.is_visible("#gut-head"))
        page.wait_for_timeout(200)
        page.screenshot(path=str(SHOTS / "9-stash.png"))
        seq = page.evaluate("window.webgit.state.opSeq || 0")
        menu_click("套用並刪除")
        page.wait_for_function(f"(window.webgit.state.opSeq || 0) > {seq}")
        idle()
        # git() 會去掉整段輸出開頭的空白(第一行的 " M" 會變 "M"),這裡直接跑 git 再逐行去空白比較
        st = sorted(l.strip() for l in subprocess.run(["git", "status", "--porcelain"], cwd=repo, capture_output=True, text=True).stdout.splitlines())
        check("套用並刪除:修改(未暫存)和新檔案回來、stash 清空", st == ["?? scratch.txt", "M README.md"] and git(repo, "diff", "--name-only") == "README.md" and git(repo, "stash", "list") == "", (st, git(repo, "stash", "list")))
        try:
            git(repo, "fsck", "--strict", "--no-progress"); check("圖形化操作後 fsck 通過", True)
        except subprocess.CalledProcessError as e:
            check("圖形化操作後 fsck 通過", False, e.stderr)

        check("頁面沒有 JS 錯誤", not errors, errors)
        check("沒有出現瀏覽器內建的對話框(confirm / alert)", not dialog_msgs, dialog_msgs)
        browser.close()
    httpd.shutdown()
    shutil.rmtree(repo, ignore_errors=True)
    print(f"\n{'全部通過' if not failures else f'{len(failures)} 項失敗'}")
    sys.exit(1 if failures else 0)

if __name__ == "__main__":
    main()
