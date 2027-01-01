"""只用回环服务和临时库，对比 App 站主管理、Web 成员详情及全站学习统计。"""
import json
from pathlib import Path
from contextlib import closing
import secrets
import sqlite3
import sys
import tempfile

from admin_web_test import Web, request, service


def check(executable, folder):
    with service(executable, folder) as (port, db, owner, _):
        web = Web(port)
        primary = web.call("login", owner)["id"]
        invite = web.call("issue", {"count": 1, "hours": 24})["items"][0]["code"]
        other = request(port, "register", body=dict(username="只交白卷", password=secrets.token_hex(8),
                                                   platform="Windows", invite=invite))["account_id"]
        app = request(port, "login", body={**owner, "platform": "Android"})["token"]
        with closing(sqlite3.connect(db)) as c, c:
            when = c.execute("SELECT datetime('now','+8 hours')").fetchone()[0]
            entries = []

            def add(qid, kind="answer", uid=primary, **fields):
                idx = len(entries) + 1
                data = json.dumps({"kind": kind, **fields}, ensure_ascii=False)
                entries.append((uid, f"{idx:032x}", idx, f"{qid:064x}", kind, data))

            def submit(qid, answer, ok=False, mode="exam", uid=primary):
                add(qid, uid=uid, date=when, answer=answer, mode=mode, correct=ok, ms=40)

            # 老版本会在漏答后重新激活已掌握题、打断连对，甚至允许给空译文自评。
            submit(1, "")
            add(1, "star", value=True)
            add(1, "note", text="仅在临时库保留")
            submit(2, "B")
            add(2, "wrong", date=when, mastered=True)
            submit(2, "\r\n\u3000\t\u00a0")
            submit(3, "B")
            submit(3, "A", True)
            submit(3, "")
            submit(3, "A", True)
            submit(3, "A", True)
            # 旧事件没有原卷和空数，非空内容及普通练习记录保留原判。
            submit(4, "", mode="order")
            submit(5, "甲;")
            submit(6, "A", True)
            submit(7, " ", True, uid=other)
            submit(8, "", uid=other)
            c.executemany("INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES(?,?,?,?,?,?)", entries)
            size = c.execute("SELECT sum(bytes) FROM cloud_study_size").fetchone()[0]
        for _ in range(2):
            detail = web.call("member", {"id": primary})["study"]
            assert detail == request(port, "admin/members", app, {"view": "detail", "id": primary})["study"]
            expected = dict(attempts=8, correct=4, questions=5, wrong=2, mastered=2, stars=1, notes=1)
            assert all(detail[k] == v for k, v in expected.items()), detail
            assert web.call("member", {"id": other})["study"]["attempts"] == 0
            members = web.call("members")["items"]
            assert {m["id"]: m["answers"] for m in members} == {primary: 8, other: 0}
            members = request(port, "admin/members", app, {})["items"]
            assert {m["id"]: m["attempts"] for m in members} == {primary: 8, other: 0}
            report = web.call("overview")
            assert report["site"]["answers"] == 8 and report["site"]["study_bytes"] == size
            assert sum(d["value"] for d in report["trend"]) == 8
            stats = web.call("analytics", {"days": 7})
            assert stats["active"] == {"day": 1, "week": 1, "month": 1}
            assert sum(d["answers"] for d in stats["trend"]) == 8
            assert stats["invites"]["practiced"] == 0
        with closing(sqlite3.connect(db)) as c:
            assert c.execute("SELECT account,eid,stamp,ref,kind,data FROM cloud_study ORDER BY seq").fetchall() == entries
            assert not c.execute("SELECT 1 FROM sqlite_master WHERE name='cloud_learning_events'").fetchall()
        print("站主 App 和 Web 统计一致。8 次有效作答、4 次答对、2 道未掌握、2 道已掌握。"
              "只交白卷不计为有效刷题。原始同步事件和已用空间均不变。")


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit("请提供启用 web-admin 的本地测试程序路径，需启用 Python 断言。")
    with tempfile.TemporaryDirectory(prefix="tss-admin-history-") as work:
        check(str(Path(sys.argv[1]).resolve(strict=True)), Path(work))
