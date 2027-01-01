"""用归档版生成旧库，再用参数指定的本地修复版验证迁移和交卷。只操作临时库。"""
import argparse
from build_version import VERSION as CURRENT_VERSION
import hashlib
import os
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

from wrong_retry_test import PACKS, RIGHT, SIZE, WRONG, bank, exam_id, grade, instance, practice, unpack

VERSION = "0.8.2"


def rows(db, sql, *args):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
        return con.execute(sql, args).fetchall()


def pct(correct, total):
    return int(correct * 1000 / total + .5) / 10 if total else 0


def check_bank(api, db, bid, ids, done, attempts, correct, active, mastered=()):
    done, active, mastered = map(set, (done, active, mastered))
    stats = api(f"banks/{bid}")["stats"]
    expected = dict(total=len(ids), done=len(done), attempts=attempts, accuracy=pct(correct, attempts),
                    wrong_active=len(active), wrong_mastered=len(mastered))
    assert all(stats[k] == v for k, v in expected.items()), (bid, stats, expected)
    meta = next(item for item in api("banks")["banks"] if item["id"] == bid)
    assert (meta["done_count"], meta["wrong_active"], meta["accuracy"]) == (len(done), len(active), expected["accuracy"])
    assert {q["id"] for q in practice(api, bid, "unanswered")} == set(ids) - done
    assert {q["id"] for q in practice(api, bid, "wrong")} == active
    assert {q["id"] for q in api(f"wrong?bank_id={bid}&status=mastered")["items"]} == mastered
    groups = api(f"exam/catalog?bank_id={bid}")["groups"]
    assert sum(g["unanswered"] for g in groups) == len(ids) - len(done)
    assert sum(g["wrong"] for g in groups) == len(active)
    records = rows(db, "SELECT question_id,is_correct FROM learning_answers WHERE bank_id=?", bid)
    assert {qid for qid, _ in records} == done
    assert (len(records), sum(ok for _, ok in records)) == (attempts, correct)
    print(f"题库 {bid} 已做 {len(done)}/{len(ids)}，答对 {correct}/{attempts}，未掌握 {len(active)}，已掌握 {len(mastered)}。")


def check_report(api, eid, ids, right, wrong, incomplete=(), submitted=None):
    right, wrong, incomplete = map(set, (right, wrong, incomplete))
    skipped = set(ids) - right - wrong
    detail = api(f"exam/{eid}")
    report = detail["report"]
    if submitted is not None:
        assert submitted == report
    assert detail["status"] == "submitted" and report["total"] == len(ids)
    assert report["correct_count"] == report["graded_correct"] == len(right)
    assert report["graded_count"] == sum(t["total"] for t in report["by_type"]) == len(right) + len(wrong)
    assert detail["score"] == report["score"] == pct(len(right), len(ids))
    assert report["accuracy"] == pct(len(right), len(right) + len(wrong)), (eid, report["accuracy"])
    for field, expected in (("wrong_ids", wrong), ("unanswered_ids", skipped), ("incomplete_ids", incomplete)):
        assert sorted(report[field]) == sorted(expected), (eid, field, len(report[field]), len(expected))
    assert sorted(item["id"] for item in report["wrong_list"]) == sorted(wrong)
    history = next(item for item in api("exams")["exams"] if item["id"] == eid)
    assert (history["score"], history["correct_count"], history["total"]) == (report["score"], len(right), len(ids))
    return report


def boundary(api, label):
    # 顺序为清空、少选、空白、只填一空、仅有分隔符、完整正确和完整错误。
    csv = f"""题型,题干,选项A,选项B,选项C,答案
单选,{label}边界1,甲,乙,丙,A
多选,{label}边界2,甲,乙,丙,AC
判断,{label}边界3,,,,对
填空,{label}边界4,,,,甲;乙
填空,{label}边界5,,,,甲;乙
填空,{label}边界6,,,,甲;乙
填空,{label}边界7,,,,甲;乙"""
    bid = api("import/commit", dict(bank_name=label, format="csv", content=csv))["bank_id"]
    ids = [q["id"] for q in practice(api, bid, "order")]
    assert len(ids) == 7
    eid = exam_id(api, bid)
    api(f"exam/{eid}/answer", dict(question_id=ids[0], answer="A"))
    for qid, answer in zip(ids, ("", "A", "  ", "甲;", ";", "甲;乙", "甲;丙")):
        api(f"exam/{eid}/answer", dict(question_id=qid, answer=answer))
    current = next(item for item in api("exams")["ongoing"] if item["id"] == eid)
    assert current["answered"] == 3
    return bid, ids, eid, api(f"exam/{eid}/submit", {})


def check_boundary(api, db, bid, ids, eid, submitted=None):
    check_bank(api, db, bid, ids, [ids[1], ids[5], ids[6]], 3, 1, [ids[1], ids[6]])
    return check_report(api, eid, ids, [ids[5]], [ids[1], ids[6]], [ids[3]], submitted)


