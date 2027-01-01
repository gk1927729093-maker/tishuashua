"""2.4 自由组卷与重复交卷回环验收。仅使用临时 SQLite 和合成题库。"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
from threading import Barrier

from build_version import VERSION
from study_sync_test import request
from wrong_retry_test import instance


def item(stem, kind="judge", chapter="基础", passage=""):
    if kind == "judge":
        return dict(qtype=kind, chapter=chapter, stem=stem, answer="对")
    return dict(qtype=kind, chapter=chapter, passage=passage, stem=stem, answer="A",
                options=[dict(key="A", text="Yes"), dict(key="B", text="No")])


def seed(api, title, rows):
    result = api("import/commit-rows", dict(bank_name=title, rows=rows, source_type="text"))
    assert result["inserted"] == len(rows), result
    return result["bank_id"], result["report"]["inserted_ids"]


def start(api, bank, counts, **custom):
    trial = api("exam/start", dict(bank_id=bank, duration_min=25, custom=dict(counts=counts, **custom)))
    questions = trial["questions"]
    assert Counter(q["qtype"] for q in questions) == counts
    assert len(set(q["id"] for q in questions)) == trial["total"] == sum(counts.values())
    assert all("answer" not in q and "explanation" not in q for q in questions)
    return trial["exam_id"], [q["id"] for q in questions]


def reject(api, db, bank, counts, **custom):
    before = db.execute("SELECT count(*) FROM exams").fetchone()
    plan = dict(bank_id=bank, custom=dict(counts=counts, **custom))
    assert api("exam/start", plan, reject=True) in (400, 422), plan
    assert db.execute("SELECT count(*) FROM exams").fetchone() == before


def whole_catalog(api, bank, expected, exclude=0, direct=0):
    result = api(f"exam/catalog?bank_id={bank}&exclude_recent={exclude}&whole_material=true")
    assert (result["recent_count"], result["excluded"]) == (exclude, direct), result
    keys = ("all", "wrong", "unanswered", "bookmarked", "ratio_wrong", "ratio_unanswered")
    for kind, totals in expected.items():
        groups = [g for g in result["groups"] if g["kind"] == kind]
        assert groups and tuple(sum(g[k] for g in groups) for k in keys) == totals, (groups, totals)


def ratio(api, db):
    bank, ids = seed(api, "混合配额", [item(f"单选 {i}", "single") for i in range(7)]
                     + [item(f"判断 {i}") for i in range(5)])
    single, judge = ids[:7], ids[7:]
    wrong = {*single[:3], judge[0]}
    fresh = {single[3], single[6], judge[1], judge[2]}
    mastered = {single[4], judge[3]}
    for qid in wrong | mastered:
        api("practice/answer", dict(question_id=qid, answer="B" if qid in single else "错"))
    for qid in mastered:
        api(f"wrong/{qid}/master", {})
    for qid in (single[5], judge[4]):
        api("practice/answer", dict(question_id=qid, answer="A" if qid in single else "对"))
    # 三种存疑分别来自未作答、答对和真正答错，标记不改变组卷归类。
    for qid in (single[3], judge[4], single[0]):
        api(f"review/{qid}", dict(enabled=True))
    groups = api(f"exam/catalog?bank_id={bank}")["groups"]
    assert [sum(g[k] for g in groups) for k in ("all", "wrong", "unanswered")] == [12, 4, 4]
    assert all(set(g) == {"chapter", "kind", "all", "wrong", "unanswered", "bookmarked"} for g in groups)
    whole_catalog(api, bank, {"single": (7, 3, 2, 0, 3, 2), "judge": (5, 1, 2, 0, 1, 2)})
    _, chosen = start(api, bank, dict(single=3, judge=1), scope="wrong")
    assert set(chosen) == wrong
    _, chosen = start(api, bank, dict(single=2, judge=2), scope="unanswered")
    assert set(chosen) == fresh
    # 按整卷四舍五入。两种题型各 1 题时，50% 只能有 1 道新题。
    five = dict(single=3, judge=2)
    for counts, percent, expected in [(five, 50, 3), (five, 49, 2), (five, 12, 1), (five, 79, 4),
                                      (dict(single=1, judge=1), 50, 1), (dict(single=3, judge=1), 0, 0),
                                      (dict(single=2, judge=2), 100, 4)]:
        eid, chosen = start(api, bank, counts, scope="ratio", unanswered_percent=percent, order="original")
        assert chosen == sorted(chosen) and set(chosen) <= wrong | fresh
        assert len(set(chosen) & fresh) == expected, (percent, chosen)
        assert api(f"exam/{eid}")["custom"]["unanswered_percent"] == percent
    for value in (0, 100, -1, 101, 50.5):
        reject(api, db, bank, five, scope="ratio", unanswered_percent=value)
    reject(api, db, bank, dict(single=1), scope="all", unanswered_percent=50)
    reject(api, db, bank, dict(single=1), scope="ratio")
    reject(api, db, bank, dict(single=1), exclude_recent=21)
    reject(api, db, bank, dict(single=1), exclude_recent=-1)
    # 全库未做和错题各够 2 道，但判断只有一道活跃错题，不能改题型或用已掌握题凑数。
    reject(api, db, bank, dict(judge=4), scope="ratio", unanswered_percent=50)


def recent(api, db):
    bank, ids = seed(api, "排除近卷", [item(f"排除练习 {i}", chapter=ch) for i, ch in enumerate("甲甲乙丙丙丁")])
    assert api(f"exam/catalog?bank_id={bank}&exclude_recent=21", reject=True) == 400

    def paper(chapters, n):
        return start(api, bank, dict(judge=n), chapters=list(chapters), order="original")

    # 两套已交卷重叠一道题，另有一套尚未交卷。已交卷中的漏答也属于最近见过的题。
    second, b = paper("乙丙", 3)
    first, a = paper("甲乙", 3)
    _, pending = paper("丁", 1)
    assert a == ids[:3] and b == ids[2:5] and pending == ids[5:]
    api(f"exam/{first}/submit", dict(answers={str(a[0]): "错"}))
    # 合成库内拉开交卷时间，让最后交卷的试卷 ID 小于上一套，验证按交卷时间排序。
    with db:
        db.execute("""UPDATE exams SET started_at=datetime(started_at,'-1 minute'),
                   submitted_at=datetime(submitted_at,'-1 minute'),
                   report=json_set(report,'$.submitted_at',datetime(submitted_at,'-1 minute')) WHERE id=?""",
                   (first,))
    api(f"exam/{second}/submit", dict(answers={str(b[1]): "对"}))
    for n, excluded in ((0, set()), (1, set(b)), (2, set(a + b)), (20, set(a + b))):
        catalog = api(f"exam/catalog?bank_id={bank}&exclude_recent={n}")
        assert (catalog["recent_count"], catalog["excluded"]) == (min(n, 2), len(excluded)), catalog
        left = set(ids) - excluded
        assert sum(g["all"] for g in catalog["groups"]) == len(left)
        _, chosen = start(api, bank, dict(judge=len(left)), exclude_recent=n)
        assert set(chosen) == left
    reject(api, db, bank, dict(judge=2), exclude_recent=2)
    reject(api, db, bank, dict(judge=1), exclude_recent=1, chapters=["乙"])
    _, pair = start(api, bank, dict(judge=2), exclude_recent=1, scope="ratio", unanswered_percent=50)
    assert a[0] in pair and set(pair) <= {ids[0], ids[1], ids[5]}
    reject(api, db, bank, dict(judge=1), exclude_recent=2, scope="wrong")


def material(api, db):
    # 同章三篇阅读分别 3、2、2 题。抽 4 题只有后两篇的组合可用。
    rows = [item(f"Question {name}{i}?", "reading", "阅读", f"Text {name} about a day out.")
            for name, n in (("A", 3), ("B", 2), ("C", 2)) for i in range(n)]
    bank, ids = seed(api, "整篇阅读", rows + [item("附加判断")])
    a, b, c = ids[:3], ids[3:5], ids[5:7]
    for qid in a + b[:1]:
        api("practice/answer", dict(question_id=qid, answer="B"))
    for qid in b + a[:1]:
        api(f"questions/{qid}", dict(bookmarked=True), "PATCH")
    # B 文章含一道真错和一道未练，只可在混合题源里计入。A 的单题收藏不够一整篇。
    whole_catalog(api, bank, {"reading": (7, 3, 2, 2, 4, 3), "judge": (1, 0, 1, 0, 0, 1)})
    for order in ("mixed", "by_type", "original"):
        _, chosen = start(api, bank, dict(reading=4, judge=1), order=order, whole_material=True)
        assert set(chosen) == set(b + c + ids[7:])
        for group in (b, c):
            i = chosen.index(group[0])
            assert chosen[i:i + 2] == group
    for scope, expected in (("wrong", a), ("unanswered", c), ("bookmarked", b)):
        _, chosen = start(api, bank, dict(reading=len(expected)), scope=scope, whole_material=True)
        assert chosen == expected
    _, chosen = start(api, bank, dict(reading=4), whole_material=True, scope="ratio", unanswered_percent=75)
    assert set(chosen) == set(b + c)
    reject(api, db, bank, dict(reading=4), whole_material=True, scope="ratio", unanswered_percent=50)
    reject(api, db, bank, dict(reading=2), whole_material=True, scope="wrong")
    reject(api, db, bank, dict(reading=1), whole_material=True)
    # 独立枚举 3 篇阅读与必选判断题的所有组合，逐一核对 42 个题量和比例目标。
    fresh = {b[1], *c, ids[7]}
    solutions = [{ids[7]}]
    for group in (a, b, c):
        solutions += [s.union(group) for s in solutions]
    for n in range(1, 8):
        counts = dict(reading=n, judge=1)
        for target in range(n + 2):
            valid = [s for s in solutions if len(s) == n + 1 and len(s & fresh) == target]
            plan = dict(scope="ratio", unanswered_percent=round(100 * target / (n + 1)), whole_material=True)
            if valid:
                _, chosen = start(api, bank, counts, **plan)
                assert set(chosen) in valid, (n, target, chosen)
            else:
                reject(api, db, bank, counts, **plan)
    # 排除最近出现的单题后，不能把其余同文小题当成一篇完整阅读。
    for qid in (a[0], b[1]):
        api(f"questions/{qid}", dict(bookmarked=False), "PATCH")
    eid, chosen = start(api, bank, dict(reading=1), scope="bookmarked", whole_material=False)
    assert chosen == b[:1]
    api(f"exam/{eid}/submit", dict(answers={}))
    whole_catalog(api, bank, {"reading": (5, 3, 2, 0, 3, 2)}, exclude=1, direct=1)
    reject(api, db, bank, dict(reading=4), whole_material=True, exclude_recent=1)
    _, chosen = start(api, bank, dict(reading=2), whole_material=True, exclude_recent=1)
    assert chosen == c
    # C 中有已答对题，A 中有已掌握题，两个组都不能混入未练与真错组卷。
    api("practice/answer", dict(question_id=c[0], answer="A"))
    api(f"wrong/{a[0]}/master", {})
    whole_catalog(api, bank, {"reading": (5, 0, 0, 0, 0, 0)}, exclude=1, direct=1)

    # 原文相同但题型不同的材料应当独立。仅章节相同的散题仍可逐题抽取。
    kinds = ("word_bank", "cloze", "listening")
    rows = [dict(item(f"Item {i} ___?", kind, "同章", "Two friends went for a walk."), answer="AB"[i])
            for kind in kinds for i in range(2)]
    rows += [item(f"Independent question {i}?", "reading", "同章") for i in range(2)]
    bank, ids = seed(api, "混合材料", rows)
    for kind in kinds:
        reject(api, db, bank, {kind: 1}, whole_material=True)
    _, chosen = start(api, bank, {**dict.fromkeys(kinds, 2), "reading": 1}, whole_material=True)
    assert set(ids[:6]) <= set(chosen)


def paired_material(api, db):
    # 两种题型均只有整篇全错或全新的候选。两组各自的可行数量是离散值，不能只检查上下限。
    counts = dict(reading=3, cloze=2)
    rows = [item(f"Sentence {i} ___?", kind, "英文", f"Passage {kind} {name}.")
            for kind, n in counts.items() for name in ("old", "new") for i in range(n)]
    bank, ids = seed(api, "多题型整篇", rows)
    left, right = (ids[:3], ids[3:6]), (ids[6:8], ids[8:])
    for qid in left[0] + right[0]:
        api("practice/answer", dict(question_id=qid, answer="B"))
    for excluded in (0, 1):
        if excluded:
            qid = left[1][0]
            api(f"questions/{qid}", dict(bookmarked=True), "PATCH")
            eid, chosen = start(api, bank, dict(reading=1), scope="bookmarked")
            assert chosen == [qid]
            api(f"exam/{eid}/submit", dict(answers={}))
        n = 3 * (1 - excluded)
        whole_catalog(api, bank, {"reading": (3 + n, 3, n, 0, 3, n), "cloze": (4, 2, 2, 0, 2, 2)},
                      exclude=excluded, direct=excluded)
        valid = {60 * i + 40 * j: set(left[i] + right[j]) for i in range(2 - excluded) for j in range(2)}
        for percent in range(0, 101, 20):
            custom = dict(scope="ratio", whole_material=True, unanswered_percent=percent, exclude_recent=excluded)
            if percent in valid:
                _, picked = start(api, bank, counts, **custom)
                assert set(picked) == valid[percent]
            else:
                reject(api, db, bank, counts, **custom)


def large_material(api, db):
    # 旧算法需展开 491 × 491 个中间状态，但全选只对应一种结果。用一次交卷生成 980 条真错。
    rows = [item(f"Question {i} part {j}?", "reading", "已练" if i < 490 else "未练", f"Passage number {i}.")
            for i in range(980) for j in range(2)]
    bank, ids = seed(api, "980 篇整卷", rows)
    first, answered = start(api, bank, dict(reading=980), whole_material=True, chapters=["已练"], order="original")
    assert answered == ids[:980]
    report = api(f"exam/{first}/submit", dict(answers={str(qid): "B" for qid in answered}))
    assert len(report["wrong_ids"]) == 980
    whole_catalog(api, bank, {"reading": (1960, 980, 980, 0, 980, 980)})
    _, chosen = start(api, bank, dict(reading=1960), whole_material=True, scope="ratio",
                      unanswered_percent=50, order="original")
    assert chosen == ids
    whole_catalog(api, bank, {"reading": (980, 0, 980, 0, 0, 980)}, exclude=1, direct=980)
    reject(api, db, bank, dict(reading=1960), whole_material=True, scope="ratio", unanswered_percent=50,
           exclude_recent=1)


def concurrent_submit(api, db):
    bank, ids = seed(api, "并发交卷", [item(f"并发判断 {i}") for i in range(3)])
    eid, chosen = start(api, bank, dict(judge=3), scope="ratio", unanswered_percent=100, order="original")
    assert ids == chosen
    bad, correct, blank = ids
    path = f"exam/{eid}"
    api(path + "/answer", dict(question_id=bad, answer="错"))
    barrier = Barrier(6)

    def submit(_):
        barrier.wait(timeout=10)
        return api(path + "/submit", dict(answers={str(correct): "对"}))

    with ThreadPoolExecutor(max_workers=barrier.parties) as pool:
        results = list(pool.map(submit, range(barrier.parties)))
    report = results[0]
    assert all(r == report for r in results)
    assert report["correct_count"] == 1 and report["wrong_ids"] == [bad] and report["unanswered_ids"] == [blank]
    # 迟到的重试即便携带不同作答，也只能拿回首次提交结果。
    assert api(path + "/submit", dict(answers={str(bad): "对", str(blank): "错"})) == report
    assert api(path)["report"] == report
    assert sum(e["id"] == eid for e in api("exams")["exams"]) == 1
    records = db.execute("SELECT question_id,user_answer,is_correct FROM answer_records WHERE exam_id=? ORDER BY question_id",
                         (eid,)).fetchall()
    assert records == [(bad, "错", 0), (correct, "对", 1)], records
    assert api(f"review/{bad}")["wrong"] == 1 and not api(f"review/{blank}")["items"]
    assert api(f"wrong?bank_id={bank}&status=active")["total"] == 1
    assert api(f"exam/catalog?bank_id={bank}&exclude_recent=20")["recent_count"] == 1


def verify(program, database):
    with instance(program, database, VERSION) as (_, base, _), closing(sqlite3.connect(database)) as db:
        api = request(base)
        for check in (ratio, recent, material, paired_material, concurrent_submit, large_material):
            check(api, db)
            print(check.__name__, "通过")
        assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-exam24-") as folder:
        verify(Path(sys.argv[1]).resolve(strict=True), Path(folder) / "qa.db")
