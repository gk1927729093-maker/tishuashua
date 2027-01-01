"""在独立的本机临时服务器上，核对名额显示、旧登录失效和未同步内容恢复。"""
from contextlib import ExitStack, closing
from pathlib import Path
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile

from account_cloud_test import running
from account_ui_test import client_for
from session_policy_test import environment
from ui_smoke_test import instance

if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("请启用断言，指定服务端程序。")
    exe = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="tss-session-ui-") as path, ExitStack() as stack:
        work = Path(path)
        source = work / "cloud.db"
        env = environment(work, source)
        owner = {"username": "春日自习室", "password": secrets.token_hex(12)}
        subprocess.run([exe, "provision-owner"], env=env, cwd=work, input=json.dumps(owner).encode(),
                       check=True, timeout=30, stdout=subprocess.DEVNULL)
        port = stack.enter_context(running(exe, work, env))
        cloud = f"http://127.0.0.1:{port}"
        app = client_for(work, cloud)
        url = stack.enter_context(instance(app, work, "", "session"))
        subprocess.run(["node", str(Path(__file__).with_suffix(".cjs")), url, cloud], check=True,
                       env={**os.environ, "TSS_SYNTHETIC": json.dumps(owner), "NO_PROXY": "127.0.0.1,localhost"})
        with closing(sqlite3.connect(source)) as con:
            assert con.execute("SELECT count(*),count(DISTINCT installation_hash) FROM cloud_devices").fetchone() == (3, 3)
            assert con.execute("PRAGMA quick_check").fetchone() == ("ok",)
        print("已验证名额、失效后的访客隔离和复登时本机练习恢复。")
