"""隔离回环服务器和三个客户端。只使用临时数据库与合成账号。"""
from contextlib import ExitStack, closing
from pathlib import Path
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

from account_cloud_test import running
from account_ui_test import client_for
from ui_smoke_test import instance

ROOT = Path(__file__).resolve().parents[1]
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def request(base):
    def call(path, body=None, method=None, reject=False, token=None):
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Token"] = token
        req = urllib.request.Request(base + "/api/" + path, data, headers, method=method)
        try:
            with HTTP.open(req, timeout=25) as response:
                result = json.load(response)
        except urllib.error.HTTPError as ex:
            if reject and ex.code in (400, 401, 403, 404, 409, 422):
                return ex.code
            detail = ex.read().decode("utf-8")[:180]
            raise AssertionError((path, ex.code, detail)) from None
        assert not reject, ("请求意外成功", path)
        return result
    return call


def provision(exe, env, body, succeeds=True):
    proc = subprocess.run([exe, "provision-owner"], env=env, input=json.dumps(body).encode(),
                          capture_output=True, timeout=25)
    assert (proc.returncode == 0) == succeeds
    assert body["password"].encode() not in proc.stdout + proc.stderr
    if succeeds:
        assert b"OWNER_CREATED" in proc.stdout


def roles(cloud, a, b, c, owner):
    profile = a("cloud/login", owner)
    assert profile["role"] == "owner" and profile["account_id"] > 0 and "token" not in profile
    assert b("cloud/login", owner)["account_id"] == profile["account_id"]
    assert a("cloud/profile")["admins"] == []
    assert cloud("cloud/profile", reject=True) == 401
    assert cloud("cloud/study", {"after": 0, "events": []}, reject=True) == 401
    assert a("cloud/close-account", {"password": owner["password"], "confirm": "注销"}, reject=True)
    code = a("cloud/admin/invite", {})["code"]
    user = dict(username="同学_测试", password=secrets.token_hex(3))
    assert c("cloud/register", {**user, "invite": code})["role"] == "user"
    assert c("cloud/admin/invite", {}, reject=True) == 403
    assert "admins" not in c("cloud/profile")
    role = dict(username=user["username"], admin=True, password=owner["password"])
    assert a("cloud/admin/role", {**role, "password": secrets.token_hex(10)}, reject=True) == 400
    assert a("cloud/profile")["role"] == "owner"  # 二次确认输错不影响当前设备的登录。
    a("cloud/admin/role", {**role, "username": owner["username"], "admin": False}, reject=True)
    assert a("cloud/admin/role", role)["role"] == "admin"
    assert c("cloud/profile")["role"] == "admin"
    assert a("cloud/profile")["admins"] == [user["username"]]
    admin_code = c("cloud/admin/invite", {})["code"]
    assert len(admin_code) == 12 and admin_code != code
    assert c("cloud/admin/role", {**role, "password": user["password"]}, reject=True) == 403
    a("cloud/admin/invite", {})
    assert a("cloud/admin/role", {**role, "admin": False})["role"] == "user"
    assert c("cloud/admin/invite", {}, reject=True) == 403
    cloud("cloud/register", {"invite": admin_code, "username": "撤权测试", "password": user["password"]}, reject=True)
    assert a("cloud/profile")["active_invites"] == 1
    assert a("cloud/admin/invite", {"revoke": True})["revoked"] == 1
    assert a("cloud/profile")["active_invites"] == 0
    print("站主初始化、邀请、权限变更、撤销和有效会话即时降权通过。")
    return profile["account_id"], user


def sync(api):
    for _ in range(30):
        result = api("study/sync", {})
        if not result["more"]:
            assert result["pending"] == 0
            return result
    raise AssertionError("同步翻页未结束")


def counts(path):
    with closing(sqlite3.connect(path)) as con:
        return con.execute("SELECT count(*) FROM answer_records").fetchone()[0]