def check_restored_start(api, bid, ids, report, repaired):
    # 恢复旧断点和从历史报告开练都按指定题号取题，标记只来自已修复的旧记录。
    repaired = set(repaired)
    for chosen, options in ((ids, {}), (report["wrong_ids"], {}),
                            (report["unanswered_ids"], {"review": "unfinished"})):
        if not chosen:
            continue
        result = api("practice/start", dict(bank_id=bid, mode="order", question_ids=chosen, **options))
        assert result["total_available"] == len(chosen)
        assert sorted(q["id"] for q in result["questions"]) == sorted(chosen)
        for q in result["questions"]:
            if q["id"] in repaired:
                assert q.get("repaired_omission") is True, (bid, q["id"], "缺少漏答修复标记")
            else:
                assert "repaired_omission" not in q, (bid, q["id"], "误加漏答修复标记")
    assert api(f"exam/{report['exam_id']}")["report"] == report


def legacy(api):
    # 全程通过原版接口制造旧数据，连对、再错和手动标记穿插在漏答前后。
    bid, ids = bank(api, "历史状态", 12)
    for i, streak in enumerate((3, 2, 1, 0)):
        assert not grade(api, ids[i], WRONG[i])["is_correct"]
        for _ in range(streak):
            assert grade(api, ids[i], RIGHT[i], "wrong")["is_correct"]
    assert not grade(api, ids[6], WRONG[2])["is_correct"]
    assert grade(api, ids[10], RIGHT[2])["is_correct"]
    eid = exam_id(api, bid)
    report = api(f"exam/{eid}/submit", {"answers": {str(ids[8]): RIGHT[0], str(ids[9]): WRONG[1]}})
    assert set(report["wrong_ids"]) == set(ids) - {ids[8]} and report["score"] == 8.3
    for i, ok in ((2, True), (3, False), (4, False), (5, True)):
        assert grade(api, ids[i], (RIGHT if ok else WRONG)[i % 4], "wrong")["is_correct"] == ok
    api(f"wrong/{ids[6]}/master", {})
    cards = {q["id"]: q for q in practice(api, bid, "wrong")}
    assert cards[ids[0]]["correct_streak"] == 0 and cards[ids[3]]["wrong_count"] == 3
    blank, all_ids = bank(api, "旧白卷")
    empty = exam_id(api, blank)
    assert len(api(f"exam/{empty}/submit", {})["wrong_ids"]) == SIZE
    other, edge, mixed, old = boundary(api, "旧版")
    assert len(old["wrong_ids"]) == 6
    return (bid, ids, eid), (blank, all_ids, empty), (other, edge, mixed)


def check_legacy(api, db, cases):
    (bid, ids, eid), (blank, all_ids, empty), (other, edge, mixed) = cases
    history = check_report(api, eid, ids, [ids[8]], [ids[9]])
    check_restored_start(api, bid, ids, history, set(ids) - {ids[8], ids[9]})
    check_bank(api, db, bid, ids, set(ids) - {ids[7], ids[11]}, 18, 10,
               [ids[i] for i in (1, 2, 3, 4, 9)], [ids[0], ids[6]])
    cards = api(f"wrong?bank_id={bid}&status=all")["items"]
    actual = {ids.index(q["id"]): (q["wrong_count"], q["correct_streak"], q["mastery"]) for q in cards}
    assert actual == {0: (1, 3, 5), 1: (1, 2, 2), 2: (1, 2, 2), 3: (2, 0, 0),
                      4: (1, 0, 0), 6: (1, 3, 5), 9: (1, 0, 0)}, actual
    white = check_report(api, empty, all_ids, [], [])
    check_restored_start(api, blank, all_ids, white, all_ids)
    check_bank(api, db, blank, all_ids, [], 0, 0, [])
    boundary_report = check_boundary(api, db, other, edge, mixed)
    check_restored_start(api, other, edge, boundary_report, [edge[i] for i in (0, 2, 3, 4)])
    stats = api("stats")
    assert (stats["done_questions"], stats["total_count"], stats["total_correct"]) == (13, 21, 11)
    assert (stats["wrong_active"], stats["wrong_mastered"]) == (7, 2)
    skipped = {(eid, qid) for qid in ids if qid not in ids[8:10]}
    skipped.update((empty, qid) for qid in all_ids)
    skipped.update((mixed, edge[i]) for i in (0, 2, 3, 4))
    flags = rows(db, "SELECT exam_id,question_id FROM answer_records WHERE omitted=1")
    assert sorted(flags) == sorted(skipped)


