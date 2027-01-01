"""强制更新的隔离回归。仅使用临时数据库、回环服务和脚本生成的账号。

python -B scripts/required_update_test.py <服务端程序> --ui
"""
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlsplit
import argparse
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

from build_version import CODE as CURRENT, VERSION as CURRENT_VERSION, future_version
from study_sync_test import ROOT, client_for, instance, provision, request, running


HOST = "127.0.0.1"
ANDROID_FIRST = 16
NEXT = CURRENT + 1
NEXT_VERSION = future_version()
DRAFT = "The ferry left at dawn."
NOTE = "这条笔记需要保留"


def publish(path, code, minimum=None):
    data = {
        "version": {CURRENT: CURRENT_VERSION, NEXT: NEXT_VERSION}[code],
        "code": code,
        "published": "2026-12-28",
        "notify": True,
        "notes": ["更新后可以继续使用本机题库。", "已保存的答案和笔记会保留。"],
        "android": {"bytes": 4567890, "sha256": "a" * 64},
    }
    if minimum is not None:
        data["min_code"] = minimum
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)
    return data


def fetch(base, route, expected, body=None, *, version=None, token=None, method=None):
    """不跟随重定向，报错信息中不包含登录请求或响应。"""
    address = urlsplit(base)
    assert address.scheme == "http" and address.hostname == HOST and address.port
    headers = {"Content-Type": "application/json"}
    if version is not None:
        headers["X-TSS-Version"] = str(version)
    if token:
        headers["X-Token"] = token
    payload = json.dumps(body, ensure_ascii=False).encode("utf8") if body is not None else None
    with closing(HTTPConnection(HOST, address.port, timeout=15)) as conn:
        conn.request(method or ("GET" if payload is None else "POST"),
                     "/api/" + route, payload, headers)
        with conn.getresponse() as res:
            assert res.status == expected, (route, version, res.status, expected)
            if method == "HEAD":
                return
            data = json.loads(res.read())
    if expected in (401, 426):
        assert data.get("error") and not set(data).intersection(
            {"bank", "banks", "questions", "token", "username", "events", "answers", "report"}
        ), route
    return data


def server_policy(address, path, owner):
    api = request(address)
    # 旧版客户端使用严格 JSON 解析器，向旧客户端添加字段会使更新入口失效。
    legacy_path=path.with_name("latest.json")
    release=publish(path, CURRENT)
    old=dict(release,version="0.8.3",code=15,windows={"bytes":8765432,"sha256":"b"*64})
    legacy_path.write_text(json.dumps(old,ensure_ascii=False),encoding="utf8")
    assert api("cloud/update")==old
    token=api("cloud/login",owner)["token"]
    assert api("cloud/banks",token=token)["banks"]==[]
    legacy_path.write_text(json.dumps(dict(old,min_code=15),ensure_ascii=False),encoding="utf8")
    required=publish(path,CURRENT,ANDROID_FIRST)
    assert api("cloud/update")==old
    assert api("cloud/update?after=14")==old
    assert fetch(address,"cloud/update",200,version=15)==dict(old,min_code=15)
    assert fetch(address,"cloud/update?platform=android",200,version=CURRENT)==required
    assert fetch(address,"cloud/update?platform=android&after=15",200,version=CURRENT)==required
    if CURRENT > ANDROID_FIRST:
        assert fetch(address, f"cloud/update?platform=android&after={ANDROID_FIRST}",
                     200, version=ANDROID_FIRST) == required
    assert "windows" not in api("cloud/update?platform=android")
    assert fetch(address,"cloud/banks",200,version=15,token=token)["banks"]==[]
    for v in (None,14,0,"invalid"):
        fetch(address, "cloud/public", 401, version=v)
        fetch(address, "cloud/public/1", 401, version=v, method="HEAD")
        fetch(address, "cloud/login", 426, owner, version=v)
        fetch(address, "cloud/register", 426, {**owner, "invite": ""}, version=v)
        for route, body in [
            ("cloud/banks", None),
            ("cloud/public?q=exam", None),
            ("cloud/public/1", None),
            ("cloud/study", {"after": 0, "events": []}),
            ("cloud/account/devices", {"action": "list"}),
            ("cloud/bank-updates", {"action": "catalog"}),
            ("cloud/corrections", {"action": "list", "scope": "mine"}),
        ]:
            fetch(address, route, 426, body, token=token, version=v)
    # 需要更新与登录失效是两种状态，旧程序的请求不能把有效登录吊销。
    for v in sorted({ANDROID_FIRST, CURRENT, NEXT}):
        assert fetch(address, "cloud/public", 200, version=v, token=token)["total"] == 0
        assert fetch(address, "cloud/banks", 200, version=v, token=token)["banks"] == []
        fetch(address, "cloud/public", 401, version=v)
    another = fetch(address, "cloud/login", 200, owner, version=CURRENT)["token"]
    fetch(address, "cloud/disconnect", 200, {}, token=another)
    fetch(address, "cloud/public", 401, token=another, version=CURRENT)
    print("旧版更新入口兼容，匿名访问 401，登录态低版本 426，达标版本可用。")


