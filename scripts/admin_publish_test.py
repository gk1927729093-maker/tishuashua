"""隔离验证发布凭证、Android 预检、灰度、暂停、转正及策略修改。

用法 python -B scripts/admin_publish_test.py <带 web-admin 的服务程序> --jar <apksigner.jar> [--ui]
指定两个已签名的 Android 版用于灰度演练，编码均应不低于 16。
所有密钥、数据库、网关参数、正式清单和发布目录均为临时副本，网络仅访问回环地址。
"""
import argparse
import base64
from contextlib import closing, contextmanager, redirect_stdout
from http.client import HTTPConnection
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

from admin_web_test import Web, free_port
from build_version import VERSION
from session_policy_test import HOST, environment, running

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy"))
import release
import web_publish as publisher
import web_publish_sign as signer


def fixture(dist, folder, version):
    assert re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
    apk = dist / f"题刷刷-v{version}.apk"
    if not apk.is_file():
        apk = dist / version / "android.apk"
    v, code = signer.inspect_apk(apk)
    assert v == version
    stage = folder / ("stage-" + version)
    stage.mkdir()
    shutil.copyfile(apk, stage / "android.apk")
    data = {"version": version, "code": code, "min_code": code, "notify": True,
            "published": "2026-12-28", "android": release.metadata(apk),
            "notes": ["隔离服务的验收说明。"]}
    (stage / "release.json").write_bytes(publisher.encode(data))
    return stage, data


def observe(port, peer=None, version=None):
    headers = {}
    if peer is not None:
        headers["X-TSS-Peer"] = peer
    if version is not None:
        headers["X-TSS-Version"] = str(version)
    with closing(HTTPConnection(HOST, port, timeout=5)) as client:
        client.request("GET", "/api/cloud/update?platform=android", headers=headers)
        with client.getresponse() as r:
            assert r.status == 200
            return json.loads(r.read())


def login_status(port, version):
    body = json.dumps({"username": "隔离演练", "password": secrets.token_hex(8)}).encode()
    with closing(HTTPConnection(HOST, port, timeout=8)) as client:
        client.request("POST", "/api/cloud/login", body, {
            "Content-Type": "application/json", "X-TSS-Version": str(version)
        })
        with client.getresponse() as r:
            r.read()
            return r.status