def fresh(api, db):
    bid, ids = bank(api, "新版白卷")
    eid = exam_id(api, bid)
    check_report(api, eid, ids, [], [], submitted=api(f"exam/{eid}/submit", {}))
    check_bank(api, db, bid, ids, [], 0, 0, [])
    for expired in (False, True):
        bid, ids = bank(api, "超时" if expired else "提前", 100)
        eid = exam_id(api, bid)
        for i, qid in enumerate(ids[:20]):
            api(f"exam/{eid}/answer", dict(question_id=qid, answer=(RIGHT if i < 16 else WRONG)[i % 4]))
        check_bank(api, db, bid, ids, [], 0, 0, [])
        if expired:
            # 仅移动本临时库中这份卷的开考时刻，超时后补交的覆盖值及新增值都应忽略。
            with closing(sqlite3.connect(db)) as con, con:
                assert con.execute("UPDATE exams SET started_at=datetime('now','localtime','-1 hour') WHERE id=?", [eid]).rowcount == 1
            assert api(f"exam/{eid}")["remaining_sec"] == 0
        extra = {str(ids[0]): "B", str(ids[20]): "A"} if expired else {str(ids[20]): "A"}
        result = api(f"exam/{eid}/submit", {"answers": extra})
        right = ids[:16] + ([] if expired else [ids[20]])
        wrong = ids[16:20]
        check_report(api, eid, ids, right, wrong, submitted=result)
        check_bank(api, db, bid, ids, right + wrong, len(right) + len(wrong), len(right), wrong)

    bid, ids, eid, result = boundary(api, "新版")
    report = check_boundary(api, db, bid, ids, eid, result)
    # 新版也有未完成题，但没有旧版误记，任何题都不应收到历史修复标记。
    check_restored_start(api, bid, ids, report, [])
    answers = dict(zip(ids, ("A", "A,C", "对", "甲;乙", "甲;乙", "甲;乙", "甲;乙")))
    for field in ("unanswered_ids", "wrong_ids"):
        chosen = report[field]
        batch = api("practice/start", dict(bank_id=bid, mode="order", question_ids=chosen))["questions"]
        assert sorted(q["id"] for q in batch) == sorted(chosen)
        for qid in chosen:
            assert grade(api, qid, answers[qid])["is_correct"]
        if field == "unanswered_ids":
            check_bank(api, db, bid, ids, ids, 7, 5, report["wrong_ids"])
    check_bank(api, db, bid, ids, ids, 9, 7, report["wrong_ids"])
    assert all(q["correct_streak"] == 1 for q in practice(api, bid, "wrong"))
    assert api(f"exam/{eid}")["report"] == report
    stats = api("stats")
    assert (stats["done_questions"], stats["total_count"], stats["total_correct"]) == (48, 50, 40)


def screen_test(program, folder, shots):
    db = folder / "screen.db"
    with instance(program, db, CURRENT_VERSION) as (api, base, _):
        early, _ = bank(api, "提前交卷")
        empty, _ = bank(api, "空白卷")
        exam = exam_id(api, empty)
        api(f"exam/{exam}/submit", {})
        cmd = ["node", str(Path(__file__).with_name("wrong_repair_ui.cjs")), base, str(early), str(exam)]
        if shots:
            cmd.append(str(shots.resolve()))
        subprocess.run(cmd, timeout=140, check=True)
        stats = api(f"banks/{early}")["stats"]
        assert (stats["attempts"], stats["done"], stats["wrong_active"]) == (101, 100, 12)
        assert api(f"banks/{empty}")["stats"]["attempts"] == 0
        assert api("stats")["total_correct"] == 89


def main(program, folder):
    old, _ = unpack(folder, VERSION)
    if hashlib.sha256(program.read_bytes()).hexdigest() in {entry[1] for entry in PACKS.values()}:
        raise ValueError("请传入本地编译的修复版程序，不能使用旧归档 EXE。")
    db = folder / "upgrade.db"
    with instance(old, db, VERSION) as (api, _, _):
        cases = legacy(api)
    raw = "SELECT id,question_id,bank_id,mode,user_answer,is_correct,time_ms,exam_id,answered_at FROM answer_records ORDER BY id"
    history = "SELECT id,bank_id,question_ids,answers,status,duration_sec,started_at,submitted_at,score,report FROM exams ORDER BY id"
    original = rows(db, raw), rows(db, history)
    for attempt in range(2):
        with instance(program, db, CURRENT_VERSION) as (api, _, _):
            check_legacy(api, db, cases)
        assert (rows(db, raw), rows(db, history)) == original
        state = [rows(db, f"SELECT * FROM {table} ORDER BY 1") for table in ("answer_records", "wrong_questions", "exams")]
        if attempt:
            assert state == repaired, "第二次启动改变了历史数据"
        else:
            repaired = state
    print("旧库迁移及重复启动通过，原始作答、试卷、分数和时间均保留。")
    with instance(program, folder / "fresh.db", CURRENT_VERSION) as (api, _, _):
        fresh(api, folder / "fresh.db")
    print("新库白卷、提前交卷、超时、部分填空、少选、补练和错题重练通过。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path, help="本地编译的当前版 Windows 程序")
    parser.add_argument("--ui", action="store_true", help="附加移动视口页面回归")
    parser.add_argument("--shots", type=Path, help="配合 --ui 指定新的截图目录")
    opts = parser.parse_args()
    if not __debug__ or os.name != "nt":
        parser.error("请在 Windows 下启用 Python 断言运行。")
    with tempfile.TemporaryDirectory(prefix="tss-wrong-repair-") as location:
        main(opts.exe.resolve(strict=True), Path(location))
        if opts.ui:
            screen_test(opts.exe.resolve(strict=True), Path(location), opts.shots)