def seed(base):
    api = request(base)
    bank = api("import/commit", {
        "bank_name": "本机更新测试卷", "format": "csv",
        "content": "题型,题干,答案,章节,解析\n段落翻译,清晨渡船开了。,The ferry left at dawn.,翻译,注意时态。",
    })["bank_id"]
    exam = api("exam/start", {"bank_id": bank, "count": 1, "duration_min": 30})
    qid = exam["questions"][0]["id"]
    eid = exam["exam_id"]
    api(f"questions/{qid}", {"note": NOTE, "bookmarked": True}, "PATCH")
    api("practice/answer", {"question_id": qid, "answer": "Dawn.", "self_check": False})
    api(f"exam/{eid}/answer", {"question_id": qid, "answer": DRAFT})
    return bank, qid, eid


def preserved(base, ids, draft=DRAFT):
    bank, qid, eid = ids
    api = request(base)
    item = api(f"questions/{qid}")["question"]
    assert item["bookmarked"] and item["note"] == NOTE and item["wrong_status"] == "active"
    exam = api(f"exam/{eid}")
    assert exam["bank_id"] == bank and exam["status"] == "ongoing"
    assert exam["answers"][str(qid)] == draft


def locked(base, address, ids):
    bank, qid, eid = ids
    status = request(base)("update/status")
    assert status["mandatory"] is True and status["available"] is True
    assert status["code"] == CURRENT and status["latest"]["code"] == NEXT
    assert status["latest"]["min_code"] == NEXT
    assert status["android_url"] == f"{address}/releases/{NEXT}/android.apk"
    assert "windows_url" not in status and "windows" not in status["latest"]
    for route, body in (
        ("banks", None),
        (f"questions/{qid}", None),
        ("practice/start", {"bank_id": bank, "mode": "memorize"}),
        ("exam/start", {"bank_id": bank}),
        (f"exam/{eid}", None),
        (f"exam/{eid}/submit", {}),
    ):
        fetch(base, route, 426, body)
    # 伪造客户端版本不应解除本机锁。检查更新与健康检查本身仍然可用。
    fetch(base, "banks", 426, version=NEXT)


