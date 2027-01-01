"""站主分析和运维验收。只使用临时目录、合成数据和 127.0.0.1。

python -B scripts/admin_ops_test.py [启用 web-admin 的服务程序] [--ui]
"""
import importlib.util
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "deploy/web_ops.py"
SPEC = importlib.util.spec_from_file_location("web_ops", SCRIPT)
ops = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ops)


def checks(root):
    source = root / "cloud.db"
    sentinel = secrets.token_hex(16)
    with closing(sqlite3.connect(source)) as c, patch.dict(os.environ, {"TISHUA_DB": str(source)}):
        c.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE cloud_accounts(id INTEGER PRIMARY KEY, role TEXT);
            CREATE TABLE cloud_banks(id INTEGER PRIMARY KEY);
            CREATE TABLE cloud_study(id INTEGER PRIMARY KEY, txt TEXT);
            CREATE TABLE cloud_invite_log(id INTEGER PRIMARY KEY);
            INSERT INTO cloud_accounts VALUES(1,'owner');
        """)
        c.execute("INSERT INTO cloud_study VALUES(1,?)", (sentinel,))
        c.commit()
        c.execute("BEGIN IMMEDIATE")
        c.execute("INSERT INTO cloud_study VALUES(2,?)", (sentinel,))
        db, folder = ops.configuration()
        def task(mode, at, ident=""):
            return ops.perform(db, folder, mode, secrets.token_hex(8), ident, at)["result"]
        now = ops.begin_day(int(time.time())) + ops.DUE
        assert task("daily", now-1) == "idle"
        assert task("daily", now) == "ok"
        c.rollback()
        snap = ops.records(folder)[0]
        snapshot = snap["meta"].with_suffix(".db")
        with closing(sqlite3.connect(snapshot.as_uri()+"?mode=ro&immutable=1", uri=True)) as copy:
            assert copy.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            assert copy.execute("SELECT count(*) FROM cloud_study").fetchone() == (1,)
            assert copy.execute("SELECT txt FROM cloud_study").fetchone() == (sentinel,)
        assert task("daily", now+5) == "idle"
        assert task("verify", now+6, snap["id"]) == "ok"
        assert task("verify", now+7, "f"*16) == "missing"
        assert task("daily", now+8) == "idle"
        if os.name == "posix":
            assert folder.stat().st_mode & 0o777 == 0o700
            assert snapshot.stat().st_mode & 0o077 == 0
        # 未给出足够空间或新副本验证失败时，检查上一份仍可用。
        with patch.object(ops.shutil, "disk_usage") as usage:
            usage.return_value.free = 64
            assert task("manual", now+10) == "space"
        with patch.object(ops, "verify_db", side_effect=ops.Problem("integrity")):
            assert task("manual", now+11) == "integrity"
        assert snapshot.is_file() and len(ops.records(folder)) == 1
        assert not list(folder.glob(".pending-*"))
        # 校验仅接受已登记的 16 位标识，未知本地文件不得作为备份或清理对象。
        foreign = folder / "other.db"
        foreign.write_bytes(b"unchanged")
        with ops.exclusive(folder):
            try:
                task("manual", now+12)
                raise AssertionError("并发写锁未生效")
            except ops.Problem as error:
                assert str(error) == "busy"
        for i in range(1, 11):
            assert task("daily", now+i*86400) == "ok"
        for i in range(7):
            assert task("manual", now+i+20) == "ok"
        rows = ops.records(folder)
        for kind, limit in ops.KEEP.items():
            assert sum(r["mode"] == kind for r in rows) == limit
        assert not snapshot.exists() and len(list(folder.glob("snap-*.db"))) == 10
        assert foreign.read_bytes() == b"unchanged"
        with rows[0]["meta"].with_suffix(".db").open("ab") as damaged:
            damaged.write(b"test")
        assert task("verify", now+40, rows[0]["id"]) == "changed"
        assert ops.records(folder)[0]["state"] == "failed"
        assert task("daily", now+10*86400+1) == "ok"
        assert ops.records(folder)[0]["state"] == "valid"
        # 状态接口只包含统计数、时间和受控枚举，不传真实路径或库内数据。
        output = subprocess.check_output([sys.executable, "-I", str(SCRIPT), "status"], timeout=20)
        assert sentinel.encode() not in output and str(folder).encode() not in output
        public = json.loads(output)
        assert public["available"] and public["disk"] > public["free"] > 0
        assert public["snapshots"] and all("digest" not in item and "meta" not in item for item in public["snapshots"])
        assert len(public["events"]) <= 20
        bad = subprocess.check_output([sys.executable, "-I", str(SCRIPT), "unknown"], timeout=8)
        assert json.loads(bad)["result"] == "failed"
        assert c.execute("PRAGMA quick_check").fetchone() == ("ok",)
        assert c.execute("SELECT count(*) FROM cloud_study").fetchone() == (1,)
    print("本地 SQLite 在线快照、跨日调度、并发互斥、保留轮换、磁盘保护、损坏识别与脱敏通过。",flush=True)


def poll(web, ticket=None):
    until = time.monotonic()+25
    while time.monotonic() < until:
        record = web.call("operations")
        assert record["available"], record.get("reason")
        if not record["running"]:
            if ticket is None:
                return record
            job = next((e for e in record["events"] if e["ticket"] == ticket), None)
            if job:
                assert job["result"] == "ok", job["result"]
                return record
        time.sleep(.2)
    raise AssertionError("运维任务超时")


def api_test(exe, root):
    from admin_web_test import service, Web, request
    with service(exe, root) as (port, db, owner, env):
        web = Web(port)
        web.call("operations",status=401)
        profile = web.call("login", owner)
        no_auth = {"X-CSRF-Token":""}
        web.call("analytics",status=403,extra=no_auth)
        web.call("analytics",{"days":999},400)
        web.call("ops-tree",{"query":"无"*49},400)
        web.call("operations",{"path":"forbidden"},400)
        web.call("ops-backup",{"password":owner["password"],"path":"forbidden"},400)
        web.call("ops-verify",{"password":owner["password"],"id":"not-an-id"},400)
        web.call("ops-backup",{"password":secrets.token_hex(9)},400)
        info = web.call("analytics")
        assert info["active"] == {"day":0,"week":0,"month":0}
        assert len(info["trend"]) == 30 and all(r["eligible"] == 0 for r in info["retention"])
        assert info["invites"]["issued"] == 0
        invites = web.call("issue",{"count":3,"hours":24})["items"]
        web.call("revoke-invite",{"id":invites[1]["id"]})
        staff = {"username":"合成管理员","password":secrets.token_hex(10)}
        member = {"username":"合成新成员","password":secrets.token_hex(10)}
        aid = request(port, "register", body={**staff,"invite":invites[0]["code"],"platform":"Android"})["account_id"]
        web.call("member-action",{"op":"promote","id":aid,"role":"user","password":owner["password"]})
        admin = Web(port)
        admin.call("login",staff)
        for key in ["analytics","operations","ops-backup","ops-verify","ops-tree"]:
            admin.call(key,status=403)
        token = admin.call("issue", {"count":1,"hours":24})["items"][0]
        mid = request(port, "register", body={**member,"invite":token["code"],"platform":"Windows"})["account_id"]
        # 所有时间相对于北京时间当天零点。不同事件和同日重复事件应区别计数。
        today = ops.begin_day(int(time.time()))
        secret = secrets.token_hex(25)
        uid = profile["id"]
        with closing(sqlite3.connect(db)) as con, con:
            for u, back in [(uid,6),(aid,9),(mid,2)]:
                con.execute("UPDATE cloud_accounts SET created=? WHERE id=?", (today-86400*back+100,u))
            for i,(who,back) in enumerate([(uid,5),(aid,8),(aid,2),(mid,1),(mid,0),(mid,0),(uid,-1)]):
                date = time.strftime("%Y-%m-%d 12:00:00",time.gmtime(today-back*86400+8*3600))
                con.execute("INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES(?,?,?,?,?,?)",
                    (who,f"ev{i}",i,"test","answer",json.dumps({"date":date,"answer":secret})))
            con.execute("INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES(?,?,?,?,?,?)",
                (uid,"memo",77,"test","note",json.dumps({"text":secret})))
        d = web.call("analytics",{"days":7})
        assert d["active"] == {"day":1,"week":3,"month":3},d["active"]
        assert len(d["trend"]) == 7 and d["trend"][-1]["answers"] == 2
        assert sum(v["signups"] for v in d["trend"]) == 2
        assert [(r["eligible"],r["kept"]) for r in d["retention"]] == [(2,2),(1,1)]
        assert d["invites"] == {"issued":4,"used":2,"pending":1,"revoked":1,"expired":0,"practiced":1}
        assert d["contributors"]["total"] == 2
        assert d["tree"]["total"] == 1 and d["tree"]["items"][0]["children"] == 1
        tree = web.call("ops-tree", {"id":aid})
        assert tree["items"][0]["id"] == mid and [v["id"] for v in tree["path"]] == [uid,aid]
        assert web.call("ops-tree", {"query":"新成员"})["total"] == 1
        assert web.call("ops-tree", {"id":mid})["total"] == 0
        print("站主权限、活动去重、成熟留存窗口、邀请转化与三级邀请关系通过。",flush=True)

        info = poll(web)
        result = web.call("ops-backup", {"password":owner["password"]})
        assert result["queued"] is True
        record = poll(web, result["ticket"])
        row = next(item for item in record["snapshots"] if item["mode"]=="manual")
        assert row["state"] == "valid" and row["bytes"] > 0
        verify = web.call("ops-verify",{"password":owner["password"],"id":row["id"]})
        record = poll(web, verify["ticket"])
        assert record["events"][0]["mode"] == "verify"
        body = json.dumps([d,tree,record,web.call("audit")],ensure_ascii=False)
        sensitive = [secret,owner["password"],staff["password"],token["code"],web.cookie,str(root)]
        assert not any(piece in body for piece in sensitive)
        assert all(term not in body for term in ("password_hash","code_hash","token_hash","token_secret"))
        web.call("logout")
        web.call("ops-tree",status=401)
        print("运维二次确认、后台备份与重新校验、操作日志脱敏和退出通过。",flush=True)


def ui_test(exe,root):
    from admin_web_test import service
    from admin_web_ui import fixture
    with service(exe,root) as (port,db,owner,env):
        staff = fixture(port,db,owner)
        script = ROOT / "scripts/admin_ops_ui_test.cjs"
        params = {"base":f"http://127.0.0.1:{port}/admin/","owner":owner,"staff":staff}
        subprocess.run(["node",str(script)],input=json.dumps(params).encode(),cwd=root,check=True,timeout=180)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-web-ops-") as t:
        checks(Path(t))
    if len(sys.argv)>1:
        executable = str(Path(sys.argv[1]).resolve(strict=True))
        with patch.dict(os.environ, {"TISHUA_OPS_TOOL":str(SCRIPT.resolve())}):
            with tempfile.TemporaryDirectory(prefix="tss-web-api-") as t:
                api_test(executable,Path(t))
            if "--ui" in sys.argv:
                with tempfile.TemporaryDirectory(prefix="tss-web-ops-ui-") as t:
                    ui_test(executable,Path(t))
