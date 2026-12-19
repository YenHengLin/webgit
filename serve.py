"""在 http://localhost:8787 提供 web/ 資料夾,並替瀏覽器透過 SSH 存取遠端資料夾。

- 每個回應都加上 Cache-Control: no-cache,改版後不會一直看到舊的 app.js / style.css。
- /api/ssh/open、/api/run:用電腦上的 ssh 指令連到遠端,在遠端的 repo 執行 git 指令(遠端只需要 git),
  瀏覽器裡的 WebGit 就能像開本機資料夾一樣開遠端的 repo。

用法: python serve.py [port] [--no-browser]
測試用環境變數 WEBGIT_SSH_CMD:
  local                 不用 ssh,直接用本機的 sh(Git for Windows 附的)執行(路徑就是本機路徑)
  ["wsl","-d","X","-e"] 用這個指令前綴取代 ssh,後面接 sh -c "<遠端指令>"
"""
import base64
import functools
import http.server
import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import threading
from collections import deque
import time
import webbrowser
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = next((int(a) for a in sys.argv[1:] if a.isdigit()), 8787)
HERE = Path(__file__).resolve().parent
WEB = HERE / "web"


class SshError(Exception):
    """code:needpw = 主機要密碼(或金鑰的密碼);badpw = 密碼錯誤;其他錯誤為空字串"""

    def __init__(self, msg, code=""):
        super().__init__(msg)
        self.code = code


def parse_target(target):
    """'user@host:/path'、'host:~/proj'、'ssh://user@host:2222/path' → (host, port, path)"""
    t = target.strip()
    if t.startswith("local:"):  # 本機資料夾:不經 ssh,直接在本機執行(給 File System Access 模式的 Fetch / Pull / Push 用)
        return "", None, t[6:].strip().replace("\\", "/") or "."
    m = re.match(r"^ssh://([^/:]+)(?::(\d+))?(/.*)?$", t) or re.match(r"^([^:/\s]+):()(.*)$", t)
    # 主機名稱用 - 開頭會被 ssh 當成選項(例如 -oProxyCommand=... 會在本機執行程式,同 CVE-2017-1000117)
    if not m or m.group(1).startswith("-"):
        raise SshError("格式是 使用者@主機:/路徑,例如 me@192.168.1.10:/home/me/project")
    return m.group(1), m.group(2) or None, m.group(3) or "."


def denied_code(stderr, password):
    """ssh 登入被拒絕時回傳:needpw = 要輸入密碼;keyonly = 主機只收金鑰(可輸入金鑰的密碼);badpw = 密碼錯誤。
    不是登入被拒絕回傳空字串"""
    s = stderr.lower()
    if "permission denied" not in s and "too many authentication failures" not in s:
        return ""
    if password is not None:
        return "badpw"
    m = re.search(r"permission denied \(([^)]*)\)", s)
    if m and not {"password", "keyboard-interactive"} & set(m.group(1).split(",")):
        return "keyonly"
    return "needpw"


def hint(stderr, password=None):
    """把 ssh 常見錯誤翻成可以照著做的說明"""
    s = stderr.lower()
    if denied_code(stderr, password):
        if password is not None:
            return "密碼不對,主機拒絕登入。"
        if denied_code(stderr, password) == "keyonly":
            return ("SSH 登入被拒絕:這台主機只接受金鑰登入,而這台電腦的金鑰還沒加到主機上。"
                    "請主機管理員把你的公鑰加到主機的 ~/.ssh/authorized_keys。如果你的金鑰有設密碼,可以在下面輸入。")
        return "這台主機要輸入密碼才能登入。"
    if "could not resolve hostname" in s:
        return "找不到這個主機名稱,請檢查拼字,或改用 IP。"
    if "timed out" in s or "no route to host" in s:
        return "連不到主機(逾時)。請確認主機開著、在同一個網路,或 VPN 已連上。"
    if "connection refused" in s:
        return "主機拒絕連線,可能沒有開 SSH 服務,或 port 不對。"
    if "host key verification failed" in s or "remote host identification has changed" in s:
        return "主機的指紋和上次記錄的不同,ssh 拒絕連線。確認主機沒問題後,用 ssh-keygen -R <主機> 清掉舊紀錄再試。"
    return ""


