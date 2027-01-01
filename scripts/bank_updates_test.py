"""仅在回环地址用临时库和临时账号测试发布、修订、自动备份与换机恢复。"""
from concurrent.futures import ThreadPoolExecutor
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
from study_sync_test import provision, request, sync
from ui_smoke_test import instance


def version(api, uid):
    def send(action, reject=False, **kw):
        return api("cloud/bank-updates", {"action": action, "account_id": uid, **kw}, reject=reject)
    return send


def question(api, qid):
    return api(f"questions/{qid}")["question"]


def ids(api, bank):
    return [i["id"] for i in api(f"banks/{bank}/questions")["items"]]


def add(api, bank, stem, answer="对", explanation=""):
    return api(f"banks/{bank}/questions", dict(qtype="judge", stem=stem, answer=answer,
                                              explanation=explanation))["question"]["id"]


def set_private_marks(api, uid, bid, items):
    api(f"questions/{items[0]}", {"bookmarked": True, "note": "仅自己可见的学习笔记"}, "PATCH")
    assert not api("practice/answer", {"question_id": items[0], "answer": "未命中", "time_ms": 480})["is_correct"]
    api("study/position", dict(account_id=uid, bank=bid, ids=items, mode="order", index=1, started=True,
                               answers={str(items[0]): "未命中"}, graded=items[:1], elapsed=3210))
    sync(api)


def check_private_marks(api, bank, items):
    q = question(api, items[0])
    assert q["wrong_count"] == 1 and q["bookmarked"] and q["note"] == "仅自己可见的学习笔记"
    pos = next(x for x in api("study/positions")["items"] if x["bank"] == bank and not x.get("clear"))
    assert pos["ids"] == items and pos["index"] == 1 and pos["elapsed"] == 3210, pos
    assert pos["answers"] == {str(items[0]): "未命中"}


