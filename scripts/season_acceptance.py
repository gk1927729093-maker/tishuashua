"""本机练习和恢复验收。只打开在本次测试中新建的合成数据库。"""
import argparse
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import tempfile

from build_version import VERSION
from study_sync_test import request
from wrong_retry_test import RIGHT, bank, grade, instance


def verify(program, folder):
    db = folder / "qa.db"
    with instance(program, db, VERSION) as (_, base, _):
        api = request(base)
        content = "题型,题干,答案,解析,章节\n判断,月亮是卫星吗,对,原版甲,天文\n判断,地球是卫星吗,错,原版乙,天文\n"
        payload = dict(bank_name="同名题库", format="csv", content=content)
        def add():
            return api("import/commit", payload)["bank_id"]
        bid, second = add(), add()
        def ids(b):
            return [q["id"] for q in api(f"banks/{b}/questions")["items"]]
        first, last = ids(bid)
        def detail(q):
            return api(f"questions/{q}")["question"]
        def update(q, **fields):
            return api(f"questions/{q}", fields, "PATCH")
        def overwrite(p="新版"):
            data = dict(payload, bank_id=bid, strategy="overwrite", content=content.replace("原版", p))
            result = api("import/commit", data)
            assert result["updated"] == 2 and result["inserted"] == 0, result
            return result["job_id"]
        def rollback(job, reject=False):
            return api(f"recovery/import/{job}", {}, reject=reject)
        assert not grade(api, first, "错")["is_correct"]
        assert grade(api, first, "对")["correct_streak"] == 1
        api(f"review/{first}", {"enabled": True})
        assert api(f"wrong?status=doubt&limit=30&bank_id={bid}")["total"] == 1
        api("review/schedule", {"enabled": True})
        assert grade(api, first, "对")["correct_streak"] == 1
        assert grade(api, first, "对")["correct_streak"] == 1
        assert len(api(f"review/{first}")["items"]) == 4
        assert api(f"review/{first}")["items"][-1]["reference"] == "对"
        check = api(f"banks/{bid}/queue")
        assert check["done"] == [first] and check["doubt"] == [first] and check["wrong"] == {str(first):1}
        assert [q["id"] for q in api("practice/start", {"mode":"doubt","bank_id":bid})["questions"]] == [first]
        api("review/schedule", {"enabled": False})
        job = overwrite()
        assert detail(last)["explanation"] == "新版乙"
        grade(api, last, "对")
        update(last, note="导入后新记的笔记", bookmarked=True)
        assert rollback(job)["restored"] == 2
        assert detail(last)["explanation"] == "原版乙"
        assert detail(last)["note"] == "导入后新记的笔记" and detail(last)["bookmarked"]
        assert detail(last)["wrong_count"] == 1
        assert rollback(job, True) == 404
        job = overwrite()
        update(last, explanation="再次修改")
        assert rollback(job, True) == 409
        assert detail(first)["explanation"] == "新版甲" and detail(last)["explanation"] == "再次修改"
        assert any(v["job"] == job for v in api("recovery")["versions"])
        print("同日复测、记录来源、存疑、覆盖前版本及后来修改冲突时整批回滚通过。")
        api("review/schedule", {"enabled": True})
        with closing(sqlite3.connect(db)) as conn,conn:
            conn.execute("UPDATE wrong_questions SET next_review_at=datetime('now','localtime','-1 minute'),last_correct_at=datetime('now','localtime','-2 days') WHERE question_id=?", (first,))
        assert grade(api,first,"对")["correct_streak"] == 2
        assert grade(api,first,"对")["correct_streak"] == 2
        stats = api("stats")
        api(f"banks/{bid}", method="DELETE")
        assert api(f"banks/{bid}",reject=True)==404
        assert api(f"review/{first}",reject=True)==404
        assert api(f"recovery/bank/{bid}",method="DELETE",reject=True)==400
        assert ids(second) and api("recovery")["trash"][0]["count"]==2
        assert api("stats")["total_count"] == stats["total_count"]-7
        assert not api("wrong?status=doubt&limit=30")["total"]
    with instance(program, db, VERSION) as (_,base,_):
        api=request(base)
        api(f"recovery/bank/{bid}",{})
        assert api("stats")==stats and ids(bid)==[first,last]
        assert len(api(f"review/{first}")["items"])==6
        assert detail(last)["note"]=="导入后新记的笔记"
        assert not api("recovery")["trash"]
        assert api(f"recovery/bank/{bid}",{},reject=True)==404
        assert len(ids(second))==2
        with closing(sqlite3.connect(db)) as conn:
            assert conn.execute("PRAGMA quick_check").fetchall()==[("ok",)]
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        print("跨天到期推进一次、同名题库、删除后重启恢复、重复恢复保护和数据完整性通过。")


def clock(program, folder):
    db = folder / "clock.db"
    with instance(program, db, VERSION) as (api, _, _):
        bid, ids = bank(api, "英语", 20)
        other, more = bank(api, "数据结构", 4)
        assert api("season/today")["by_bank"] == {}
        for i, ms in enumerate([60000]*17 + [0, 799, 300001]):
            api("practice/answer", dict(question_id=ids[i], answer=RIGHT[i % 4], mode="order", time_ms=ms))
        for i, qid in enumerate(more[:2]):
            api("practice/answer", dict(question_id=qid, answer=RIGHT[i], mode="order", time_ms=90000))
        by_bank = {str(bid): 1020000, str(other): 180000}
        assert api(f"season/today?bank_id={bid}") == {"by_bank": by_bank, "seconds": 60}
        assert api(f"season/today?bank_id={other}") == {"by_bank": by_bank, "seconds": 90}
        assert api(f"banks/{bid}/queue")["seconds"] == 60
        assert api("season/today")["by_bank"] == by_bank
    with instance(program, db, VERSION) as (api, _, _):
        assert api("season/today")["by_bank"] == by_bank
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE answer_records SET answered_at=datetime('now','localtime','-1 day')")
    with instance(program, db, VERSION) as (api, _, _):
        assert api(f"season/today?bank_id={bid}") == {"by_bank": {}, "seconds": 60}
    print("合成 20 分钟有效作答、跨科测速、重启不重扣和次日恢复通过。")


def browser(program, folder, shots):
    with instance(program, folder / "mobile.db", VERSION) as (api, base, _):
        bid, qids = bank(api, "个人备考",1834)
        for q in qids[:38]:
            grade(api, q, "错" if qids.index(q)%4==2 else "B")
        for name in ("英语", "思政", "代码推演"):
            bank(api, name, 42)
        subprocess.run(["node",str(Path(__file__).with_name("season_ui.cjs")),base,str(bid),str(shots or folder)],check=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("exe",type=Path)
    parser.add_argument("--ui",action="store_true")
    parser.add_argument("--shots",type=Path)
    opts=parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="tss-v2-") as d:
        verify(opts.exe.resolve(),Path(d))
        clock(opts.exe.resolve(),Path(d))
        if opts.ui: browser(opts.exe.resolve(),Path(d),opts.shots)
