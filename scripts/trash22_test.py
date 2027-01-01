"""单题回收站的本机回环验收。只创建临时合成题库，不读取账号或线上数据。"""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile

from build_version import VERSION
from study_sync_test import request
from wrong_retry_test import instance


def verify(program, database):
    with instance(program, database, VERSION) as (_, base, _):
        api = request(base)
        content = "题型,题干,答案,章节\n" + "".join(f"判断,合成判断第{i}题,对,可恢复\n" for i in range(30))
        bank = api("import/commit", dict(bank_name="合成回收站", format="csv", content=content))["bank_id"]
        ids = [q["id"] for q in api(f"banks/{bank}/questions")["items"]]
        assert len(ids) == 30
        a, b = ids[:2]
        api(f"questions/{a}", {"note": "保留这条合成笔记", "bookmarked": True}, "PATCH")
        for q in (a, a, b):
            api("practice/answer", dict(question_id=q, answer="错", time_ms=4000, mode="order"))
        api(f"wrong/{a}/reasons", {"uid": 0, "reason_mask": 5})
        api(f"review/{a}", {"enabled": True})
        api("season/night", {"bank": bank, "wrong": [a], "flagged": [a]})
        api(f"wrong/{b}/master", {})
        before = api(f"banks/{bank}")["stats"]
        history = api(f"review/{a}")
        for q in ids[:26]:
            assert api(f"questions/{q}", method="DELETE")["ok"]
        assert api(f"questions/{a}", method="DELETE", reject=True) == 404
        assert api(f"questions/{a}", reject=True) == 404
        assert api(f"review/{a}", reject=True) == 404
        assert api("practice/answer", dict(question_id=a, answer="错"), reject=True) == 404
        assert api(f"banks/{bank}/questions")["total"] == 4
        assert api(f"banks/{bank}/questions?q=0")["total"] == 0
        assert not api(f"banks/{bank}/questions?status=bookmarked")["items"]
        bank_summary = next(x for x in api("banks")["banks"] if x["id"] == bank)
        assert bank_summary["question_count"] == 4 and bank_summary["done_count"] == bank_summary["attempts"] == 0
        assert api(f"banks/{bank}")["stats"]["wrong_mastered"] == 0
        for status in ("active", "mastered", "doubt", "due"):
            assert api(f"wrong?bank_id={bank}&status={status}&limit=30")["total"] == 0
        assert not api(f"banks/{bank}/queue")["done"]
        assert not any(x["bank"] == bank for x in api("season/night")["items"])
        assert str(bank) not in api("season/today")["by_bank"]
        for mode in ("order", "memorize", "wrong", "doubt"):
            assert not api("practice/start", dict(mode=mode, bank_id=bank, question_ids=[a, b]))["questions"]
        resume = dict(mode="order", bank_id=bank, question_ids=[a, ids[-1]], resume=True)
        assert api("practice/start", resume, reject=True) == 409
        assert api("practice/start", dict(resume, question_ids=[ids[-1]]))["questions"][0]["id"] == ids[-1]
        code = api(f"banks/{bank}/share", {})["code"]
        assert api(f"share/{code}")["question_count"] == 4
        trash = api(f"recovery/questions?bank_id={bank}")
        assert trash["total"] == 26 and len(trash["items"]) == trash["limit"] == 24
        tail = api(f"recovery/questions?bank_id={bank}&offset=24")
        assert {q["id"] for q in trash["items"] + tail["items"]} == set(ids[:26])
        api(f"banks/{bank}", method="DELETE")
        assert api("practice/start", dict(resume, bank_id=0, question_ids=[ids[-1]]), reject=True) == 409
        assert not api(f"recovery/questions?bank_id={bank}")["items"]
        assert api(f"recovery/question/{a}/restore", {}, reject=True) == 404
    with instance(program, database, VERSION) as (_, base, _):
        api = request(base)
        api(f"recovery/bank/{bank}", {})
        assert api("recovery")["trashed_questions"] == 26
        for q in ids[:26]:
            assert api(f"recovery/question/{q}/restore", {})["ok"]
        assert api(f"recovery/question/{a}/restore", {}, reject=True) == 404
        assert [q["id"] for q in api(f"banks/{bank}/questions")["items"]] == ids
        assert len(api("practice/start", resume)["questions"]) == 2
        restored = api(f"questions/{a}")["question"]
        assert restored["bookmarked"] and restored["note"] == "保留这条合成笔记"
        assert restored["wrong_count"] == 2 and restored["flagged"]
        assert api(f"questions/{b}")["question"]["wrong_status"] == "mastered"
        assert api(f"wrong?bank_id={bank}&reason_mask=5&limit=30")["items"][0]["id"] == a
        assert api(f"banks/{bank}")["stats"] == before and api(f"review/{a}") == history
        assert any(x["bank"] == bank for x in api("season/night")["items"])
        exam = api("exam/start", dict(bank_id=bank, count=1, duration_min=10))
        eid, target = exam["exam_id"], exam["questions"][0]["id"]
        other = next(q for q in ids if q != target)
        assert api(f"questions/{target}", method="DELETE", reject=True) == 409
        assert api(f"questions/{other}", method="DELETE")["ok"]
        api(f"exam/{eid}/answer", {"question_id": target, "answer": "错"})
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("UPDATE exams SET started_at=datetime('now','localtime','-1 hour') WHERE id=?", (eid,))
        assert api(f"questions/{target}", method="DELETE")["ok"]
        assert api(f"exam/{eid}")["questions"][0]["id"] == target
        report = api(f"exam/{eid}/submit", {})
        assert report["total"] == 1 and report["wrong_ids"] == [target]
        old_report = api(f"exam/{eid}")["report"]
        api(f"recovery/question/{target}/restore", {})
        assert api(f"exam/{eid}")["report"] == old_report
        with closing(sqlite3.connect(database)) as db:
            assert db.execute("PRAGMA quick_check").fetchone() == ("ok",)
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
    print("单题回收、全量分页、整库嵌套、重启恢复、错题笔记、复测、分享和考试保护通过。")


if __name__ == "__main__":
    assert __debug__ and len(sys.argv) == 2
    with tempfile.TemporaryDirectory(prefix="tss-trash22-") as root:
        verify(Path(sys.argv[1]).resolve(strict=True), Path(root) / "synthetic.db")
