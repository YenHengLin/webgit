"""SSH 密碼登入與「輸入一次密碼、自動設定金鑰」的測試(真的 ssh 連線)。

在 WSL 裡開兩個 sshd:
  port 2232:允許密碼登入(測試帳號 wgtest)
  port 2233:只接受金鑰
serve.py 用 WEBGIT_SSH_OPTS 改用暫存的 known_hosts 和暫存的金鑰路徑,不會動到這台電腦的 ~/.ssh。
最後用 Playwright 從開始畫面走一次:輸入位址 → 出現密碼欄 → 輸入密碼並設定金鑰 → 開啟 repo。

用法: python tests/ssh_password_test.py   (需要 WSL 和其中的 openssh-server;WEBGIT_WSL=發行版名稱)
"""
import json, os, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DISTRO = os.environ.get("WEBGIT_WSL", "Ubuntu22.04")
USER = "wgtest"
PASSWORD = 'pa ss%^&"x!'  # 空白和 cmd / shell 的特殊字元都要能用
PW_PORT, KEY_PORT, PORT = 2232, 2233, 8879
REPO = f"/home/{USER}/proj"


def root_sh(cmd, check=True):
    r = subprocess.run(["wsl", "-d", DISTRO, "-u", "root", "-e", "sh", "-c", cmd],
                       capture_output=True, text=True, encoding="utf-8")
    if check and r.returncode:
        raise RuntimeError(r.stderr)
    return r.stdout


def setup_wsl():
    pw = PASSWORD.replace("'", "'\\''")
    root_sh(f"""
id {USER} >/dev/null 2>&1 || useradd -m -s /bin/bash {USER}
printf '%s\\n' '{USER}:{pw}' | chpasswd
mkdir -p /run/sshd; ssh-keygen -A >/dev/null
for p in {PW_PORT} {KEY_PORT}; do
  if [ $p = {PW_PORT} ]; then a=yes; else a=no; fi
  printf 'Port %s\\nPasswordAuthentication %s\\nKbdInteractiveAuthentication no\\nUsePAM yes\\nPubkeyAuthentication yes\\nPidFile /run/wg_sshd_%s.pid\\n' $p $a $p > /etc/ssh/wg_sshd_$p
done
rm -rf /home/{USER}/.ssh {REPO}
su {USER} -c 'mkdir -p {REPO} && cd {REPO} && git init -q -b main && git config user.name W && git config user.email w@x && echo hi > a.txt && git add -A && git commit -qm first && echo more >> a.txt'
""")


def start_sshd(port):
    p = subprocess.Popen(["wsl", "-d", DISTRO, "-u", "root", "-e", "/usr/sbin/sshd", "-D", "-e", "-f", f"/etc/ssh/wg_sshd_{port}"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    import socket
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), 0.5).close()
            return p
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f"sshd {port} 沒有啟動")


def start_serve(tmp):
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "WEBGIT_SSH_OPTS": json.dumps([
        "-o", f"UserKnownHostsFile={tmp / 'known_hosts'}",
        "-o", f"IdentityFile={tmp / 'key' / 'id_ed25519'}", "-o", "IdentitiesOnly=yes"])}
    env.pop("WEBGIT_SSH_CMD", None)
    srv = subprocess.Popen([sys.executable, str(ROOT / "serve.py"), str(PORT), "--no-browser"], env=env,
                           stdout=subprocess.DEVNULL)
    for _ in range(50):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/")
            return srv
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("serve.py 沒有啟動")