def check_data(a, b, c, owner, uid, user, work, server):
    def q(api, i=1):
        return api(f"questions/{i}")["question"]

    def mark(api, i=1, **fields):
        api(f"questions/{i}", fields, "PATCH")

    def answer(api, i=1, correct=False):
        value = q(api, i)["answer"] if correct else "未命中"
        assert api("practice/answer", {"question_id": i, "answer": value, "time_ms": 320})["is_correct"] == correct

    assert counts(work / "first.db") == 0 and not q(a)["note"]
    assert a("study/status")["guest"] > 0
    sync(a)
    assert sync(b)["received"] == 0
    assert not q(b)["bookmarked"]
    a("study/claim", {"account_id": uid+1, "confirm": "合并"}, reject=True)
    mark(a, note="私人内容")
    assert a("study/claim", {"account_id": uid, "confirm": "合并"})["guest"] == 0
    a("study/claim", {"account_id": uid, "confirm": "合并"})
    assert counts(work / "first.db") == 1 and q(a)["wrong_count"] == 1
    assert q(a)["note"] == "私人内容\n\n离线笔记"
    sync(a)
    sync(b)
    sync(b)
    assert counts(work / "second.db") == 1
    assert q(b)["note"] == q(a)["note"] and q(b)["bookmarked"] and q(b)["wrong_count"] == 1
    assert sync(c)["received"] == 0 and not q(c)["note"] and q(c)["wrong_count"] == 0
    print("旧版访客记录确认合并、笔记保留、不同账号隔离、重复同步去重通过。")
    a("study/preferences", {"automatic": False})
    mark(a, note="只属于本人")
    assert a("study/sync", {"automatic": True})["pending"] == 1
    assert sync(b)["received"] == 0
    mark(b, bookmarked=False)
    sync(b)
    sync(a)
    sync(b)
    assert not q(a)["bookmarked"] and q(a)["note"] == q(b)["note"] == "只属于本人"
    a("study/preferences", {"automatic": True})
    a("wrong/1/master", {})
    sync(a)
    sync(b)
    assert q(b)["wrong_status"] == "mastered"
    b("wrong/1/reset", {})
    sync(b)
    sync(a)
    assert q(a)["wrong_status"] == "active"
    answer(b, correct=True)
    answer(a, correct=True)
    answer(a, correct=True)
    sync(a)
    sync(b)
    sync(a)
    assert q(a)["wrong_status"] == q(b)["wrong_status"] == "mastered"
    assert counts(work / "first.db") == counts(work / "second.db") == 4
    print("暂停自动同步、独立字段合并、手动掌握和重练、乱序答题及连续答对通过。")
    pos = dict(account_id=uid, bank=1, index=1, mode="random", label="随机练习", started=True,
               elapsed=54120, ids=[3, 1, 2], answers={"3": "A"}, graded=[3])
    a("study/position", pos)
    sync(a)
    sync(b)
    slot = b("study/positions")["items"][0]
    for k in ("ids", "mode", "index", "elapsed", "answers"):
        assert slot[k] == pos[k]
    assert slot["results"]["3"]["correct_answer"] == q(b, 3)["answer"]
    b("study/position", {"account_id": uid, "bank": 1, "clear": True})
    sync(b)
    sync(a)
    assert a("study/positions")["items"][0]["clear"]
    exam = a("exam/start", {"bank_id": 1, "count": 5, "duration_min": 5})["exam_id"]
    sync(a)
    sync(b)
    b(f"exam/{exam}", reject=True)
    a(f"exam/{exam}/submit", {})
    sync(a)
    sync(b)
    assert counts(work / "second.db") == 4, "白卷不应同步为错误作答"
    full=a("exam/start", {"bank_id":1,"count":5,"duration_min":5})
    attempts={str(item["id"]):q(a,item["id"])["answer"] for item in full["questions"]}
    report=a(f"exam/{full['exam_id']}/submit", {"answers":attempts})
    assert report["graded_count"]==5 and not report["wrong_ids"]
    sync(a)
    sync(b)
    assert counts(work / "second.db") == 9
    mark(a, note="")
    sync(a)
    sync(b)
    assert not q(b)["note"]
    print("随机练习顺序、断点和判题恢复、清除笔记、未交卷隔离及交卷同步通过。")
    mark(c, note="普通用户私有笔记", bookmarked=True)
    answer(c)
    sync(c)
    c("cloud/unpair", {})
    assert not q(c)["note"] and not q(c)["bookmarked"] and not counts(work / "third.db")
    c("cloud/login", owner)
    sync(c)
    assert not q(c)["note"] and counts(work / "third.db") == 9
    c("cloud/unpair", {})
    c("cloud/login", user)
    assert q(c)["note"] == "普通用户私有笔记" and counts(work / "third.db") == 1
    sync(c)
    c("cloud/close-account", {"password": user["password"], "confirm": "注销"})
    with closing(sqlite3.connect(server)) as con:
        assert not con.execute("SELECT count(*) FROM cloud_study WHERE account<>?", (uid,)).fetchone()[0]
    with closing(sqlite3.connect(work / "third.db")) as con:
        assert not con.execute("SELECT count(*) FROM study_events WHERE account<>?", (uid,)).fetchone()[0]
    print("同设备切换身份、复登恢复、注销后云端及本机清理通过。")

