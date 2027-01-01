"""使用本机临时云服务检查登录上限、安装标识、并发和旧会话迁移。

用法：python scripts/session_policy_test.py <服务端可执行文件>
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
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


PHONE, TABLET, PC = "Android", "Android Tablet", "Windows"
LIMITS = {"total": 3, "phones": 2}
LIFETIME = 90 * 86400


def environment(folder, db):
    # 即使在部署机上运行，也只使用临时清单、临时数据库和回环地址。
    manifest = folder / "release.json"
    artifact = {"bytes": 1, "sha256": "0" * 64}
    manifest.write_text(json.dumps({
        "version": "0.0.1", "code": 1, "min_code": 1, "published": "2026-12-28",
        "notes": ["本机测试"], "notify": True, "android": artifact, "windows": artifact,
    }), encoding="utf-8")
    return dict(os.environ, TISHUA_HOST=HOST, TISHUA_CLOUD_ONLY="1", TISHUA_CLOUD_TOKEN="",
                TISHUA_DB=str(db), TISHUA_RELEASE_FILE=str(manifest))


def request(port, path, token=None, body=None, status=200, *, upgrade=None):
    headers = {"Content-Type": "application/json", "X-TSS-Version": "1"}
    if token:
        headers["X-Token"] = token
    if upgrade:
        headers["X-TSS-Platform"], headers["X-TSS-Install"] = upgrade
    payload = None if body is None else json.dumps(body).encode()
    with closing(HTTPConnection(HOST, port, timeout=30)) as client:
        client.request("GET" if body is None else "POST", "/api/cloud/" + path, payload, headers)
        with client.getresponse() as res:
            assert res.status == status, (path, "预期", status, "实际", res.status)
            result = json.loads(res.read())
    if status == 401:
        assert result.get("error") and not set(result).intersection(
            {"token", "username", "questions", "banks", "events", "items", "sessions"})
    assert not set(result).intersection({"installation_id", "installation_hash"})
    return result


def check(port, tokens, phones, role="user"):
    for token in tokens:
        profile = request(port, "profile", token)
        assert profile["role"] == role
        assert profile["session_limits"] == LIMITS
        assert profile["sessions"] == {"total": len(tokens), "phones": phones}
        assert "token" not in profile


def revoked(port, *tokens):
    for token in tokens:
        for path in ("profile", "banks", "public"):
            request(port, path, token, status=401)
        request(port, "study", token, {"after": 0, "events": []}, 401)
        request(port, "admin/members", token, {}, 401)


def simultaneous(login, platform, installations):
    # 发出顺序不代表事务提交顺序，要用服务器签发的设备编号判定新旧。
    barrier = Barrier(len(installations))

    def issue(installation):
        barrier.wait(timeout=10)
        return login(platform, installation)

    with ThreadPoolExecutor(max_workers=len(installations)) as pool:
        return sorted(pool.map(issue, installations), key=lambda row: row["device_id"])


def verify(executable, folder):
    db = folder / "accounts.db"
    env = environment(folder, db)
    owner = {"username": "临时站主", "password": secrets.token_hex(10)}
    user = {"username": "临时成员", "password": secrets.token_hex(10)}
    subprocess.run([executable, "provision-owner"], cwd=folder, env=env, check=True,
                   input=json.dumps(owner).encode(), stdout=subprocess.DEVNULL, timeout=30)
    with running(executable, folder, env) as port:
        def login(platform, installation, credentials=user, status=200):
            return request(port, "login", body={**credentials, "platform": platform,
                           "installation_id": installation}, status=status)

        shared, first, second, tablet = [secrets.token_hex(32) for _ in range(4)]
        original = login(PHONE, shared, owner)["token"]
        invite = request(port, "admin/invite", original, {})["code"]
        registration = {**user, "invite": invite, "platform": PC}
        request(port, "register", body={**registration, "installation_id": shared[:-1]}, status=400)
        desktop = request(port, "register", body={**registration, "installation_id": shared})["token"]
        with closing(sqlite3.connect(db)) as con:
            saved = [row[0] for row in con.execute("SELECT installation_hash FROM cloud_devices")]
            assert len(saved) == 2 and all(saved)
            assert not any(value in (shared, shared.encode(), bytes.fromhex(shared)) for value in saved)
        p1 = login(PHONE, first)["token"]
        p2 = login(PHONE, second)["token"]
        check(port, [desktop, p1, p2], 2)
        # 账号、安装标识都正确时，密码输错也不能挤掉已登录设备。
        login(PHONE, second, {**user, "password": user["password"] + "x"}, 401)
        check(port, [desktop, p1, p2], 2)
        p3 = login(PHONE, secrets.token_hex(32))["token"]
        revoked(port, p1)
        check(port, [desktop, p2, p3], 2)
        # 电脑比第一台手机更早登录，之前只能退出手机，此时才应轮到电脑。
        pad = login(TABLET, tablet)["token"]
        revoked(port, desktop)
        check(port, [p2, p3, pad], 2)
        renewed = login(TABLET, tablet)["token"]
        revoked(port, pad)
        check(port, [p2, p3, renewed], 2)
        check(port, [original], 1, "owner")
        print("手机上限优先、总数上限、平板分类、同安装替换、登录失败和跨账号隔离通过。")

        low, high = simultaneous(login, PHONE, [secrets.token_hex(32) for _ in range(2)])
        revoked(port, p2, p3)
        check(port, [renewed, low["token"], high["token"]], 2)
        # 特意过期最新会话。清理若晚于容量判断，会误删更早的有效平板。
        with closing(sqlite3.connect(db)) as con, con:
            con.execute("UPDATE cloud_devices SET issued=? WHERE id=?",
                        (int(time.time()) - LIFETIME, high["device_id"]))
        revoked(port, high["token"])
        check(port, [renewed, low["token"]], 1)
        pc = login(PC, shared)["token"]
        check(port, [renewed, low["token"], pc], 1)
        before, after = simultaneous(login, TABLET, [tablet, tablet])
        revoked(port, renewed, before["token"])
        retained = [after["token"], low["token"], pc]
        check(port, retained, 1)
        owners = [login(PHONE, secrets.token_hex(32), owner)["token"] for _ in range(2)]
        revoked(port, original)
        check(port, owners, 2, "owner")
        request(port, "admin/members", owners[-1], {})
        request(port, "disconnect", pc, {})
        check(port, retained[:2], 1)
        print("不同设备和同安装并发、过期优先回收、站主同限及退出释放名额通过。")

    with running(executable, folder, env) as port:
        check(port, owners, 2, "owner")
        check(port, retained[:2], 1)
        revoked(port, original, before["token"], pc)
        linux = request(port, "login", body={**owner, "platform": "Linux"})["token"]
        request(port, "login", body={**owner, "platform": PHONE, "installation_id": "z" * 64},
                status=400)
        check(port, [*owners, linux], 2, "owner")
        missing = request(port, "login", body=owner)["token"]
        unknown = request(port, "login", body={**owner, "platform": "未识别"})["token"]
        revoked(port, *owners)
        check(port, [linux, missing, unknown], 2, "owner")
        print("安装标识只存摘要、无效输入不占用邀请码和设备、缺失和未知类型计入手机通过。")


def migration(executable, folder):
    db = folder / "old.db"
    env = environment(folder, db)
    paired = [seed_legacy(db)]
    # 留出时间差，以便发现补录机型时错误地更新了登录时间。
    issued = int(time.time()) - 120
    with closing(sqlite3.connect(db)) as con, con:
        con.executescript("""
            ALTER TABLE cloud_devices ADD COLUMN account_id INTEGER NOT NULL DEFAULT 0;
            CREATE TABLE cloud_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL,
                name_key TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created INTEGER NOT NULL);
            INSERT INTO cloud_accounts VALUES (1,'甲组','甲组','unused',1),(2,'乙组','乙组','unused',1);
        """)

        def add(uid, platform, age=0):
            token = secrets.token_hex(32)
            con.execute("INSERT INTO cloud_devices(token_hash, platform, issued, account_id) VALUES(?,?,?,?)",
                        (sha256(token.encode()).digest(), platform, issued - age, uid))
            return token

        # 所有有效账号设备在同一秒签发，依靠唯一编号稳定排序。
        paired.extend(add(0, PHONE, LIFETIME + 1) for _ in range(3))
        a = [add(1, platform) for platform in (PC, PHONE, PHONE, PHONE)]
        b = [add(2, platform) for platform in (PC, PC, PHONE, PC)]
        expired = [add(1, PHONE, LIFETIME), add(2, PC, LIFETIME)]

    install = secrets.token_hex(32)
    for restart in range(2):
        with running(executable, folder, env) as port:
            if not restart:
                check(port, [a[0], a[2], a[3]], 2)
                # 旧平板补报机型仅生效一次。重复报送或与已绑定设备冲突都不能挤掉别人。
                request(port, "profile", a[2], upgrade=(TABLET, install))
                request(port, "profile", a[2], upgrade=(PHONE, secrets.token_hex(32)))
                request(port, "profile", a[3], upgrade=(TABLET, install))
            check(port, [a[0], a[2], a[3]], 1)
            check(port, b[1:], 1)
            revoked(port, a[1], b[0], *expired)
            for token in paired:
                assert len(request(port, "banks", token)["banks"]) == 1
                request(port, "public", token, status=403)
    with closing(sqlite3.connect(db)) as con:
        counts = dict(con.execute("SELECT account_id, count(*) FROM cloud_devices GROUP BY account_id"))
        assert counts == {0: 4, 1: 3, 2: 3}, counts
        assert con.execute("SELECT platform, issued FROM cloud_devices WHERE installation_hash=?",
                           (sha256(install.encode()).digest(),)).fetchall() == [(TABLET, issued)]
        assert con.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    print("旧库分账号迁移、同秒排序、平板补录、连续重启及四台旧配对设备保留通过。")


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("请启用断言并运行 python scripts/session_policy_test.py <服务端可执行文件>")
    program = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-sessions-") as work:
        verify(program, Path(work))
        migration(program, Path(work))