def api(path, body):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}/{path}", data=json.dumps(body).encode(),
                                 headers={"X-WebGit": "1", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def open_(target, **kw):
    code, body = api("api/ssh/open", {"target": target, **kw})
    return code, json.loads(body)


def git_status(sid):
    code, body = api(f"api/run?sid={sid}", {"git": ["status", "--porcelain"]})
    head, _, out = body.partition(b"\n")
    return out.decode()


def main():
    tmp = Path(tempfile.mkdtemp(prefix="webgit-pw-"))
    setup_wsl()
    sshds = [start_sshd(PW_PORT), start_sshd(KEY_PORT)]
    srv = None
    passed = failed = 0

    def check(name, cond, detail=""):
        nonlocal passed, failed
        if cond:
            passed += 1; print("  ✓", name)
        else:
            failed += 1; print("  ✗", name, detail)

    target = f"ssh://{USER}@localhost:{PW_PORT}{REPO}"
    keyonly = f"ssh://{USER}@localhost:{KEY_PORT}{REPO}"
    auth = f"/home/{USER}/.ssh/authorized_keys"
    try:
        srv = start_serve(tmp)

        code, j = open_(target)
        check("沒有金鑰 → needpw", code == 502 and j.get("code") == "needpw", j)
        check("needpw 的說明", "要輸入密碼" in j.get("error", ""), j)

        code, j = open_(keyonly)
        check("主機只收金鑰 → keyonly", code == 502 and j.get("code") == "keyonly", j)

        code, j = open_(target, password="wrong")
        check("密碼錯誤 → badpw", code == 502 and j.get("code") == "badpw" and "密碼不對" in j["error"], j)

        code, j = open_(target, password=PASSWORD)
        check("密碼登入(不設定金鑰)", code == 200 and j.get("root") == REPO, j)
        check("密碼登入後可以執行 git", git_status(j["sid"]).strip() == "M a.txt", git_status(j["sid"]))
        check("沒有設定金鑰時不會動主機的 authorized_keys", root_sh(f"test -e {auth} && echo y || echo n").strip() == "n")
        check("沒有設定金鑰時不會產生本機金鑰", not (tmp / "key").exists())

        # 連線斷掉後,serve.py 用記在記憶體的密碼重連(瀏覽器不用再送密碼)
        api(f"api/ssh/close?sid={j['sid']}", {})
        code, j = open_(target)
        check("斷線後用記住的密碼重連", code == 200, j)

        # authorized_keys 最後一行沒有換行:加上去的公鑰要另起一行
        root_sh(f"mkdir -p /home/{USER}/.ssh && printf 'ssh-ed25519 AAAAexisting old' > {auth} && chown -R {USER} /home/{USER}/.ssh")
        code, j = open_(target, password=PASSWORD, setupKey=True)
        check("設定金鑰成功", code == 200 and "keyInstalled" in j and "warning" not in j, j)
        check("訊息說產生了新金鑰", "產生新金鑰" in j.get("keyInstalled", ""), j)
        pub = (tmp / "key" / "id_ed25519.pub").read_text().strip()
        check("本機產生了 ed25519 金鑰", pub.startswith("ssh-ed25519 ") and (tmp / "key" / "id_ed25519").exists())
        lines = root_sh(f"cat {auth}").splitlines()
        check("authorized_keys:原本的一行 + 新公鑰", lines == ["ssh-ed25519 AAAAexisting old", pub], lines)
        perms = root_sh(f"stat -c %a /home/{USER}/.ssh {auth}").split()
        check("~/.ssh 是 700、authorized_keys 是 600", perms == ["700", "600"], perms)
        check("設定金鑰後的連線可以執行 git", git_status(j["sid"]).strip() == "M a.txt")

        code, j = open_(target, password=PASSWORD, setupKey=True)
        check("再設定一次:用現有金鑰", code == 200 and "已把這台電腦的金鑰" in j.get("keyInstalled", ""), j)
        check("不會重複加同一把公鑰", root_sh(f"grep -cxF '{pub}' {auth}").strip() == "1")

        # 重開 serve.py(記憶體裡的密碼沒了),不給密碼也連得上 = 真的改用金鑰
        srv.terminate(); srv.wait()
        srv = start_serve(tmp)
        code, j = open_(target)
        check("重開 serve.py 後免密碼連線", code == 200 and j.get("root") == REPO, j)

        # 瀏覽器操作:先清掉主機上的公鑰,從開始畫面輸入密碼並設定金鑰
        root_sh(f"rm -f {auth}")
        srv.terminate(); srv.wait()
        srv = start_serve(tmp)
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            b = p.chromium.launch()
            page = b.new_page(viewport={"width": 1300, "height": 820})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"http://localhost:{PORT}/")
            page.wait_for_function("!document.querySelector('#ssh-target').disabled")
            page.click("#ssh-box summary")  # SSH 預設收起來
            check("一開始不顯示密碼欄", page.is_hidden("#ssh-pw"))
            # 只收金鑰的主機:欄位改問金鑰的密碼,不顯示設定金鑰選項
            page.fill("#ssh-target", keyonly)
            page.press("#ssh-target", "Enter")
            page.wait_for_selector("#ssh-pw:not([hidden])")
            check("只收金鑰的主機:問金鑰的密碼", "金鑰的密碼" in page.inner_text("#ssh-pw-label") and page.is_hidden("#ssh-key-opt"))

            page.fill("#ssh-target", target)
            page.press("#ssh-target", "Enter")
            page.wait_for_function("document.querySelector('#ssh-pw-label').textContent.includes('的密碼') && !document.querySelector('#ssh-pw-label').textContent.includes('金鑰')")
            check("主機要密碼時出現密碼欄", page.is_visible("#ssh-password"))
            check("密碼欄標籤寫出主機", "localhost" in page.inner_text("#ssh-pw-label") or "wgtest" in page.inner_text("#ssh-pw-label"), page.inner_text("#ssh-pw-label"))
            check("預設勾選設定金鑰", page.is_checked("#ssh-setup-key"))
            check("密碼欄取得焦點", page.evaluate("document.activeElement.id") == "ssh-password")
            page.screenshot(path=str(ROOT / "tests" / "screenshots" / "7-ssh-password.png"))

            page.fill("#ssh-password", "wrong")
            page.press("#ssh-password", "Enter")
            page.wait_for_function("document.querySelector('#ssh-error').textContent.includes('密碼不對')")
            check("密碼錯誤時顯示原因並清空密碼欄", page.input_value("#ssh-password") == "" and page.is_visible("#ssh-pw"))

            page.fill("#ssh-password", PASSWORD)
            page.click("#btn-ssh-login")
            page.wait_for_selector("#app:not([hidden])", timeout=60000)
            page.wait_for_function("document.querySelectorAll('#files li[data-path]').length > 0")
            check("輸入密碼後開啟 repo", page.inner_text("#cur-branch") == "main")
            page.wait_for_selector("#toast:not([hidden])")
            check("提示已設定金鑰", "不用再輸入密碼" in page.inner_text("#toast"), page.inner_text("#toast"))
            check("主機上有公鑰", root_sh(f"grep -cxF '{pub}' {auth}").strip() == "1")
            check("頁面沒有 JS 錯誤", not errors, errors)
            b.close()
    finally:
        if srv:
            srv.terminate()
        for s in sshds:
            s.terminate()
        root_sh(f"for p in {PW_PORT} {KEY_PORT}; do [ -f /run/wg_sshd_$p.pid ] && kill $(cat /run/wg_sshd_$p.pid); done; true", check=False)
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
