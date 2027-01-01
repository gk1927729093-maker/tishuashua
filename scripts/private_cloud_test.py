"""使用临时数据库测试私有云题库。只访问本机回环地址，不使用用户已有的设备或题库。"""
import concurrent.futures
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


def verify(executable, folder):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {**os.environ, "TISHUA_DB": str(folder / "private.db"),
           "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": "", "PORT": str(port)}
    def manage(*args):
        return subprocess.check_output([executable, *args], cwd=folder, env=env).decode().strip()
    def start():
        proc = subprocess.Popen([executable], cwd=folder, env=env, stdout=subprocess.DEVNULL)
        for _ in range(100):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=.25):
                    return proc
            except OSError:
                time.sleep(.06)
        proc.terminate()
        proc.wait(timeout=6)
        raise RuntimeError("测试服务未启动")
    def call(method, path, expect, token=None, body=None):
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
        try:
            headers = {"Content-Type": "application/json"}
            if token:
                headers["X-Token"] = token
            raw = None if body is None else json.dumps(body).encode()
            client.request(method, "/api/cloud/" + path if not path.startswith("/") else path, raw, headers)
            response = client.getresponse()
            data = response.read()
            if expect is None:
                return response.status, json.loads(data)
            assert response.status == expect, (method, path, expect, response.status)
            return json.loads(data) if data and "application/json" in response.getheader("Content-Type", "") else {}
        finally:
            client.close()
    server = start()
    try:
        for route in ["/", "/static/kit.js", "/api/health", "/api/banks", "/api/settings/cloud",
                      "/api/settings/ai", "/api/share/test", "/api/cloud/remote", "/api/stats"]:
            call("GET", route, 404)
        for route in ["/api/demo/reset", "/api/cloud/connect", "/api/import/commit", "/api/cloud/upload"]:
            call("POST", route, 404, body={})
        for path in ["info", "banks", "banks/1"]:
            call("GET", path, 401)
            call("GET", path, 401, token="0" * 64)
        call("POST", "banks", 401, body={})
        call("POST", "pair", 413, body={"code": "0" * 800, "platform": "Windows"})
        print("私有路由隔离、未授权拒绝、配对体积上限正常")
        code = manage("pair-code")
        assert len(code) == 10 and code.isdecimal()
        def use(_):
            return call("POST", "pair", None, body={"code": code, "platform": "Windows"})
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            runs = list(pool.map(use, range(5)))
        assert sorted(s for s, _ in runs) == [200, 401, 401, 401, 401]
        first = next(d for s, d in runs if s == 200)
        key1 = first["token"]
        code = manage("pair-code")
        second = call("POST", "pair", 200, body={"code": code, "platform": "Android"})
        key2 = second["token"]
        assert key1 != key2 and key1 not in manage("devices")
        assert call("GET", "info", 200, key1)["token_required"]
        assert call("GET", "banks", 200, key2)["banks"] == []
        body = {"name": "设备联调样例", "questions": [{"qtype":"judge", "stem":"二加二等于四。", "answer":"A"}]}
        call("POST", "banks", 200, key1, body)
        call("POST", "banks", 409, key2, body)
        bank_id = call("GET", "banks", 200, key2)["banks"][0]["id"]
        path = "banks/" + str(bank_id)
        assert call("GET", path, 200, key2)["bank"]["questions"][0]["stem"] == body["questions"][0]["stem"]
        body["questions"][0]["stem"] = "一加二等于三。"
        call("PUT", path, 200, key2, body)
        server.terminate()
        server.wait(timeout=6)
        server = start()
        assert call("GET", path, 200, key1)["bank"]["questions"][0]["stem"] == body["questions"][0]["stem"]
        manage("revoke", str(first["device_id"]))
        call("GET", "info", 401, key1)
        call("DELETE", path, 200, key2)
        call("POST", "disconnect", 200, key2)
        call("GET", "info", 401, key2)
        assert not manage("devices")
        print("并发单次兑换、两设备互传、覆盖与重启持久化、撤销和解除配对正常")
    finally:
        server.terminate()
        server.wait(timeout=6)


if __name__ == "__main__":
    program = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-private-") as work:
        verify(program, Path(work))