def verify(a, b, c, d, guest, cloud, work, owner):
    uid = a("cloud/login", owner)["account_id"]
    b("cloud/login", owner)
    user = dict(username="反馈同学", password=secrets.token_hex(4))
    student = c("cloud/register", {**user, "invite": a("cloud/admin/invite", {})["code"]})["account_id"]
    d("cloud/login", user)
    A, B, C, D = [version(api, who) for api, who in [(a, uid), (b, uid), (c, student), (d, student)]]
    version(guest, 0)("status", reject=True)
    assert cloud("cloud/bank-updates", {"action": "catalog"}, reject=True) == 401
    title = "几何与数字 · 双端练习"
    bid = a("banks", {"name": title, "description": "回环测试"})["id"]
    one = add(a, bid, "三是偶数。")
    two = add(a, bid, "三角形有三条边。")
    three = add(a, bid, "零是整数。")
    assert not A("pending")["pending"]
    assert version(a, student)("auto", bank_id=bid, enabled=True, reject=True) == 409
    A("auto", bank_id=bid, enabled=True)
    assert A("pending")["pending"] == [bid]
    assert not A("backup", bank_id=bid)["skipped"] and A("backup", bank_id=bid)["skipped"]
    assert not A("pending")["pending"]
    set_private_marks(a, uid, bid, [one, two, three])
    assert not A("pending")["pending"], "笔记和学习进度不触发整库上传"
    remote = a("cloud/remote")["banks"][0]
    rid, rev = remote["id"], remote["revision"]
    assert not remote["published"] and len(B("status")["restore"]) == 1
    assert C("status")["restore"] == [] and not C("status")["updates"]
    assert C("restore", remote_id=rid, revision=rev, reject=True) == 404
    assert c("cloud/plaza/download", {"remote_id": rid}, reject=True) == 404
    with closing(sqlite3.connect(work / "cloud.db")) as conn:
        payload, = conn.execute("SELECT payload FROM cloud_banks WHERE id=?", (rid,)).fetchone()
        assert "仅自己可见" not in payload and not any(x in payload for x in ('"note"', '"bookmarked"', '"wrong_count"'))
    sync(b)
    with ThreadPoolExecutor(2) as pool:
        restores = list(pool.map(lambda _: B("restore", remote_id=rid, revision=rev), range(2)))
    assert sorted(x["skipped"] for x in restores) == [False, True] and len({x["bank_id"] for x in restores}) == 1
    copied = restores[0]["bank_id"]
    original_ids = ids(b, copied)
    sync(b)
    check_private_marks(b, copied, original_ids)
    assert B("status")["restore"] == [] and not B("pending")["pending"]
    B("auto", bank_id=copied, enabled=True)
    print("私有备份授权、账号隔离、重复恢复和学习记录匹配通过。")
    a(f"questions/{two}", {"stem": "直角三角形有三个角。", "explanation": "新讲解"}, "PATCH")
    assert A("pending")["pending"] == [bid]
    A("backup", bank_id=bid)
    changed = B("status")["updates"][0]
    rev = changed["latest"]
    preview = B("preview", bank_id=copied, revision=rev)
    assert preview["changed"] == 1 and preview["unchanged"] == 2 and not preview["conflicts"]
    assert question(b, original_ids[1])["stem"] == "三角形有三条边。"
    b(f"questions/{original_ids[1]}", {"explanation": "本机自改"}, "PATCH")
    assert B("preview", bank_id=copied, revision=rev)["conflicts"] == 1
    assert B("apply", bank_id=copied, revision=rev, reject=True) == 409
    assert B("backup", bank_id=copied, reject=True) == 409
    assert question(b, original_ids[1])["explanation"] == "本机自改"
    b(f"questions/{original_ids[1]}", {"explanation": ""}, "PATCH")
    exam = b("exam/start", {"bank_id": copied, "count": 1, "duration_sec": 600})
    assert B("preview", bank_id=copied, revision=rev)["blocked"]
    assert B("apply", bank_id=copied, revision=rev, reject=True) == 409
    eid = exam.get("id") or exam["exam_id"]
    b(f"exam/{eid}/submit", {"answers": {}})
    with closing(sqlite3.connect(work / "second.db")) as conn:
        with conn:
            conn.execute("CREATE TRIGGER test_failure BEFORE INSERT ON bank_link_items BEGIN SELECT RAISE(ABORT,'failure');END")
        try:
            B("apply", bank_id=copied, revision=rev)
            raise AssertionError("模拟写入失败却返回成功")
        except AssertionError as ex:
            assert 500 in ex.args[0]
        with conn:
            conn.execute("DROP TRIGGER test_failure")
        assert conn.execute("SELECT revision FROM bank_links WHERE bank_id=?", (copied,)).fetchone()[0] < rev
    assert question(b, original_ids[1])["stem"] == "三角形有三条边。"
    assert B("apply", bank_id=copied, revision=rev)["changed"] == 1
    assert ids(b, copied) == original_ids and question(b, original_ids[1])["explanation"] == "新讲解"
    assert B("apply", bank_id=copied, revision=rev, reject=True) == 409
    print("本机编辑冲突、远端版本冲突、考试保护及整笔写入回滚通过。")

    a("cloud/publish", dict(remote_id=rid, revision=rev, published=True))
    assert not A("status")["updates"]
    assert next(x for x in A("status")["backups"] if x["bank_id"] == bid)["blocked"]
    assert not B("status")["updates"]
    pub = c("cloud/plaza/download", {"remote_id": rid})["bank_id"]
    pids = ids(c, pub)
    assert question(c, pids[0])["can_report"]
    assert not question(a, one)["can_report"]
    assert C("auto", bank_id=pub, enabled=True, reject=True) in (400, 403, 409)
    set_private_marks(c, student, pub, pids)
    sync(d)
    context = c("cloud/corrections", {"action": "context", "question_id": pids[0]})
    assert context["position"] == 0 and context["revision"] == rev + 1
    message = dict(action="submit", question_id=pids[0], category="answer", message="三是奇数，应选错。")
    assert c("cloud/corrections", {**message, "expected_revision": rev}, reject=True) == 409
    fix = c("cloud/corrections", {**message, "expected_revision": rev+1})["id"]
    assert c("cloud/corrections", {"action": "approve", "id": fix, "answer": "错"}, reject=True) == 403
    new_rev = a("cloud/corrections", {"action": "approve", "id": fix, "answer": "错",
                                      "explanation": "三不能被二整除。"})["revision"]
    latest = C("status")["updates"][0]
    assert latest["bank_id"] == pub and latest["latest"] == new_rev
    change = C("preview", bank_id=pub, revision=new_rev)
    assert change["changed"] == 1 and change["examples"][0]["index"] == 1
    assert C("apply", bank_id=pub, revision=new_rev)["changed"] == 1
    assert ids(c, pub) == pids and question(c, pids[0])["answer"] == "错"
    sync(c)
    check_private_marks(c, pub, pids)
    assert not C("status")["updates"]
    new_copy = d("cloud/plaza/download", {"remote_id": rid})["bank_id"]
    dids = ids(d, new_copy)
    sync(d)
    check_private_marks(d, new_copy, dids)
    assert question(d, dids[0])["answer"] == "错"
    assert not d("cloud/corrections", {"action": "list", "scope": "mine"})["items"][0]["status"] == "pending"
    with closing(sqlite3.connect(work / "cloud.db")) as conn:
        assert conn.execute("SELECT downloads FROM cloud_banks WHERE id=?", (rid,)).fetchone()[0] == 2
    print("广场登录限制、审核后原地修订、保留学习记录和新设备匹配通过。")

    # 只在临时数据库中模拟旧版下载记录；仅凭标题相同不能关联。
    with closing(sqlite3.connect(work / "fourth.db")) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("DELETE FROM bank_links WHERE bank_id=?", (new_copy,))
    assert not question(d, dids[0])["can_report"]
    match = next(x for x in D("status")["matches"] if x["bank_id"] == new_copy)
    assert D("link", bank_id=new_copy, remote_id=rid+123, revision=match["revision"], reject=True)
    D("link", bank_id=new_copy, remote_id=rid, revision=match["revision"])
    assert question(d, dids[0])["can_report"]
    check_private_marks(d, new_copy, dids)

    assert A("apply", bank_id=bid, revision=new_rev)["changed"] == 1
    assert B("apply", bank_id=copied, revision=new_rev)["changed"] == 1
    a(f"questions/{three}", {"explanation": "准备修订"}, "PATCH")
    assert A("backup", bank_id=bid, reject=True) == 409
    assert a("cloud/remote")["banks"][0]["published"]
    a("cloud/publish", dict(remote_id=rid, revision=new_rev, published=False))
    assert C("status")["unavailable"] >= 1 and not C("status")["updates"]
    assert C("preview", bank_id=pub, revision=new_rev+1, reject=True) == 404
    assert question(c, pids[0])["answer"] == "错"
    a(f"questions/{two}", method="DELETE")
    # 新版只在当前学习空间暂存，不能把本机隐藏自动发布为云端删除。
    assert ids(a, bid) == [one, three]
    assert not A("pending")["pending"]
    assert A("backup", bank_id=bid, reject=True) == 409
    assert a("cloud/upload", {"bank_id": bid}, reject=True) == 409
    assert a("cloud/remote")["banks"][0]["question_count"] == 3
    assert a(f"recovery/question/{two}/restore", {})["ok"]
    assert ids(a, bid) == [one, two, three]
    # 在隔离的旧客户端合成库里重现历史版本物理删除，保留后续全部跨版槽位断言。
    with closing(sqlite3.connect(work / "first.db")) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        assert conn.execute("DELETE FROM questions WHERE id=? AND bank_id=?", (two, bid)).rowcount == 1
    extra = add(a, bid, "四是合数。")
    assert not A("status")["updates"]
    A("backup", bank_id=bid)
    rev = a("cloud/remote")["banks"][0]["revision"]
    a("cloud/publish", dict(remote_id=rid, revision=rev, published=True))
    rev += 1
    up = C("preview", bank_id=pub, revision=rev)
    assert (up["changed"], up["retained"], up["added"]) == (1, 1, 1)
    C("apply", bank_id=pub, revision=rev)
    seq = ids(c, pub)
    assert seq[:2] == [pids[0], pids[2]] and seq[-1] == pids[1] and len(seq) == 4
    assert question(c, seq[2])["stem"] == "四是合数。"
    assert not question(c, pids[1])["can_report"]
    assert c("cloud/corrections", dict(action="context", question_id=pids[1]), reject=True)
    check_private_marks(c, pub, pids)
    assert not C("status")["updates"]
    A("auto", bank_id=bid, enabled=False)
    B("auto", bank_id=copied, enabled=False)
    assert not A("pending")["pending"]
    assert A("backup", bank_id=bid, reject=True) == 409
    print("旧副本重新关联、发布保护、撤回、新增、移除题保留及关闭备份通过。")

    # 让只下载过最新版本的全新设备收到含非连续序号的断点。
    a("study/position", dict(account_id=uid, bank=bid, ids=[extra, one, three], mode="memorize", index=2,
                             started=True, elapsed=811))
    sync(a)
    guest("cloud/login", owner)
    G = version(guest, uid)
    fresh = G("restore", remote_id=rid, revision=rev)["bank_id"]
    fresh_ids = ids(guest, fresh)
    sync(guest)
    position = next(x for x in guest("study/positions")["items"] if x["bank"] == fresh and x["mode"] == "memorize")
    assert position["ids"] == [fresh_ids[2], fresh_ids[0], fresh_ids[1]] and position["index"] == 2
    order = next(x for x in guest("study/positions")["items"] if x["bank"] == fresh and x["mode"] == "order")
    assert order["ids"] == [fresh_ids[0],fresh_ids[1]] and order["index"] == 1
    assert order["answers"] == {str(fresh_ids[0]): "未命中"}
    assert question(guest, fresh_ids[0])["bookmarked"]
    assert question(guest, fresh_ids[0])["note"] == "仅自己可见的学习笔记"
    print("跨版本非连续题号的换机背题断点与笔记恢复通过。")
    # 撤销整份恢复不误删云端，并允许重新补回本机。
    with closing(sqlite3.connect(work / "guest.db")) as conn:
        job = conn.execute("SELECT id FROM import_jobs WHERE bank_id=? AND source_type='cloud'", (fresh,)).fetchone()[0]
    guest(f"import/undo/{job}", {})
    assert any(x["remote_id"] == rid for x in G("status")["restore"])
    again = G("restore", remote_id=rid, revision=rev)
    assert not again["skipped"] and again["imported"] == 3
    sync(guest)
    assert question(guest, ids(guest, again["bank_id"])[0])["bookmarked"]
    print("撤销恢复、再次恢复和跨端学习记录重新匹配通过。")
    return dict(bank=pub, qid=pids[0], name=title, owner_bank=bid, remote_id=rid, revision=rev)


def main():
    assert __debug__ and len(sys.argv) in (2, 3)
    exe = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-bank-updates-") as folder, ExitStack() as stack:
        work = Path(folder)
        env = {**os.environ, "TISHUA_DB": str(work / "cloud.db"), "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": ""}
        owner = dict(username="审校站主", password=secrets.token_hex(5))
        provision(exe, env, owner)
        port = stack.enter_context(running(exe, folder, env))
        remote = f"http://127.0.0.1:{port}"
        client = client_for(work, remote, "tss-bank-client")
        urls = [stack.enter_context(instance(client, work, "", role)) for role in ("first", "second", "third", "fourth", "guest")]
        fixture = verify(*map(request, urls), request(remote), work, owner)
        if "--ui" in sys.argv:
            subprocess.run(["node", str(Path(__file__).with_name("bank_flow_ui.cjs")), *urls],
                           env={**os.environ, "TSS_BANK_FIXTURE": json.dumps(fixture)}, check=True)
        for file in work.glob("*.db"):
            with closing(sqlite3.connect(file)) as conn:
                assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    main()