# 遠端只需要 sh 和 git(加上 Linux 都有的 head / cat / wc / mktemp)。
# 連線後在遠端跑這個 sh 迴圈:每個請求是一行「腳本長度 stdin長度」接著腳本與 stdin 的原始 bytes,
# 回應是一行「結束碼 stdout長度 stderr長度」接著 stdout 與 stderr。
# head -c 和 read 都不會多讀,所以二進位內容也能正確分段。整段必須是單行、不含單引號(要包在 sh -c '...' 裡)。
LOOP = (
    'cd -- "$1" 2>/dev/null || { echo "ERR nodir"; exit 0; }; '
    'command -v git >/dev/null 2>&1 || { echo "ERR nogit"; exit 0; }; '
    'T=$(mktemp -d 2>/dev/null) || { echo "ERR tmp"; exit 0; }; '
    'trap "rm -rf $T" EXIT; trap "exit 1" HUP INT TERM; '
    'export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}" GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true GIT_MERGE_AUTOEDIT=no GIT_PAGER=cat PAGER=cat LC_ALL=C; '
    'printf "OK %s\\n" "$(pwd -P)"; '
    'while IFS=" " read -r a b; do '
    'head -c "$a" >"$T/s"; head -c "$b" >"$T/i"; '
    '(. "$T/s") <"$T/i" >"$T/o" 2>"$T/e"; '
    'printf "%s %s %s\\n" "$?" $(wc -c <"$T/o") $(wc -c <"$T/e"); '
    'cat "$T/o" "$T/e"; done'
)
assert "'" not in LOOP


def shq(s):
    return shlex.quote(s)


# ---- 本機資料夾模式第一次同步:瀏覽器只知道資料夾名稱,幫忙找出它在電腦上的完整路徑
FIND_SKIP = {"node_modules", "windows", "program files", "program files (x86)", "programdata", "appdata",
             "$recycle.bin", "system volume information", "library", "proc", "sys", "dev", "venv", "__pycache__"}


def find_roots():
    env = os.environ.get("WEBGIT_FIND_ROOTS")  # 測試用:只在這些資料夾找
    if env:
        return [p for p in env.split(os.pathsep) if p]
    roots = [str(Path.home()), str(HERE.parent)]
    if os.name == "nt":
        roots += [f"{c}:\\" for c in "CDEFGHIJKLMNOPQRSTUVWXYZ" if os.path.isdir(f"{c}:\\")]
    return roots


