"""用隔离数据库检测实际编译进可执行文件的界面，依赖 Node.js、Playwright 和 Chromium。
运行 python scripts/ui_smoke_test.py 可执行文件路径，必要时设置 TSS_BROWSER 指向浏览器。
"""
import contextlib
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


@contextlib.contextmanager
def instance(executable, work, secret, role):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = str(sock.getsockname()[1])
    url = "http://127.0.0.1:" + port
    mock = role == "mock"
    env = {
        **os.environ, "PORT": port, "TISHUA_HOST": "127.0.0.1",
        "TISHUA_DB": str(work / (role + ".db")), "NO_PROXY": "127.0.0.1,localhost",
        "PYTHONUTF8": "1", "MOCK_KEY": secret,
        "MOCK_LOG": str(work / "mock.log"), "MOCK_DELAY": "0",
        "MOCK_FAIL_CHUNK": "", "MOCK_429_CHUNK": "",
        "TISHUA_CLOUD_TOKEN": secret if role == "remote" else "",
    }
    command = [sys.executable, str(HERE / "mock_llm.py"), port] if mock else [str(executable)]
    process = subprocess.Popen(command, cwd=work, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(120):
            if process.poll() is not None:
                raise RuntimeError(f"{role} 进程退出，状态码 {process.returncode}")
            try:
                health = "/health" if mock else ("/api/banks" if role == "baseline" else "/api/health")
                with HTTP.open(url + health, timeout=.35) as res:
                    if res.status == 200 and (mock or role == "baseline" or res.read().startswith(b"tishuashua-")):
                        break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError(f"{role} 启动超时")
        yield url
    finally:
        process.terminate()
        process.wait(timeout=10)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("请传入编译好的题刷刷可执行文件路径")
    exe = Path(sys.argv[1]).resolve(strict=True)
    token = secrets.token_hex(20)
    with tempfile.TemporaryDirectory(prefix="tss-ui-") as folder, contextlib.ExitStack() as stack:
        client, remote, mock = (stack.enter_context(instance(exe, Path(folder), token, role))
                                for role in ("client", "remote", "mock"))
        result = subprocess.run(
            ["node", str(HERE / "ui_smoke_test.cjs"), client, remote, mock],
            env={**os.environ, "TSS_TEST_SESSION": token, "NO_PROXY": "localhost,127.0.0.1"},
        )
        sys.exit(result.returncode)
