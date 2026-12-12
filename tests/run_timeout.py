"""serve.py 單一指令逾時:卡住的指令要被中斷並回報,之後能重新連線(不需要 ssh,用本機 sh)。
用法: python3 tests/run_timeout.py"""
import os, sys, time, tempfile, subprocess
os.environ["WEBGIT_RUN_TIMEOUT"] = "2"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import serve

ok = fail = 0
def check(n, c):
    global ok, fail
    if c: ok += 1; print("  ✓", n)
    else: fail += 1; print("  ✗", n)

d = tempfile.mkdtemp()
subprocess.run(["git", "init", "-q", d], check=True)
s = serve.Session("local:" + d)
code, out, _ = s.run("echo hi")
check("一般指令正常", code == 0 and out.strip() == b"hi")
t = time.time()
try:
    s.run("sleep 30"); msg = ""
except serve.SshError as e:
    msg = str(e)
check("卡住的指令約 2 秒後被中斷", time.time() - t < 10 and "沒有結束" in msg)
check("連線已關閉", not s.alive())
s2 = serve.Session("local:" + d)
check("重新連線後可用", s2.run("echo again")[1].strip() == b"again")
s2.close()
print("%d 通過, %d 失敗" % (ok, fail)); sys.exit(1 if fail else 0)