def find_repos(name, oid, depth=4, budget=3.0):
    """在常用的位置找名稱是 name、HEAD 是 oid 的 git 專案(最多往下 depth 層、找 budget 秒),回傳完整路徑"""
    same = (lambda a, b: a.lower() == b.lower()) if os.name == "nt" else (lambda a, b: a == b)
    deadline = time.monotonic() + budget
    seen, cands = set(), []
    for root in find_roots():
        queue = deque([(root, 0)])
        while queue and time.monotonic() < deadline:
            d, lvl = queue.popleft()
            real = os.path.realpath(d)
            if real in seen:
                continue
            seen.add(real)
            if same(os.path.basename(real.rstrip("\\/")), name) and os.path.exists(os.path.join(d, ".git")):
                cands.append(os.path.normpath(d))
            if lvl >= depth:
                continue
            try:
                with os.scandir(d) as it:
                    for e in it:
                        n = e.name
                        if n.startswith(".") or n.lower() in FIND_SKIP:
                            continue
                        try:
                            if e.is_dir(follow_symlinks=False):
                                queue.append((e.path, lvl + 1))
                        except OSError:
                            pass
            except OSError:
                pass
    found = []
    for c in dict.fromkeys(cands):
        try:
            r = subprocess.run(["git", "-C", c, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if r.returncode == 0 and r.stdout.strip() == oid:
            found.append(c)
    return {"paths": found[:5], "timedOut": time.monotonic() >= deadline}


def safe_rel(p):
    """只接受工作目錄內的相對路徑"""
    if not p or p.startswith("/") or "\0" in p or any(x in ("", ".", "..") for x in p.split("/")):
        raise ValueError("路徑不合法: %r" % p)
    return p


# 固定的檔案操作(介面上直接讀寫工作目錄的檔案,例如看 diff、存解好的衝突檔)
FS_SCRIPT = {
    # symlink 回傳連結文字(和 git 存的內容一樣);不存在或是資料夾 → 結束碼 3
    "read": 'if [ -L {p} ]; then printf %s "$(readlink -- {p})"; elif [ -f {p} ]; then cat -- {p}; else exit 3; fi',
    # 覆寫時保留原本的權限;原本是 symlink 就先刪掉,避免寫到連結指向的檔案
    "write": 'd=$(dirname -- {p}) && mkdir -p -- "$d" && {{ [ ! -L {p} ] || rm -f -- {p}; }} && cat >{p}',
    "stat": '[ -e {p} ] || [ -L {p} ] || exit 3',
    "remove": 'rm -rf -- {p}',
}


def git_files_script(names):
    """讀 .git 裡的多個狀態檔(MERGE_HEAD、rebase-merge/... 等),輸出 名稱\0內容\0;資料夾輸出 名稱/\0\0"""
    parts = ['G=$(git rev-parse --git-dir) || exit 1']
    for n in names:
        n = safe_rel(n)
        parts.append('if [ -f "$G"/{n} ]; then printf "%s\\000" {n}; cat -- "$G"/{n}; printf "\\000"; '
                     'elif [ -d "$G"/{n} ]; then printf "%s/\\000\\000" {n}; fi'.format(n=shq(n)))
    return "; ".join(parts)


def ssh_error(stderr, password=None):
    """ssh 的錯誤輸出 → 帶說明的 SshError"""
    code = denied_code(stderr, password)
    if code:
        return SshError(hint(stderr, password), code)
    h = hint(stderr)
    return SshError((h + "\n" if h else "") + (stderr or "SSH 連線中斷。"))


NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_askpass = None


def askpass_helper():
    """ssh 要密碼時執行的小程式(放在暫存資料夾):印出環境變數 WEBGIT_PW。
    密碼只放在 ssh 子行程的環境變數裡,不寫進任何檔案。
    (另存一份 .py 在暫存資料夾,避免 .cmd 裡出現專案路徑的中文字)"""
    global _askpass
    if _askpass is None:
        import tempfile
        d = Path(tempfile.gettempdir())
        py = d / "webgit-askpass.py"
        py.write_text('import os, sys\nsys.stdout.write(os.environ.get("WEBGIT_PW", "") + "\\n")\n')
        if os.name == "nt":
            p = d / "webgit-askpass.cmd"
            p.write_text('@"%s" "%s"\r\n' % (sys.executable, py), encoding="mbcs")
        else:
            p = d / ("webgit-askpass-%d.sh" % os.getuid())
            p.write_text('#!/bin/sh\nexec %s %s\n' % (shq(sys.executable), shq(str(py))))
            p.chmod(0o700)
        _askpass = str(p)
    return _askpass


def ssh_command(host, port, remote, password=None):
    """回傳 (指令, 環境變數)。沒給密碼時 BatchMode(只用金鑰,不會卡在詢問);給密碼時由 askpass 回答。"""
    ssh = shutil.which("ssh")
    if not ssh:
        raise SshError("這台電腦找不到 ssh 指令。Windows 請到「設定 → 系統 → 選用功能」加裝 OpenSSH 用戶端。")
    cmd = [ssh, "-T", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new",
           "-o", "ServerAliveInterval=15"]
    cmd += json.loads(os.environ.get("WEBGIT_SSH_OPTS") or "[]")  # 測試用:額外的 ssh 選項
    env = None
    if password is None:
        cmd += ["-o", "BatchMode=yes"]
    else:
        cmd += ["-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1"]
        env = {**os.environ, "SSH_ASKPASS": askpass_helper(), "SSH_ASKPASS_REQUIRE": "force",
               "WEBGIT_PW": password, "DISPLAY": os.environ.get("DISPLAY", ":0")}
    if port:
        cmd += ["-p", port]
    return cmd + ["--", host, remote], env  # -- 之後一定是主機名稱,不會被當成選項


class Session:
    """一條 ssh 連線 + 遠端的 sh 迴圈。同一時間只處理一個請求(用鎖排隊)。"""

    def __init__(self, target, password=None):
        self.target = target
        self.password = password
        self.lock = threading.Lock()
        self.err = []
        self.timed_out = False
        host, port, path = parse_target(target)
        override = os.environ.get("WEBGIT_SSH_CMD", "")
        remote = "exec sh -c '%s' webgit %s" % (LOOP, quote_path(path))
        env = None
        if override == "local" or target.startswith("local:"):
            sh = shutil.which("sh") or r"C:\Program Files\Git\bin\sh.exe"
            cmd = [sh, "-c", LOOP, "webgit", path]
        elif override:
            cmd = json.loads(override) + ["sh", "-c", remote]
        else:
            cmd, env = ssh_command(host, port, remote, password)
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, creationflags=NO_WINDOW, env=env)
        self.drain = threading.Thread(target=self._drain, daemon=True)
        self.drain.start()
        box = {}

        def hello():
            # 登入腳本(.bashrc 等)可能先印出一些字,跳過直到看到 OK / ERR
            try:
                for _ in range(200):
                    line = self.proc.stdout.readline()
                    if not line:
                        break
                    t = line.decode("utf-8", "replace").rstrip("\r\n")
                    if t.startswith("OK ") or t.startswith("ERR "):
                        box["r"] = t
                        return
            except OSError:
                pass

        t = threading.Thread(target=hello, daemon=True)
        t.start()
        t.join(30)
        if t.is_alive():
            self.close()
            raise SshError("連線超過 30 秒沒有回應。")
        r = box.get("r")
        if not r:
            self.close()
            raise self._broken()
        if r.startswith("ERR "):
            self.close()
            raise SshError({"nodir": "遠端沒有這個資料夾。", "nogit": "遠端沒有安裝 git。請在遠端安裝(例如 sudo apt install git)。",
                            "tmp": "遠端無法建立暫存資料夾(mktemp)。"}.get(r[4:], r))
        self.info = {"root": r[3:], "name": os.path.basename(r[3:].rstrip("/")) or r[3:]}

    def _drain(self):
        for line in self.proc.stderr:
            self.err = (self.err + [line.decode("utf-8", "replace").rstrip()])[-20:]

    def _broken(self):
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            pass
        self.drain.join(2)
        return ssh_error("\n".join(x for x in self.err if x.strip()), self.password)

    def alive(self):
        return self.proc.poll() is None

    def _read(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.proc.stdout.read(n - len(buf))
            if not chunk:
                raise EOFError
            buf += chunk
        return buf

    def run(self, script, stdin=b""):
        """在遠端工作目錄執行一段 sh 腳本,回傳 (結束碼, stdout, stderr)。
        超過 RUN_TIMEOUT 秒沒結束(例如 fetch 卡在網路)就砍掉連線並回報,不讓後面的請求永遠排隊。"""
        script = script.encode() if isinstance(script, str) else script
        with self.lock:
            timer = threading.Timer(RUN_TIMEOUT, self._timeout)
            timer.daemon = True
            self.timed_out = False
            timer.start()
            try:
                self.proc.stdin.write(b"%d %d\n" % (len(script), len(stdin)) + script + stdin)
                self.proc.stdin.flush()
                head = self.proc.stdout.readline()
                if not head:
                    raise EOFError
                code, ol, el = (int(x) for x in head.split())
                out = self._read(ol)
                err = self._read(el)
            except (OSError, EOFError, ValueError):
                self.close()
                if self.timed_out:
                    raise SshError("指令超過 %d 秒沒有結束,已中斷連線(網路卡住?)。再試一次會自動重連。" % RUN_TIMEOUT) from None
                raise self._broken() from None
            finally:
                timer.cancel()
        return code, out, err

    def _timeout(self):
        self.timed_out = True
        self.close()

    def close(self):
        try:
            self.proc.kill()
        except OSError:
            pass


def quote_path(p):
    """~ 開頭的路徑交給遠端 shell 展開,其餘照字面"""
    if p == "~" or p.startswith("~/"):
        return '"$HOME"' + shlex.quote(p[1:]) if len(p) > 1 else '"$HOME"'
    return shlex.quote(p)


RUN_TIMEOUT = int(os.environ.get("WEBGIT_RUN_TIMEOUT") or 900)  # 單一指令最久秒數(push 大 repo 也夠用)
SESSIONS = {}  # sid -> Session
SESSIONS_LOCK = threading.Lock()
PASSWORDS = {}  # target -> 密碼:用密碼登入的連線斷掉時自動重連用,只在記憶體,關掉 serve.py 就消失


def open_session(target, password=None):
    with SESSIONS_LOCK:
        for sid, s in list(SESSIONS.items()):
            if s.target == target:
                if s.alive() and password is None:
                    return sid, s
                del SESSIONS[sid]
                s.close()
    if password is None:
        password = PASSWORDS.get(target)
    s = Session(target, password)
    if password is not None:
        PASSWORDS[target] = password
    sid = secrets.token_hex(8)
    with SESSIONS_LOCK:
        SESSIONS[sid] = s
    return sid, s


# ---- 用密碼登入一次,把這台電腦的公鑰加到主機上,之後就不用再輸入密碼

# 在遠端把 stdin 的公鑰加到 ~/.ssh/authorized_keys(已經有就不重複加),並修正 sshd 要求的權限
INSTALL_KEY = (
    'umask 077; k=$(cat); mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && f="$HOME/.ssh/authorized_keys" && '
    'touch "$f" && chmod 600 "$f" && '
    '{ grep -qxF "$k" "$f" || { [ ! -s "$f" ] || [ -z "$(tail -c 1 "$f")" ] || echo >>"$f"; printf "%s\\n" "$k" >>"$f"; }; }'
)
assert "'" not in INSTALL_KEY


def local_key(host, port):
    """找這台主機會用的金鑰(ssh -G 列出的順序);都沒有就產生一把 ed25519。回傳 (公鑰檔, 是否新產生)"""
    ssh = shutil.which("ssh")
    cmd = [ssh, "-G"] + json.loads(os.environ.get("WEBGIT_SSH_OPTS") or "[]") + (["-p", port] if port else []) + ["--", host]
    out = subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL,
                         creationflags=NO_WINDOW, timeout=15).stdout
    files = []
    for line in out.splitlines():
        k, _, v = line.partition(" ")
        if k.lower() == "identityfile" and "%" not in v:
            files.append(Path(os.path.expanduser(v.strip())))
    for f in files:
        pub = f.with_name(f.name + ".pub")
        if f.exists() and pub.exists():
            return pub, False
    if not files:
        files = [Path.home() / ".ssh" / "id_ed25519"]
    key = next((f for f in files if f.name == "id_ed25519"), files[0])
    if key.exists():
        raise SshError("找不到 %s 對應的公鑰(.pub),無法自動設定金鑰。" % key)
    key.parent.mkdir(parents=True, exist_ok=True)
    keygen = shutil.which("ssh-keygen")
    if not keygen:
        raise SshError("這台電腦找不到 ssh-keygen,無法產生金鑰。")
    r = subprocess.run([keygen, "-q", "-t", "ed25519", "-N", "", "-C", "webgit", "-f", str(key)],
                       capture_output=True, text=True, stdin=subprocess.DEVNULL, creationflags=NO_WINDOW, timeout=30)
    if r.returncode != 0:
        raise SshError("產生金鑰失敗:" + (r.stderr or r.stdout).strip())
    return key.with_name(key.name + ".pub"), True


def install_key(target, password):
    """用密碼登入一次,把公鑰加到主機。回傳說明文字;失敗丟 SshError"""
    host, port, _ = parse_target(target)
    pub, created = local_key(host, port)
    key_text = pub.read_text(encoding="utf-8", errors="replace").strip()
    if not key_text.startswith(("ssh-", "ecdsa-", "sk-")) or "\n" in key_text:
        raise SshError("公鑰檔 %s 的內容看起來不對。" % pub)
    cmd, env = ssh_command(host, port, "exec sh -c '%s'" % INSTALL_KEY, password)
    try:
        r = subprocess.run(cmd, input=(key_text + "\n").encode(), capture_output=True, env=env,
                           creationflags=NO_WINDOW, timeout=60)
    except subprocess.TimeoutExpired:
        raise SshError("連線超過 60 秒沒有回應。") from None
    if r.returncode != 0:
        raise ssh_error(r.stderr.decode("utf-8", "replace").strip(), password)
    return ("已在這台電腦產生新金鑰 %s,並加到主機上。" % pub.with_suffix("") if created
            else "已把這台電腦的金鑰 %s 加到主機上。" % pub.with_suffix(""))


def open_with_password(target, password, setup_key):
    """密碼登入:setup_key 時先設定金鑰,成功的話之後都用金鑰連線。回傳 (sid, session, 附加資訊)"""
    extra = {}
    if setup_key:
        try:
            extra["keyInstalled"] = install_key(target, password)
        except SshError as e:
            if e.code:  # 密碼錯誤等登入問題,直接回報
                raise
            extra["warning"] = "沒辦法自動設定金鑰:%s\n這次先用密碼連線。" % e
        if "keyInstalled" in extra:
            PASSWORDS.pop(target, None)
            try:
                sid, s = open_session(target)  # 用金鑰連線試試看
                return sid, s, extra
            except SshError:
                extra["warning"] = ("公鑰已加到主機,但用金鑰登入還是失敗(可能是主機的家目錄權限太寬,"
                                    "或金鑰本身有設密碼)。這次先用密碼連線。")
                del extra["keyInstalled"]
    sid, s = open_session(target, password)
    return sid, s, extra


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # keep-alive:遠端模式每個檔案操作都是一個請求
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def handle(self):
        try:
            super().handle()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass  # 瀏覽器關掉分頁或測試結束,連線被切斷

    def log_message(self, fmt, *args):
        if not self.path.startswith("/api/"):
            super().log_message(fmt, *args)

    # ---- /api:只接受本機頁面發出的請求(擋掉其他網站從瀏覽器偷打 localhost)
    def api_allowed(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        origin = self.headers.get("Origin")
        same = origin is None or re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", origin)
        return host in ("localhost", "127.0.0.1") and same and self.headers.get("X-WebGit") == "1"

    def reply(self, code, body=b"", ctype="application/octet-stream"):
        if isinstance(body, (dict, list)) or body is None:
            body, ctype = json.dumps(body).encode(), "application/json"
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/"):
            if not self.api_allowed():
                return self.reply(403, {"error": "forbidden"})
            if self.path == "/api/ping":
                return self.reply(200, {"ok": True, "serve": True, "ssh": bool(shutil.which("ssh")) or bool(os.environ.get("WEBGIT_SSH_CMD"))})
            return self.reply(404, {"error": "not found"})
        super().do_GET()

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        if not self.path.startswith("/api/") or not self.api_allowed():
            return self.reply(403, {"error": "forbidden"})
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        try:
            if url.path == "/api/ssh/open":
                req = json.loads(body)
                target, password = req["target"], req.get("password")
                if password is None:
                    sid, s = open_session(target)
                    extra = {}
                else:
                    if not isinstance(password, str) or any(c in password for c in "\r\n\0"):
                        raise ValueError("密碼格式錯誤")
                    sid, s, extra = open_with_password(target, password, bool(req.get("setupKey")))
                return self.reply(200, {"sid": sid, **s.info, **extra})
            if url.path == "/api/find-repo":
                req = json.loads(body)
                name, oid = req["name"], req["oid"]
                if not isinstance(name, str) or not name or any(c in name for c in "/\\\0") or name in (".", ".."):
                    raise ValueError("資料夾名稱格式錯誤")
                if not isinstance(oid, str) or not re.fullmatch(r"[0-9a-f]{40}", oid):
                    raise ValueError("commit 格式錯誤")
                return self.reply(200, find_repos(name, oid))
            if url.path == "/api/ssh/close":
                s = SESSIONS.pop(q.get("sid"), None)
                if s:
                    s.close()
                return self.reply(200, {})
            if url.path == "/api/run":
                s = SESSIONS.get(q.get("sid"))
                if not s or not s.alive():
                    return self.reply(410, {"error": "SSH 連線已中斷"})
                req = json.loads(body)
                stdin = base64.b64decode(req.get("input") or "")
                if "git" in req:
                    args = req["git"]
                    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
                        raise ValueError("git 參數格式錯誤")
                    script = "git " + " ".join(shq(a) for a in args)
                elif "fs" in req:
                    script = FS_SCRIPT[req["fs"]].format(p=shq(safe_rel(req["p"])))
                elif "gitfiles" in req:
                    script = git_files_script(req["gitfiles"])
                elif "gitwrite" in req:
                    script = 'G=$(git rev-parse --git-dir) && cat >"$G"/' + shq(safe_rel(req["gitwrite"]))
                else:
                    raise ValueError("不認得的請求")
                code, out, err = s.run(script, stdin)
                # 回應:第一行 JSON {code, err},後面是 stdout 原始內容
                head = json.dumps({"code": code, "err": err.decode("utf-8", "replace")[-8000:]}).encode() + b"\n"
                return self.reply(200, head + out)
            return self.reply(404, {"error": "not found"})
        except SshError as e:
            return self.reply(502, {"error": str(e), "code": e.code})
        except (KeyError, ValueError, TypeError) as e:
            return self.reply(400, {"error": "請求格式錯誤: %s" % e})


def make_server(port):
    return http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=str(WEB)))


if __name__ == "__main__":
    try:
        httpd = make_server(PORT)
    except OSError:
        sys.exit(f"port {PORT} 已經被其他程式使用。請先關掉它,或改用: python serve.py 8788")
    httpd.daemon_threads = True
    url = f"http://localhost:{PORT}/"
    print(f"WebGit: {url}  (關掉這個視窗就會停止)")
    if "--no-browser" not in sys.argv:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    finally:
        for s in SESSIONS.values():
            s.close()
