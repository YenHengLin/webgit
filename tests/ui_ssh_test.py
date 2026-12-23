"""SSH 遠端模式的瀏覽器 UI 測試(Playwright)。

serve.py 用 WEBGIT_SSH_CMD 把 ssh 換成 `wsl -d <發行版> -e`,在 Linux 上執行 git,
從開始畫面輸入位址連線,檢查狀態列表、暫存、commit,最後用 Linux 上的 git 驗證。
用法: python tests/ui_ssh_test.py   (WEBGIT_WSL=發行版名稱,預設 Ubuntu22.04)
"""
import json, os, subprocess, sys, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / "tests" / "screenshots"
DISTRO = os.environ.get("WEBGIT_WSL", "Ubuntu22.04")
PORT = 8877


def sh(cmd):
    return subprocess.run(["wsl", "-d", DISTRO, "-e", "sh", "-c", cmd], capture_output=True, text=True, encoding="utf-8", check=True).stdout.rstrip("\n")


def main():
    d = sh("mktemp -d /tmp/webgit-ui-ssh-XXXXXX")
    G = lambda a: sh(f"cd {d} && GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x git {a}")
    sh(f"cd {d} && git init -q -b main && git config user.name 'Linux 使用者' && git config user.email l@x && echo '# 遠端專案' > README.md && printf 'echo hi\\n' > deploy.sh && chmod +x deploy.sh")
    G("add -A"); G("commit -qm '第一個 commit'"); G("checkout -qb feature/api"); sh(f"cd {d} && echo api > api.txt"); G("add -A"); G("commit -qm '新增 api'"); G("checkout -q main")
    sh(f"cd {d} && echo '改過了' >> README.md && echo new > notes.txt && chmod -x deploy.sh")

    env = {**os.environ, "WEBGIT_SSH_CMD": json.dumps(["wsl", "-d", DISTRO, "-e"]), "PYTHONIOENCODING": "utf-8"}
    srv = subprocess.Popen([sys.executable, str(ROOT / "serve.py"), str(PORT), "--no-browser"], env=env)
    passed = failed = 0

    def check(name, cond, detail=""):
        nonlocal passed, failed
        if cond: passed += 1; print("  ✓", name)
        else: failed += 1; print("  ✗", name, detail)

    try:
        for _ in range(50):
            try: urllib.request.urlopen(f"http://127.0.0.1:{PORT}/"); break
            except OSError: time.sleep(0.1)
        SHOTS.mkdir(parents=True, exist_ok=True)
        with sync_playwright() as p:
            b = p.chromium.launch()
            page = b.new_page(viewport={"width": 1400, "height": 860})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"http://localhost:{PORT}/")
            page.wait_for_function("!document.querySelector('#ssh-target').disabled")
            page.click("#ssh-box summary")  # SSH 預設收起來
            check("serve.py 啟動時 SSH 表單可用", page.is_hidden("#ssh-off"))
            page.screenshot(path=str(SHOTS / "7-ssh-welcome.png"))

            # 錯誤的路徑:顯示原因、留在開始畫面
            page.fill("#ssh-target", "wsl:/no/such/dir")
            page.click("#btn-ssh")
            page.wait_for_selector("#ssh-error:not([hidden])")
            check("路徑不存在時在表單下顯示原因", "遠端沒有這個資料夾" in page.inner_text("#ssh-error"), page.inner_text("#ssh-error"))
            check("錯誤時留在開始畫面", page.is_visible("#welcome"))

            target = f"wsl:{d}"
            page.fill("#ssh-target", target)
            page.press("#ssh-target", "Enter")
            page.wait_for_selector("#app:not([hidden])")
            page.wait_for_function("document.querySelectorAll('#files li[data-path]').length > 0")
            page.wait_for_selector("#busy[hidden]", state="attached")
            check("標題顯示遠端位址", page.inner_text("#repo-name") == target, page.inner_text("#repo-name"))
            check("目前分支 main", page.inner_text("#cur-branch") == "main")
            branches = page.locator("#branches li .name").all_inner_texts()
            check("分支清單", branches == ["所有分支", "feature/api", "main"], branches)
            paths = page.locator("#files li[data-area='changes']").evaluate_all("els => els.map(e => e.dataset.path + ':' + e.querySelector('.st').textContent)")
            check("變更列表和 git status 一樣(含只改權限的 deploy.sh)", paths == ["notes.txt:U", "README.md:M", "deploy.sh:M"] or sorted(paths) == sorted(["notes.txt:U", "README.md:M", "deploy.sh:M"]), paths)
            page.locator("#files li[data-area='changes'][data-path='README.md']").click()
            page.wait_for_function("document.querySelector('#diff').textContent.includes('改過了')")
            check("點檔案看到遠端檔案的 diff", True)
            page.screenshot(path=str(SHOTS / "7-ssh-repo.png"))

            # 全部暫存並 commit
            page.evaluate("window.webgit.state.repo.stage(['README.md','notes.txt','deploy.sh']).then(() => window.webgit.refresh())")
            page.wait_for_function("document.querySelectorAll(\"#files li[data-area='staged']\").length === 3")
            page.fill("#commit-msg", "從 WebGit 透過 SSH commit")
            page.click("#btn-commit")
            page.wait_for_function("document.querySelectorAll(\"#files li[data-area='changes'], #files li[data-area='staged']\").length === 0", timeout=15000)
            check("commit 後 Linux 上的 git 認為乾淨", G("status --porcelain") == "", G("status --porcelain"))
            check("commit 訊息和作者正確", G("log -1 --format=%s/%an") == "從 WebGit 透過 SSH commit/Linux 使用者", G("log -1 --format=%s/%an"))
            check("deploy.sh 在 commit 裡變成 100644", G("ls-tree HEAD deploy.sh").startswith("100644"))

            # 回到開始畫面,最近開啟有這個遠端
            page.click("#btn-switch-repo")
            page.wait_for_selector("#welcome:not([hidden])")
            page.wait_for_selector("#recent button")
            recent = page.locator("#recent button").all_inner_texts()
            check("最近開啟列出這個遠端", any(target in r for r in recent), recent)
            page.locator("#recent button", has_text=target).click()
            page.wait_for_selector("#app:not([hidden])")
            check("從最近開啟重新連線", page.inner_text("#repo-name") == target)
            check("頁面沒有 JS 錯誤", not errors, errors)
            b.close()
    finally:
        srv.terminate()
        sh(f"rm -rf {d}")
    print(f"\n{passed} 通過, {failed} 失敗")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
