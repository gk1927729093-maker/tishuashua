"""使用独立临时服务器验证登录设备管理。传入服务端程序路径，附加 --ui 可运行本机客户端回归。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from threading import Barrier
import time

from account_cloud_test import HOST, running, seed_legacy
from session_policy_test import environment, request, revoked, LIMITS, LIFETIME, PC, PHONE, TABLET

ENDPOINT = "account/devices"
LIST = {"action": "list"}


def setup(exe, work):
    db = work / "cloud.db"
    paired = seed_legacy(db)
    env = environment(work, db)
    owner = {"username": "合成站主", "password": secrets.token_hex(12)}
    subprocess.run([exe, "provision-owner"], cwd=work, env=env, input=json.dumps(owner).encode(),
                   check=True, timeout=30, stdout=subprocess.DEVNULL)
    return db, paired, env, owner


def raw(port, token, body):
    # 并发冲突、错误结构和超大请求可能没有 JSON 响应。
    headers = {"X-Token": token, "Content-Type": "application/json", "X-TSS-Version": "1"}
    with closing(HTTPConnection(HOST, port, timeout=20)) as conn:
        conn.request("POST", "/api/cloud/" + ENDPOINT, json.dumps(body).encode(), headers)
        with conn.getresponse() as response:
            response.read()
            return response.status


def verify(exe, work):
    db, paired, env, owner = setup(exe, work)
    with running(exe, work, env) as port:
        def login(platform, installation=None):
            body = {**owner, "platform": platform}
            if installation:
                body["installation_id"] = installation
            return request(port, "login", body=body)

        def inspect(actor, *others, phones, body=LIST):
            data = request(port, ENDPOINT, actor["token"], body)
            assert set(data) == {"devices", "sessions", "session_limits"}
            assert data["session_limits"] == LIMITS
            assert data["sessions"] == {"total": len(others) + 1, "phones": phones}
            items = data["devices"]
            actors = [actor] + sorted(others, key=lambda x: -x["device_id"])
            assert [d["device_id"] for d in items] == [x["device_id"] for x in actors]
            for index, row in enumerate(items):
                assert set(row) == {"current", "device_id", "platform", "issued", "name"}
                assert row["current"] is (index == 0)
                assert 0 < row["issued"] <= int(time.time()) + 2
                assert row["platform"] in (PHONE, TABLET, PC, "Linux", "其他设备")
            return {row["device_id"]: row for row in items}

        def rename(target, name):
            return {"action": "rename", "device_id": target["device_id"], "name": name}

        def revoke(target):
            return {"action": "revoke", "device_id": target["device_id"]}

        request(port, ENDPOINT, None, LIST, 401)
        request(port, ENDPOINT, paired, LIST, 403)
        shared, mobile, extra = [secrets.token_hex(32) for _ in range(3)]
        pc = login(PC, shared)
        first = login(PHONE, mobile)
        second = login(PHONE, extra)
        invitation = request(port, "admin/invite", pc["token"], {})["code"]
        user = {"username": "合成成员", "password": secrets.token_hex(8)}
        other = request(port, "register", body={**user, "invite": invitation,
                        "platform": PC, "installation_id": shared})
        rows = inspect(pc, first, second, phones=2, body=rename(pc, "  本机电脑  "))
        assert rows[pc["device_id"]]["name"] == "本机电脑"
        assert inspect(other, phones=0)[other["device_id"]]["name"] == ""
        inspect(other, phones=0, body=rename(other, "成员设备"))
        assert inspect(pc, first, second, phones=2)[pc["device_id"]]["name"] == "本机电脑"
        for actor, target in ((pc, other), (other, pc), (pc, {"device_id": -1})):
            for operation in (revoke(target), rename(target, "禁止")):
                request(port, ENDPOINT, actor["token"], operation, 409)
        request(port, ENDPOINT, pc["token"], revoke(pc), 400)
        for invalid in ("a\nb", "ab\u202e", "甲" * 25):
            request(port, ENDPOINT, pc["token"], rename(first, invalid), 400)
        assert raw(port, pc["token"], {**LIST, "account_id": other["account_id"]}) == 422
        assert raw(port, pc["token"], {**revoke(other), "account_id": other["account_id"]}) == 422
        assert raw(port, pc["token"], rename(pc, "x" * 4500)) == 413
        print("匿名、配对、自退、跨账号、输入限制、脱敏字段和两台手机名额检查通过。")

        inspect(pc, first, second, phones=2, body=rename(first, "手机一号"))
        newer = login(PHONE, mobile)
        revoked(port, first["token"])
        request(port, ENDPOINT, first["token"], revoke(pc), 401)
        for body in (rename(first, "过时"), revoke(first)):
            request(port, ENDPOINT, pc["token"], body, 409)
        rows = inspect(newer, pc, second, phones=2)
        assert rows[newer["device_id"]]["name"] == "手机一号"
        barrier = Barrier(2)

        def attempt(actor):
            barrier.wait(timeout=10)
            return raw(port, actor["token"], revoke(second))

        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(attempt, (pc, newer))) == [200, 409]
        revoked(port, second["token"])
        request(port, ENDPOINT, second["token"], LIST, 401)
        rows = inspect(pc, newer, phones=1, body=rename(newer, "　"))
        assert rows[newer["device_id"]]["name"] == ""
        inspect(pc, phones=0, body=revoke(newer))
        revoked(port, newer["token"])
        print("并发退出、旧列表防误退、撤销后拒绝访问、复登保留和清空名称检查通过。")

        legacy = login(PHONE)
        rows = inspect(pc, legacy, phones=1, body=rename(legacy, "旧平板"))
        issued = rows[legacy["device_id"]]["issued"]
        request(port, "profile", legacy["token"], upgrade=(TABLET, extra))
        rows = inspect(pc, legacy, phones=0)
        assert rows[legacy["device_id"]]["issued"] == issued
        assert rows[legacy["device_id"]]["platform"] == TABLET
        renewed = login(TABLET, extra)
        revoked(port, legacy["token"])
        assert inspect(pc, renewed, phones=0)[renewed["device_id"]]["name"] == "旧平板"
        with closing(sqlite3.connect(db)) as con, con:
            con.execute("UPDATE cloud_devices SET issued=? WHERE id=?",
                        (int(time.time()) - LIFETIME, renewed["device_id"]))
        request(port, ENDPOINT, pc["token"], revoke(renewed), 409)
        request(port, ENDPOINT, renewed["token"], LIST, 401)
        inspect(pc, phones=0)
        request(port, "close-account", other["token"], {"password": user["password"], "confirm": "注销"})
        with closing(sqlite3.connect(db)) as con:
            assert con.execute("SELECT count(*) FROM cloud_device_names WHERE account_id=?",
                               (other["account_id"],)).fetchone() == (0,)
            assert con.execute("PRAGMA foreign_key_check").fetchall() == []
    with running(exe, work, env) as port:
        assert inspect(pc, phones=0)[pc["device_id"]]["name"] == "本机电脑"
        revoked(port, renewed["token"], other["token"])
    print("旧版补录、过期、注销清理及重启检查通过。")


def ui(exe, work):
    from account_ui_test import client_for
    from ui_smoke_test import instance
    db, _, env, owner = setup(exe, work)
    with ExitStack() as stack:
        port = stack.enter_context(running(exe, work, env))
        cloud = f"http://127.0.0.1:{port}"
        app = client_for(work, cloud)
        url = stack.enter_context(instance(app, work, "", "devices"))
        script = Path(__file__).with_name("device_center_ui.cjs")
        subprocess.run(["node", str(script), url, cloud], check=True,
                       env={**os.environ, "TSS_SYNTHETIC": json.dumps(owner),
                            "NO_PROXY": "127.0.0.1,localhost"})
    with closing(sqlite3.connect(db)) as con:
        assert con.execute("PRAGMA quick_check").fetchone() == ("ok",)


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) < 2 or sys.argv[2:] not in ([], ["--ui"]):
        sys.exit("请启用断言，指定服务端可执行文件路径，可选附加 --ui。")
    executable = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="tss-devices-") as folder:
        verify(executable, Path(folder))
    if "--ui" in sys.argv:
        with tempfile.TemporaryDirectory(prefix="tss-devices-ui-") as folder:
            ui(executable, Path(folder))
