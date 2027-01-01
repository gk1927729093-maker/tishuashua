"""只在临时回环服务测试广场纠错。用法：python scripts/corrections_test.py <服务端可执行文件>"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
import json
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from threading import Barrier

from session_policy_test import HOST, environment, request, running


def concurrent_review(port, first, second, report):
    barrier = Barrier(2)

    def publish(token):
        barrier.wait(timeout=10)
        with closing(HTTPConnection(HOST, port, timeout=20)) as client:
            client.request("POST", "/api/cloud/corrections", json.dumps({
                "action": "approve", "id": report, "answer": "错", "reason": "已核对",
            }).encode(), {"Content-Type": "application/json", "X-Token": token, "X-TSS-Version": "1"})
            with client.getresponse() as response:
                return response.status

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(publish, (first, second))) == [200, 409]


def verify(executable, work):
    assert HOST == "127.0.0.1"
    db = work / "cloud.db"
    env = environment(work, db)
    owner_info = {"username": "测试站主", "password": secrets.token_hex(12)}
    subprocess.run([executable, "provision-owner"], cwd=work, env=env, check=True,
                   input=json.dumps(owner_info).encode(), stdout=subprocess.DEVNULL, timeout=25)
    with running(executable, work, env) as port, closing(sqlite3.connect(db, timeout=10)) as con:
        owner = request(port, "login", body={**owner_info, "platform": "Windows"})["token"]

        def register(name):
            invite = request(port, "admin/invite", owner, {})["code"]
            password = secrets.token_hex(8)
            result = request(port, "register", body={"username": name, "password": password,
                             "platform": "Windows", "invite": invite})
            return result["token"], password

        author, author_pwd = register("临时发布者")
        student, student_pwd = register("临时反馈者")
        reviewer, reviewer_pwd = register("临时审核者")
        def role(admin):
            request(port, "admin/role", owner, {"username": "临时审核者", "admin": admin,
                                               "password": owner_info["password"]})

        def fix(token, action, code=200, **fields):
            result = request(port, "corrections", token, {"action": action, **fields}, code)
            # 回包没有账号、凭据、笔记或其他审核人的身份信息。
            text = json.dumps(result, ensure_ascii=False)
            assert not any(word in text for word in ("临时反馈者", "临时审核者", "临时发布者", "测试站主",
                              '"reporter"', '"reviewer"', '"token"', '"note"', '"username"', "私人笔记"))
            if code != 200:
                assert "error" in result and not set(result).intersection({"items", "question", "questions"})
            return result

        questions = [
            {"qtype": "judge", "stem": "三是偶数。", "answer": "对", "chapter": "热身"},
            {"qtype": "reading", "passage": "The sky is blue.", "stem": "What color is the sky?",
             "options": [{"key": "A", "text": "pink"}, {"key": "B", "text": "blue"}],
             "answer": "A", "explanation": "待更正", "chapter": "Unit 1", "tags": "英文阅读"},
            {"qtype": "judge", "stem": "二是偶数。", "answer": "对"},
        ]
        bank = request(port, "banks", author, {"name": "临时测试题库", "questions": questions})["id"]
        reserve = request(port, "banks", author, {"name": "另一本", "questions": questions[:1]})["id"]

        def snapshot():
            return con.execute("SELECT payload,revision,published_at,downloads,size,question_count "
                               "FROM cloud_banks WHERE id=?", (bank,)).fetchone()

        def publish(flag):
            return request(port, f"banks/{bank}/publish", author, {
                "published": flag, "revision": snapshot()[1]})["revision"]

        def report(token, pos, code=200, **override):
            return fix(token, "submit", code, **{"remote_id": bank, "revision": snapshot()[1],
                       "position": pos, "category": "answer", "message": "请核对标准答案。", **override})

        fix(None, "list", 401, scope="mine")
        fix(student, "list", 403, scope="review")
        fix(student, "list", 400, scope="mine", status="invalid")
        report(student, 0, 409)
        # 模拟旧版或未来版本附带的字段，测试修订不会抹掉它们。
        before = json.loads(snapshot()[0])
        before[1]["extension"] = {"track": "synthetic", "index": 9}
        before[1]["options"][0]["style"] = {"mark": True}
        raw = json.dumps(before, ensure_ascii=False, separators=(",", ":"))
        with con:
            con.execute("UPDATE cloud_banks SET payload=?,size=? WHERE id=?",
                        (raw, len(raw.encode()), bank))
        revision = publish(True)
        request(port, f"public/{bank}", student)
        report(student, 0, 409, revision=revision - 1)
        report(student, len(questions), 409)
        report(student, 0, 400, note="私人笔记")
        report(student, 0, 400, category="forged")
        report(student, 0, 400, message=" " * 10)
        report(student, 0, 400, message="长" * 801)
        first = report(student, 0)["id"]
        report(student, 0, 409)
        second = report(student, 1)["id"]
        assert fix(author, "list", scope="mine")["total"] == 0
        fix(author, "detail", 404, id=first)
        fix(reviewer, "detail", 404, id=first)
        fix(student, "approve", 403, id=first, answer="错")
        fix(student, "reject", 403, id=first, reason="越权")
        assert "question" not in fix(student, "detail", id=second)
        assert "question" in fix(owner, "detail", id=second)

        role(True)
        assert fix(reviewer, "list", scope="review", status="pending")["total"] == 2
        question = fix(reviewer, "detail", id=second)["question"]
        assert question["passage"] == "The sky is blue." and question["stem"] == questions[1]["stem"]
        assert "extension" not in question and "style" not in question["options"][0]
        role(False)
        fix(reviewer, "list", 403, scope="review")
        fix(reviewer, "approve", 403, id=first, answer="错")
        role(True)

        old = snapshot()
        fix(reviewer, "approve", 400, id=first)
        fix(reviewer, "approve", 400, id=second, answer="Z")
        fix(reviewer, "approve", 400, id=first, revision=revision, answer="错")
        fix(reviewer, "approve", 400, id=second, options=question["options"][::-1])
        fix(reviewer, "approve", 400, id=second, stem="假材料\n\n【问题】\n伪造")
        fix(reviewer, "approve", 409, id=first, stem=questions[2]["stem"])
        fix(reviewer, "reject", 400, id=first, reason="")
        assert snapshot() == old
        with con:
            con.execute("UPDATE cloud_banks SET size=104857600 WHERE id=?", (reserve,))
        fix(reviewer, "approve", 400, id=first, answer="错")
        with con:
            con.execute("UPDATE cloud_banks SET size=length(CAST(payload AS BLOB)) WHERE id=?", (reserve,))
            con.execute("CREATE TRIGGER test_fix_rollback BEFORE INSERT ON plaza_index "
                        "BEGIN SELECT RAISE(ABORT, 'test failure'); END")
        fix(reviewer, "approve", 500, id=first, answer="错")
        assert snapshot() == old and fix(owner, "list", scope="review")["total"] == 2
        with con:
            con.execute("DROP TRIGGER test_fix_rollback")
            con.execute("DELETE FROM plaza_index WHERE id=?", (bank,))
        same_question = report(reviewer, 0)["id"]
        concurrent_review(port, owner, reviewer, first)
        assert fix(reviewer, "detail", id=same_question)["status"] == "stale"
        new = snapshot()
        assert new[1] == revision + 1 and new[2:4] == old[2:4] and new[4] == len(new[0].encode())
        assert new[5] == len(questions) and json.loads(new[0]) == [{**before[0], "answer": "错"}, *before[1:]]
        assert con.execute("SELECT count(*) FROM plaza_index WHERE id=?", (bank,)).fetchone() == (1,)
        mine = fix(student, "list", scope="mine", page=1000)
        assert mine["page"] == 1 and [x["status"] for x in mine["items"]] == ["pending", "approved"]
        assert mine["items"][0]["revision"] == new[1]
        assert mine["items"][1]["reason"] == "已核对" and mine["items"][1]["published_revision"] == new[1]
        assert fix(reviewer, "detail", id=second)["question"]["stem"] == questions[1]["stem"]
        fix(owner, "approve", 409, id=first, answer="对")

        report(student, 1, 409)
        reading = second
        changed = [{"key": "A", "text": "red"}, {"key": "B", "text": "blue"}]
        result = fix(reviewer, "approve", id=reading, answer="B", stem="What color is it?",
                     explanation="原文是 blue。", options=changed, reason="已订正")
        assert result["revision"] == new[1] + 1
        q = json.loads(snapshot()[0])[1]
        assert q["stem"] == "The sky is blue.\n\n【问题】\nWhat color is it?"
        assert q["extension"] == before[1]["extension"] and q["options"][0]["style"] == {"mark": True}
        assert q["answer"] == "B" and q["options"][0]["text"] == "red" and q["explanation"] == "原文是 blue。"
        previous = snapshot()
        rejected = report(student, 2)["id"]
        fix(reviewer, "reject", id=rejected, reason="题目表述正确。")
        assert fix(student, "detail", id=rejected)["reason"] == "题目表述正确。"
        assert snapshot() == previous

        # 独立用户重复提交只保留一条，超限返回 429。
        one = report(author, 2)["id"]
        for _ in range(11):
            report(author, 2, 409)
        report(author, 2, 429)
        publish(False)
        fix(owner, "approve", 409, id=one, answer="错")
        fix(owner, "detail", 404, id=one)
        hidden = fix(author, "detail", id=one)
        assert hidden["status"] == "stale" and hidden["excerpt"] is hidden["name"] is hidden["remote_id"] is None
        assert fix(owner, "list", scope="review", status="all")["total"] == 0
        publish(True)
        fix(owner, "approve", 409, id=one, answer="错")

        def retire(token, password):
            request(port, "close-account", token, {"password": password, "confirm": "注销"})
            fix(token, "list", 401, scope="mine")

        retire(reviewer, reviewer_pwd)
        assert fix(student, "detail", id=reading)["reason"] == "已订正"
        retire(student, student_pwd)
        fix(owner, "detail", 404, id=reading)
        assert con.execute("SELECT count(*) FROM cloud_corrections").fetchone() == (1,)
        retire(author, author_pwd)
        assert con.execute("SELECT count(*) FROM cloud_corrections").fetchone() == (0,)
        assert not con.execute("PRAGMA foreign_key_check").fetchall()
        print("纠错权限、内容校验、并发、配额和事务回滚、发布索引、过期与注销隔离通过。")


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("请启用断言，提供本机测试服务端可执行文件路径。")
    with tempfile.TemporaryDirectory(prefix="tss-corrections-") as folder:
        verify(str(Path(sys.argv[1]).resolve(strict=True)), Path(folder))