@contextmanager
def isolated(args, folder, ui):
    assert HOST == "127.0.0.1"
    (folder / ".isolated").write_bytes(b"qa")
    base, before = fixture(args.dist, folder, args.from_version)
    stage, after = fixture(args.dist, folder, args.to_version)
    assert after["code"] > before["code"]
    releases = folder / "releases"
    state = folder / "state"
    state.mkdir()
    with redirect_stdout(io.StringIO()):
        release.activate(SimpleNamespace(source=base, root=releases))
    keys = folder / "local-keys"
    public = signer.create_keys(keys)
    shutil.copyfile(public, folder / "public.pem")
    shutil.copyfile(args.jar, folder / "apksigner.jar")
    proof = signer.save_proof(stage / "android.apk", keys, stage / "build.tssproof")
    port = free_port()
    db = folder / "cloud.db"
    env = environment(folder, db)
    env.update(TISHUA_ADMIN_LOCAL_PORT=str(port), TISHUA_ANDROID_RELEASE_FILE=str(releases / release.LATEST),
               TSS_PUBLISH_TEST_KEY=secrets.token_hex(32))
    if args.java:
        env["TSS_PUBLISH_JAVA"] = str(args.java)
    process = subprocess.Popen([sys.executable, "-I", "-B", "-X", "utf8",
                                str(ROOT / "deploy/web_publish.py"), "serve", "--test-dir", str(folder)],
                               cwd=folder, env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(200):
            if (folder / "port").is_file():
                break
            if process.poll() is not None:
                raise RuntimeError("测试用发布助手未启动。")
            time.sleep(.05)
        env["TSS_PUBLISH_TEST_PORT"] = (folder / "port").read_text(encoding="ascii")
        owner = {"username": "临时演练站主", "password": secrets.token_hex(10)}
        subprocess.run([args.exe, "provision-owner"], env=env, cwd=folder, check=True,
                       input=json.dumps(owner).encode(), stdout=subprocess.DEVNULL, timeout=30)
        with running(args.exe, folder, env, port):
            if ui:
                yield {"base": f"http://{HOST}:{port}/admin/", "owner": owner,
                       "files": [str(stage / f) for f in ("android.apk", proof.name)],
                       "version": after["version"], "code": after["code"]}
            else:
                yield port, owner, db, before, after, stage, json.loads(proof.read_bytes()), releases
    finally:
        process.terminate()
        try:
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def verify(port, owner, db, before, after, stage, proof, releases):
    web = Web(port)
    web.call("publisher", status=401)
    web.call("login", owner)
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("INSERT INTO cloud_accounts(username,name_key,password_hash,created,role) "
                  "SELECT '测试审核员','测试审核员',password_hash,created,'admin' FROM cloud_accounts WHERE role='owner'")
    other = Web(port)
    other.call("login", dict(owner, username="测试审核员"))
    for cmd in publisher.METHODS:
        other.call(cmd, status=403)
    web.call("publisher", status=403, extra={"X-CSRF-Token": ""})
    assert observe(port, "192.0.2.1", before["code"]) == before
    old = (releases / release.LATEST).read_bytes()
    status = web.call("publisher")
    assert status["available"] and status["current"] == before
    fields = {"current_tag": status["current_tag"], "proof": proof, "force": True, "notes": after["notes"]}
    web.call("publisher-start", {**fields, "proof": dict(proof, code=after["code"] + 1)}, 400)
    web.call("publisher-start", {**fields, "current_tag": "stale"}, 409)
    web.call("publisher-start", {**fields, "notes": []}, 400)
    print("匿名、普通管理员、跨会话、旧清单和不匹配的签名均被拒绝。", flush=True)
    draft = web.call("publisher-start", fields)
    web.call("publisher-start", fields, 409)
    web.call("publisher-check", {"id": draft["id"], "notes": after["notes"], "force": True}, 400)
    web.call("publisher-discard", {"id": draft["id"]})
    assert not web.call("publisher")["draft"]

    def upload(duplicate=False):
        data = web.call("publisher-start", fields)
        for k, name in release.FILES.items():
            with (stage / name).open("rb") as source:
                while chunk := source.read(publisher.CHUNK):
                    body = {"id": data["id"], "platform": k, "offset": source.tell()-len(chunk),
                            "data": base64.b64encode(chunk).decode()}
                    res = web.call("publisher-chunk", body)
                    assert res["uploaded"] == source.tell()
                    if duplicate and body["offset"] == 0:
                        assert web.call("publisher-chunk", body) == res
                        saved = web.call("publisher")["draft"]
                        assert saved["uploaded"][k] == source.tell()
        info = web.call("publisher-check", {"id": data["id"], "notes": after["notes"], "force": True})
        assert info["code"] == after["code"] and info["seal"] and "proof" not in info
        return {"id": info["id"], "seal": info["seal"], "password": owner["password"], "percent": 50}

    body = upload(True)
    assert old == (releases / release.LATEST).read_bytes()
    web.call("publisher-apply", dict(body, password=secrets.token_hex(8)), 400)
    web.call("publisher-apply", dict(body, seal="wrong"), 409)
    web.call("publisher-apply", body)
    assert old == (releases / release.LATEST).read_bytes()
    print("分块、续传、重试去重、APK 版本、Android 签名、站主再次验证和预检快照通过。", flush=True)
    peers = {}
    for n in range(1, 65):
        addr = f"192.0.2.{n}"
        got = observe(port, addr, before["code"])
        assert got["min_code"] == before["min_code"]
        assert got == observe(port, addr, before["code"])
        peers[got["code"]] = addr
        if len(peers) == 2:
            break
    assert set(peers) == {before["code"], after["code"]}
    pilot = peers[after["code"]]
    assert observe(port, pilot, before["code"]-1) == before
    assert observe(port, None, before["code"]) == before
    assert observe(port, pilot) == {k: v for k, v in before.items() if k != "min_code"}
    assert login_status(port, before["code"]) == 401

    def advance(n):
        track = web.call("publisher")["rollout"]
        web.call("publisher-rollout", {"tag": track["tag"], "percent": n, "password": owner["password"]})

    advance(0)
    assert observe(port, pilot, before["code"]) == before
    advance(75)
    assert observe(port, pilot, before["code"])["code"] == after["code"]
    advance(-1)
    assert not web.call("publisher")["rollout"]
    assert (releases / str(after["code"]) / "android.apk").is_file()
    assert not (releases / str(after["code"]) / "windows.exe").exists()
    web.call("publisher-apply", upload())
    advance(100)
    print("灰度分组稳定、暂停、恢复、结束、同包复用和全量发布通过。", flush=True)
    state = web.call("publisher")
    assert not state["rollout"] and state["current"]["code"] == after["code"]
    assert state["current"]["min_code"] == after["code"]
    assert login_status(port, before["code"]) == 426
    assert observe(port, pilot, before["code"])["min_code"] == after["code"]
    for minimum in (0, after["code"]):
        state = web.call("publisher")
        web.call("publisher-policy", {"current_tag": state["current_tag"], "notes": ["调整提醒"],
                                      "minimum": minimum, "password": owner["password"]})
        assert login_status(port, before["code"]) == (426 if minimum else 401)
    state = web.call("publisher")
    web.call("publisher-start", dict(fields, current_tag=state["current_tag"]), 400)
    assert len(state["history"]) >= 8
    for k, file in release.FILES.items():
        assert release.metadata(releases / str(after["code"]) / file) == after[k]
    with closing(sqlite3.connect(db)) as c:
        history = c.execute("SELECT action,summary,target FROM web_audit WHERE action LIKE 'publisher%'").fetchall()
        assert len(history) >= 8 and owner["password"] not in str(history) and proof["signature"] not in str(history)
        assert c.execute("PRAGMA quick_check").fetchone() == ("ok",)
    print("最低版本、解除强制、再次启用、版本不可回退、文件一致性和审计脱敏通过。", flush=True)


def main():
    parser = argparse.ArgumentParser(description="只在临时回环环境验证站主发布全流程")
    parser.add_argument("exe", type=Path)
    parser.add_argument("--jar", type=Path, default=os.environ.get("TSS_TEST_JAR"))
    parser.add_argument("--java", type=Path, default=os.environ.get("TSS_PUBLISH_JAVA") or shutil.which("java"))
    parser.add_argument("--from-version", default="2.0.0")
    parser.add_argument("--to-version", default=VERSION)
    parser.add_argument("--dist", default=ROOT / "dist", type=Path)
    parser.add_argument("--ui", action="store_true")
    parser.add_argument("--ui-only", action="store_true")
    args = parser.parse_args()
    args.exe = args.exe.resolve(strict=True)
    args.dist = args.dist.resolve(strict=True)
    if args.jar is None or args.java is None:
        parser.error("请提供 --jar 与 --java。")
    args.jar = args.jar.resolve(strict=True)
    args.java = args.java.resolve(strict=True)
    if not args.ui_only:
        with tempfile.TemporaryDirectory(prefix="tss-web-publish-") as t:
            with isolated(args, Path(t), False) as data:
                verify(*data)
    if args.ui or args.ui_only:
        with tempfile.TemporaryDirectory(prefix="tss-web-publish-") as t:
            with isolated(args, Path(t), True) as data:
                subprocess.run(["node", str(ROOT / "scripts/admin_publish_ui_test.cjs")], cwd=t,
                               input=json.dumps(data).encode(), check=True, timeout=180)


if __name__ == "__main__":
    main()