@contextmanager
def restart(exe, work, env, port):
    """旧进程已经退出，复用原回环端口，无需更改测试客户端中的地址。"""
    proc = subprocess.Popen([exe], cwd=work, env={**env, "PORT": str(port)},
                            stdout=subprocess.DEVNULL)
    try:
        for _ in range(120):
            if proc.poll() is not None:
                raise RuntimeError("临时服务未能重启")
            try:
                with socket.create_connection((HOST, port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("等待临时服务超时")
        yield
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=6)


def ui(mode, base, address, path, ids):
    subprocess.run(["node", str(ROOT / "scripts/required_update_ui.cjs"), mode,
                    base, address, str(path), str(ids[2]), str(NEXT),
                    CURRENT_VERSION, NEXT_VERSION], check=True, timeout=100)


def verify(exe, work, use_ui):
    path = work / "release.json"
    publish(path, CURRENT)
    env =  {**os.environ, "TISHUA_DB": str(work / "cloud.db"),
           "TISHUA_RELEASE_FILE": str(path.with_name("latest.json")), "TISHUA_ANDROID_RELEASE_FILE": str(path), "TISHUA_HOST": HOST,
           "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": ""}
    owner = {"username": "测试站点", "password": secrets.token_hex(8)}
    provision(exe, env, owner)
    with running(exe, work, env) as port:
        address = f"http://{HOST}:{port}"
        server_policy(address, path, owner)
        client = client_for(work, address)
        with instance(client, work, "", "local") as base:
            api = request(base)
            assert api("cloud/login", owner)["account_id"] > 0
            assert api("cloud/plaza")["total"] == 0
            assert api("update/status")["mandatory"] is False
            assert api("update")["available"] is False
            ids = seed(base)
            publish(path, NEXT, ANDROID_FIRST)
            info = api("update")
            assert info["available"] and not info["mandatory"]
            preserved(base, ids)
            publish(path, NEXT, NEXT)
            fetch(base, "cloud/plaza", 426)
            assert api("settings/cloud")["configured"], "版本过低不能清除有效账号"
            # 普通更新被提升为强制，即便已经看过同版更新，也要马上通知。
            assert fetch(address, f"cloud/update?platform=android&after={NEXT}", 200, version=CURRENT)["min_code"] == NEXT
            assert api(f"update?after={NEXT}")["mandatory"] is True
            locked(base, address, ids)
            publish(path, CURRENT, 0)
            assert api("update")["mandatory"] is True
            locked(base, address, ids)
            path.write_text("{}", encoding="utf-8")
            assert api("update", reject=True) == 400
            locked(base, address, ids)
        print("普通更新不阻塞，强制更新保护本机题目和交卷，旧清单和损坏清单无法解除。")
        if use_ui:
            publish(path, NEXT, ANDROID_FIRST)
            with instance(client, work, "", "ui") as base:
                ui_ids = seed(base)
                ui("online", base, address, path, ui_ids)
                locked(base, address, ui_ids)

    # 实际关闭云端与客户端进程，用新的客户端进程和旧数据库验证离线持久化。
    with instance(client, work, "", "local") as base:
        locked(base, address, ids)
        assert request(base)("update", reject=True) == 400
        locked(base, address, ids)
    with instance(client, work, "", "fresh") as base:
        assert request(base)("update/status")["mandatory"] is False
        assert request(base)("banks")["banks"]
    if use_ui:
        with instance(client, work, "", "ui") as base:
            ui("offline", base, address, path, ui_ids)
            locked(base, address, ui_ids)
    print("离线重启仍保留强制更新，新数据库首次离线可用。")

    publish(path, NEXT, NEXT)
    with restart(exe, work, env, port):
        if use_ui:
            with instance(client, work, "", "ui") as base:
                ui("restore", base, address, path, ui_ids)
                preserved(base, ui_ids, "The morning ferry set off at dawn.")
        publish(path, NEXT, 0)
        with instance(client, work, "", "local") as base:
            api = request(base)
            locked(base, address, ids)
            unlocked = api("update")
            assert unlocked["available"] and not unlocked["mandatory"]
            assert not api("update/status")["mandatory"]
            preserved(base, ids)
            assert api("cloud/profile")["username"] == owner["username"]
    for db in work.glob("*.db"):
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("PRAGMA quick_check").fetchall() == [("ok",)]
            assert not conn.execute("PRAGMA foreign_key_check").fetchone()
    print("同版本明确撤回限制后恢复，原账号、错题、收藏、笔记和未交卷草稿完整。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--ui", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        sys.exit("请启用 Python 断言。")
    os.environ["CARGO_NET_OFFLINE"] = "true"
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost"
    for key in ("TISHUA_CLOUD_ONLY", "TISHUA_RELEASE_FILE", "TISHUA_ANDROID_RELEASE_FILE"):
        os.environ.pop(key, None)
    with tempfile.TemporaryDirectory(prefix="tss-required-") as folder:
        verify(str(args.exe.resolve(strict=True)), Path(folder), args.ui)


if __name__ == "__main__":
    main()
