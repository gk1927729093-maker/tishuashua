"""账号云题库端到端测试。使用临时旧版数据库和回环地址，不读取真实账号或题库。

用法：python scripts/account_cloud_test.py <服务端可执行文件>
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode


HOST = "127.0.0.1"
NAME = "同名算术题库"
ALICE, BOB = "甲组_Alice-1", "乙组_Bob-2"
LEGACY_STEM = "一加一等于二。"


def sample(stem):
    return {"name": NAME, "description": "加法练习", "color": "green",
            "questions": [{"qtype": "judge", "stem": stem, "answer": "对"}]}


def seed_legacy(path):
    # 保留旧版全局唯一索引和已配对设备，检验首次启动能否无损迁移。
    token = secrets.token_hex(32)
    payload = json.dumps(sample(LEGACY_STEM)["questions"], ensure_ascii=False)
    with closing(sqlite3.connect(path)) as db, db:
        db.executescript("""
            CREATE TABLE cloud_banks (
                id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT 'blue',
                question_count INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
            );
            CREATE UNIQUE INDEX idx_cloud_banks_name ON cloud_banks(name);
            CREATE TABLE cloud_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash BLOB NOT NULL UNIQUE,
                platform TEXT NOT NULL, issued INTEGER NOT NULL
            );
        """)
        db.execute("INSERT INTO cloud_devices VALUES (1, ?, 'Windows', ?)",
                   (hashlib.sha256(token.encode()).digest(), int(time.time())))
        db.execute("""INSERT INTO cloud_banks VALUES
                      (1, ?, '加法练习', 'green', 1, ?, ?, datetime('now'), datetime('now'))""",
                   (NAME, payload, len(payload.encode())))
    return token


@contextmanager
def running(executable, folder, env, port=None):
    if port is None:
        with socket.socket() as sock:
            sock.bind((HOST, 0))
            port = sock.getsockname()[1]
    proc = subprocess.Popen([executable], cwd=folder, env={**env, "PORT": str(port)},
                            stdout=subprocess.DEVNULL)
    try:
        for _ in range(120):
            if proc.poll() is not None:
                raise RuntimeError(f"测试服务提前退出，退出码 {proc.returncode}")
            try:
                with socket.create_connection((HOST, port), timeout=.25):
                    break
            except OSError:
                time.sleep(.05)
        else:
            raise RuntimeError("测试服务未在回环地址启动")
        yield port
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def keys(value):
    if isinstance(value, dict):
        for key, child in value.items():
            yield key.lower().replace("_", "")
            yield from keys(child)
    elif isinstance(value, list):
        for child in value:
            yield from keys(child)


def verify(executable, folder):
    db = folder / "accounts.db"
    legacy = seed_legacy(db)
    env = {**os.environ, "TISHUA_DB": str(db), "TISHUA_HOST": HOST,
           "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": ""}
    # 注册用带前导零的 6 位数字，改密用 6 位混合字符，另一账号覆盖 128 位上限。
    password = f"0{secrets.randbelow(100000):05d}"
    changed, other = "a" + secrets.token_hex(3)[:5], secrets.token_hex(64)
    sensitive = {legacy, password, changed, other}

    def manage(*args):
        return subprocess.check_output([executable, *args], cwd=folder, env=env,
                                       timeout=20).decode().strip()

    def invite():
        code = manage("invite-code")
        assert len(code) == 12 and code.isascii() and code.isalnum(), "邀请码格式无效"
        sensitive.add(code)
        return code

    def call(method, path, token=None, body=None, *, reject=False, status=200):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Token"] = token
        raw = None if body is None else json.dumps(body, ensure_ascii=False).encode()
        with closing(http.client.HTTPConnection(HOST, port, timeout=30)) as client:
            client.request(method, "/api/cloud/" + path, raw, headers)
            response = client.getresponse()
            data = response.read().decode()
        # 拒绝请求不能靠限流、路由方法错误或服务端异常通过。
        expected = (400, 401, 403, 404, 409, 422) if reject else (status,)
        assert response.status in expected, (method, path, "预期", expected, "实际", response.status)
        result = json.loads(data) if data.lstrip().startswith("{") else {}
        session = response.status == 200 and path in ("register", "login", "pair")
        if session:
            assert result["token"] and result["token"] not in sensitive, "设备凭据为空或重复"
            assert result["device_id"] > 0
            if path != "pair":
                assert result["username"].casefold() == body["username"].casefold()
            sensitive.add(result["token"])
        meta = {k: v for k, v in result.items() if not session or k != "token"}
        text = json.dumps(meta, ensure_ascii=False) if result else data
        fields = set(keys(meta))
        assert not any(value in text for value in sensitive), (path, "响应泄露凭据")
        assert fields.isdisjoint({"token", "tokenhash", "password", "passwordhash", "invite",
                                  "invitecode", "codehash", "salt"}), (path, "响应包含凭据字段")
        if path.startswith("public"):
            if response.status == 200:
                assert response.getheader("X-TSS-Plaza") == "account"
                assert response.getheader("Cache-Control") == "private, no-store"
            else:
                assert fields.isdisjoint({"banks", "bank", "questions", "total", "downloads"})
                assert NAME not in text
                if response.status == 401 and not token and method == "GET":
                    assert "登录" in text and "更新" in text, "旧版客户端缺少登录和更新提示"
            assert fields.isdisjoint({"username", "user", "userid", "owner", "ownerid",
                                      "account", "accountid", "deviceid", "author"}), "广场泄露身份字段"
            assert all(name.casefold() not in text.casefold() for name in (ALICE, BOB)), "广场泄露账号"
        return result

    def register(name, secret, code, *, reject=False):
        return call("POST", "register", body={"username": name, "password": secret,
                    "invite": code, "platform": "Windows"}, reject=reject)

    def login(secret, *, reject=False, platform="Android"):
        return call("POST", "login", body={"username": ALICE.swapcase(), "password": secret,
                    "platform": platform}, reject=reject)

    def personal(token, bank_id=None, published=False):
        data = call("GET", "banks", token)
        rows = data["banks"]
        assert [b["id"] for b in rows] == ([] if bank_id is None else [bank_id]), "账号题库范围错误"
        assert data["used_bytes"] == sum(b["size"] for b in rows) <= data["quota_bytes"]
        assert data["max_banks"] >= 1 and data["quota_bytes"] > 0
        if rows:
            row = rows[0]
            assert row["name"] == NAME and row["question_count"] == 1 and row["size"] > 0
            assert {"created_at", "updated_at", "color", "description"} <= row.keys()
            assert row["published"] is published and type(row["revision"]) is int
            assert type(row["downloads"]) is int and row["downloads"] >= 0
            assert "questions" not in row
            return row

    def square(token, bank_id=None, query=""):
        data = call("GET", "public?" + urlencode({"q": query, "page": 1}), token)
        rows = data["banks"]
        assert data["page"] == 1 and data["page_size"] > 0 and data["total"] == len(rows)
        assert [b["id"] for b in rows] == ([] if bank_id is None else [bank_id]), "广场可见范围错误"
        if rows:
            row = rows[0]
            assert {"id", "name", "description", "color", "question_count", "size",
                    "published_at", "downloads"} <= row.keys()
            assert row["name"] == NAME and row["question_count"] == 1 and row["published_at"]
            assert "questions" not in row
            return row

    def download(bank_id, stem, token, *, public=False):
        path = ("public/" if public else "banks/") + str(bank_id)
        bank = call("GET", path, token)["bank"]
        assert bank["id"] == bank_id and bank["name"] == NAME
        assert bank["question_count"] == len(bank["questions"]) == 1
        question = bank["questions"][0]
        assert question["stem"] == stem and question["answer"] == "对"

    def publish(token, bank_id, revision, published=True, *, reject=False):
        call("POST", f"banks/{bank_id}/publish", token,
             {"published": published, "revision": revision}, reject=reject)

    def hidden(token, bank_id):
        square(token)
        for method in ("GET", "HEAD"):
            call(method, f"public/{bank_id}", token, status=404)

    def denied_plaza(token, bank_id, status):
        # 使用真实存在且已发布的合成题库，防止未发布的 404 掩盖权限错误。
        for path in ("public", "public?" + urlencode({"q": "算术"}), f"public/{bank_id}"):
            for method in ("GET", "HEAD"):
                call(method, path, token, status=status)

    with running(executable, folder, env) as port:
        first = personal(legacy, 1)
        pair_code = manage("pair-code")
        sensitive.add(pair_code)
        paired = call("POST", "pair", body={"code": pair_code, "platform": "Android"})["token"]
        download(1, LEGACY_STEM, paired)
        publish(legacy, 1, first["revision"], reject=True)
        call("GET", "banks", reject=True)

        cancelled = invite()
        manage("cancel-invites")
        register("取消测试", password, cancelled, reject=True)
        register("无邀请码", password, "", reject=True)
        one = invite()
        for name in ("甲", "名" * 25, "名字!"):
            register(name, password, one, reject=True)
        for invalid in ("x" * 5, "x" * 129, " " * 6):
            register("验证长度", invalid, one, reject=True)
        alice = register(ALICE, password, one)
        register("重复使用", password, one, reject=True)
        two = invite()
        register(ALICE.swapcase(), other, two, reject=True)
        # 校验失败或账号重名时，未使用的邀请码仍可用于一次有效注册。
        bob = register(BOB, other, two)
        a, b = alice["token"], bob["token"]
        hidden(b, 1)
        login(other, reject=True)
        mobile = login(password)
        assert mobile["device_id"] != alice["device_id"]
        call("POST", "password", a, {"current_password": other, "new_password": changed}, reject=True)
        for invalid in (password[:5], " " * 6, "x" * 129):
            call("POST", "password", a, {"current_password": password, "new_password": invalid}, reject=True)
        personal(mobile["token"])
        call("POST", "password", a, {"current_password": password, "new_password": changed})
        call("GET", "banks", mobile["token"], reject=True)
        personal(a)
        personal(b)
        print("旧库迁移、邀请码、6 位数字注册、密码长度边界、改密和会话隔离通过")

        original = sample("二加二等于四。")
        different = sample("三加三等于六。")
        aid = call("POST", "banks", a, original)["id"]
        bid = call("POST", "banks", b, different)["id"]
        assert len({1, aid, bid}) == 3
        path = f"banks/{aid}"
        call("POST", "banks", a, original, reject=True)
        row = personal(a, aid)
        personal(b, bid)
        personal(paired, 1)
        assert call("GET", "info", a)["bank_count"] == 1
        call("GET", "banks/1", a, reject=True)
        call("GET", path, legacy, reject=True)
        call("GET", path, b, reject=True)
        # 换成未占用的库名，排除同名冲突掩盖越权写入的可能。
        foreign = {**different, "name": "跨账号改名测试"}
        call("PUT", path, b, foreign, reject=True)
        call("POST", "banks", b, {**foreign, "replace_id": aid}, reject=True)
        call("DELETE", path, b, reject=True)
        publish(b, aid, row["revision"], reject=True)
        publish(None, aid, row["revision"], reject=True)
        download(aid, original["questions"][0]["stem"], a)
        download(bid, different["questions"][0]["stem"], b)
        hidden(b, aid)
        publish(a, aid, row["revision"])
        call("PUT", path, a, {**different,"expected_revision":row["revision"]}, reject=True)
        call("DELETE", path + "?revision=" + str(row["revision"]), a, reject=True)
        for denied, status in ((None, 401), (legacy, 403), (paired, 403), (mobile["token"], 401)):
            denied_plaza(denied, aid, status)
        call("HEAD", f"public/{aid}", b)
        visible = square(b, aid, "算术")
        assert visible["downloads"] == 0
        call("GET", path, b, reject=True)
        call("GET", f"public/{bid}", b, status=404)
        square(b, query="不相干的关键词")
        download(aid, original["questions"][0]["stem"], b, public=True)
        assert square(b, aid)["downloads"] == visible["downloads"] + 1
        assert personal(a, aid, True)["downloads"] == visible["downloads"] + 1
        print("私有读写隔离、主动发布、游客和旧配对及失效会话拦截、登录后跨账号检索与下载通过")

    # 同一个临时数据库再次启动，确保迁移可重复执行，同名数据和旧设备凭据均保留。
    with running(executable, folder, env) as port:
        download(1, LEGACY_STEM, legacy)
        personal(paired, 1)
        personal(b, bid)
        call("GET", "banks", mobile["token"], reject=True)
        login(password, reject=True)
        current = login(changed)
        download(aid, original["questions"][0]["stem"], current["token"])
        call("POST", "disconnect", current["token"])
        call("GET", "banks", current["token"], reject=True)
        row = personal(a, aid, True)
        square(b, aid)
        publish(b, aid, row["revision"], False, reject=True)
        publish(a, aid, row["revision"], False)
        hidden(b, aid)

        for method, stem in (("PUT", "四加四等于八。"), ("POST", "五加五等于十。")):
            publish(a, aid, personal(a, aid)["revision"])
            old = personal(a, aid, True)["revision"]
            body = sample(stem)
            if method == "POST":
                body["replace_id"] = aid
            call(method, path if method == "PUT" else "banks", a, body)
            assert personal(a, aid)["revision"] > old
            publish(a, aid, old, reject=True)
            hidden(b, aid)
            download(aid, stem, a)
        publish(a, aid, personal(a, aid)["revision"])
        download(aid, stem, b, public=True)
        call("DELETE", path, a)
        hidden(b, aid)
        personal(a)
        devices = manage("devices")
        assert not any(value in devices for value in sensitive), "管理列表泄露凭据"
        manage("revoke", str(alice["device_id"]))
        call("GET", "banks", a, reject=True)
        download(bid, different["questions"][0]["stem"], b)
        print("重启持久化、退出与撤销、主动撤下、两种覆盖、旧版本拒绝和删除同步通过")

        # 模拟空间已满，避免测试本身写入 100 MiB 文件。替换时应扣除旧副本所占容量。
        with closing(sqlite3.connect(db)) as con, con:
            stored = con.execute("SELECT password_hash FROM cloud_accounts").fetchall()
            assert len(stored) == 2 and all(row[0].startswith("$argon2id$") for row in stored)
            assert all(secret not in row[0] for secret in (password, changed, other) for row in stored)
            con.execute("UPDATE cloud_banks SET size=? WHERE id=?",(100*1024*1024,bid))
        call("POST","banks",b,{**different,"name":"超出空间"},reject=True)
        call("PUT",f"banks/{bid}",b,different)
        assert personal(b, bid)["size"] < 1024*1024
        call("POST","close-account",b,{"password":other,"confirm":"删除"},reject=True)
        call("POST","close-account",b,{"password":changed,"confirm":"注销"},reject=True)
        personal(b,bid)
        call("POST","close-account",b,{"password":other,"confirm":"注销"})
        call("GET","banks",b,reject=True)
        with closing(sqlite3.connect(db)) as con:
            assert not con.execute("SELECT 1 FROM cloud_banks WHERE id=?",(bid,)).fetchone()
        print("密码存储、配额核算、注销保护和数据清理通过")

    with running(executable, folder, env) as port:
        stale = invite()
        with closing(sqlite3.connect(db)) as con, con:
            con.execute("UPDATE cloud_invites SET expires=?",(int(time.time())-1,))
        register("已超时",password,stale,reject=True)
        once = invite()
        def redeem(index):
            body=json.dumps({"username":"并发用户"+str(index),"invite":once,"password":other}).encode()
            with closing(http.client.HTTPConnection(HOST,port,timeout=30)) as client:
                client.request("POST","/api/cloud/register",body,{"Content-Type":"application/json"})
                reply=client.getresponse()
                reply.read()
                return reply.status
        with ThreadPoolExecutor(max_workers=4) as pool:
            states=list(pool.map(redeem,range(4)))
        assert states.count(200)==1 and set(states)<={200,400,429}, states
        with closing(sqlite3.connect(db)) as con:
            assert con.execute("SELECT count(*) FROM cloud_accounts WHERE username LIKE '并发用户%'").fetchone()[0]==1
            assert con.execute("PRAGMA quick_check").fetchone()[0]=="ok"
        print("邀请码超时和四请求并发仅一次成功通过")
        previous_login = login(changed)

    with running(executable, folder, env) as port:
        # 旧客户端未携带安装标识，登录两台手机和一台电脑后仍能各自访问账号。
        logins = [previous_login, login(changed), login(changed, platform="Windows")]
        for device in logins:
            personal(device["token"])
        logins.append(login(changed))
        call("GET", "banks", logins[0]["token"], status=401)
        for device in logins[1:]:
            personal(device["token"])
        with closing(sqlite3.connect(db)) as con, con:
            # 测试机上的 Python 可能链接旧版 SQLite，直接传入 Unix 时间。
            con.execute("UPDATE cloud_devices SET issued=? WHERE id=?",
                        (int(time.time())-90*86400, logins[1]["device_id"]))
        call("GET", "banks", logins[1]["token"], status=401)
        personal(logins[2]["token"])
        token = logins[-1]["token"]
        personal(token)
        print("三台设备中两台手机并用、旧手机退出、90 天过期和有效登录保留通过")

        # 公开列表跨页，同一关键词同时出现在公开题库与私有副本的简介中。
        created = []
        for i in range(22):
            item = {**sample("一加二等于三。"), "name": f"练习 {i:02d}",
                    "description": "分页核对" + (" 100%_精度" if i == 0 else "")}
            created.append(call("POST", "banks", token, item)["id"])
        rows = {row["id"]: row for row in call("GET", "banks", token)["banks"]}
        for bank_id in created[:-1]:
            publish(token, bank_id, rows[bank_id]["revision"])
        denied_plaza(logins[1]["token"], created[0], 401)

        def results(query, page):
            return call("GET", "public?" + urlencode({"q": query, "page": page}), token)

        first, second, empty = [results("分页核对", n) for n in (1, 2, 3)]
        assert all(p["page_size"] == 20 and p["total"] == 21 for p in (first, second, empty))
        assert [len(p["banks"]) for p in (first, second, empty)] == [20, 1, 0]
        assert [b["id"] for b in first["banks"] + second["banks"]] == list(reversed(created[:-1]))
        assert results("%_", 1)["total"] == 1
        assert results("练习 21", 1)["total"] == 0
        assert results("甲"*64, 1)["total"] == 0
        call("GET", "public?" + urlencode({"q": "甲"*65}), token, status=400)
        call("GET", f"public/{created[-1]}", token, status=404)

        removed = created[0]
        published = next(b for b in call("GET", "banks", token)["banks"] if b["id"] == removed)
        manage("unpublish", str(removed))
        call("GET", f"public/{removed}", token, status=404)
        call("HEAD", f"public/{removed}", token, status=404)
        assert call("GET", f"banks/{removed}", token)["bank"]["name"] == "练习 00"
        publish(token, removed, published["revision"], reject=True)
        last = results("分页核对", 2)
        assert last["total"] == 20 and not last["banks"]
        reader = register("广场读者", other, invite())["token"]
        call("POST", "close-account", token, {"password": changed, "confirm": "注销"})
        call("GET", "public", token, status=401)
        square(reader)
        with closing(sqlite3.connect(db)) as con:
            assert con.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        print("广场跨页、搜索边界、管理员撤下、原副本保留和旧版本拒绝通过")


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("请启用断言并运行 python scripts/account_cloud_test.py <服务端可执行文件>")
    program = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-accounts-") as work:
        verify(program, Path(work))