def check_reset_merge(a, b, owner, uid):
    # 游客已手动重置，随后又答对一或两次。确认合并与另一设备的事件回放都保留此进度。
    a("cloud/unpair", {})
    text = "题型,题干,答案\n判断,合成重置验证一,对\n判断,合成重置验证二,对"
    def exercise(api):
        bank = api("import/commit", {"bank_name":"合成重置", "format":"csv", "content":text})["bank_id"]
        return [q["id"] for q in api("practice/start", {"bank_id":bank, "mode":"order"})["questions"]]
    ids = exercise(a)
    remote = exercise(b)
    assert len(ids) == len(remote) == 2
    for streak, qid in enumerate(ids, 1):
        def submit(value):
            result = a("practice/answer", {"question_id":qid, "answer":value})
            assert result["is_correct"] == (value == "对")
        submit("错")
        for _ in range(3):
            submit("对")
        a(f"wrong/{qid}/reset", {})
        for _ in range(streak):
            submit("对")
    a("cloud/login", owner)
    a("study/claim", {"account_id":uid, "confirm":"合并"})
    sync(a)
    sync(b)
    for api, questions in [(a,ids), (b,remote)]:
        for streak, qid in enumerate(questions, 1):
            q = api(f"questions/{qid}")["question"]
            assert (q["wrong_status"],q["wrong_count"],q["correct_streak"]) == ("active",1,streak)
    print("游客手动重置后的一次及两次连对在账号合并和第二台设备均保留。")


def main():
    if len(sys.argv) not in (2, 3) or not __debug__:
        raise SystemExit("参数为服务端程序路径，可选 --ui。需要 Rust 工具链。")
    exe = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-study-") as folder, ExitStack() as stack:
        work = Path(folder)
        server = work / "cloud.db"
        env = {**os.environ, "TISHUA_DB": str(server), "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": ""}
        owner = dict(username="星河同学", password=secrets.token_hex(6))
        provision(exe, env, owner)
        provision(exe, env, dict(username="二号站主", password=secrets.token_hex(8)), False)
        port = stack.enter_context(running(exe, folder, env))
        base = f"http://127.0.0.1:{port}"
        client = client_for(work, base)
        urls = [stack.enter_context(instance(client, work, "", role)) for role in ("first", "second", "third")]
        a,b,c = map(request, urls)
        if "--ui" in sys.argv:
            subprocess.run(["node", str(ROOT / "scripts" / "study_sync_ui.cjs"), *urls],
                           env={**os.environ,"TSS_SYNTHETIC":json.dumps(owner)}, check=True)
            return
        a("questions/1", {"note":"离线笔记","bookmarked":True}, "PATCH")
        a("practice/answer", {"question_id":1,"answer":"未命中"})
        uid,user = roles(request(base), a,b,c, owner)
        check_data(a,b,c,owner,uid,user,work,server)
        from study_scale_test import verify_scale
        verify_scale(a,b,c,urls,uid,work,server,owner,HTTP)
        check_reset_merge(a, b, owner, uid)
        for path in work.glob("*.db"):
            with closing(sqlite3.connect(path)) as con:
                assert con.execute("PRAGMA quick_check").fetchone()[0]=="ok"
                assert not con.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    main()
