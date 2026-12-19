"""serve.parse_target 的測試:主機名稱用 - 開頭要擋掉(否則 ssh 會把它當選項,例如 -oProxyCommand=... 在本機執行程式)。

用法: python tests/parse_target_test.py   (也可以用 pytest 跑)
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import serve  # noqa: E402


def raises_ssh_error(target):
    try:
        serve.parse_target(target)
    except serve.SshError:
        return True
    return False


def test_rejects_dash_host():
    for t in ["-oX=y:/p", "-oProxyCommand=calc:/x", "ssh://-oProxyCommand=calc/x", "ssh://-p:22/x", " -oX=y:/p"]:
        assert raises_ssh_error(t), t


def test_normal_targets():
    assert serve.parse_target("me@host:/home/me/proj") == ("me@host", None, "/home/me/proj")
    assert serve.parse_target("host:~/proj") == ("host", None, "~/proj")
    assert serve.parse_target("host:") == ("host", None, ".")
    assert serve.parse_target("ssh://me@host:2222/srv/r") == ("me@host", "2222", "/srv/r")
    assert serve.parse_target("ssh://host") == ("host", None, ".")
    assert serve.parse_target("my-host:/p") == ("my-host", None, "/p")  # 中間有 - 沒關係
    assert serve.parse_target("local:D:\\a\\b") == ("", None, "D:/a/b")


def test_ssh_command_separates_host():
    if not serve.shutil.which("ssh"):
        return
    cmd, _ = serve.ssh_command("host", None, "true")
    assert cmd[-3:] == ["--", "host", "true"]


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
