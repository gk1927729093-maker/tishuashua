"""本地升级验收。旧版造库，修复版只打开新建的临时副本。无需账号、真实数据或外网。"""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile

from study_sync_test import request
from wrong_retry_test import PACKS, RIGHT, ROOT, WRONG, bank, exam_id, grade, instance


# 真实动作按提交顺序排列。W 和 R 分别为错、对，M 和 S 分别为手动掌握、重置。
# 每行含两次整库考试前、中、后的练习动作，两次考试的提交内容，以及最终错次与连对。
# 两次考试中点号表示漏答。期待值独立列出，避免用待验证的恢复逻辑计算结果。
HISTORIES = (
    ("",      "",    "",   "..", 0, 0),
    ("W",     "",    "",   "..", 1, 0),
    ("WR",    "",    "",   "..", 1, 1),
    ("WRR",   "",    "",   "..", 1, 2),
    ("WRRR",  "",    "",   "..", 1, 3),
    ("WW",    "R",   "R",  "..", 2, 2),
    ("W",     "",    "M",  "..", 1, 3),
    ("WRRR",  "",    "S",  "..", 1, 0),
    ("R",     "R",   "R",  "..", 0, 0),
    ("",      "",    "W",  "..", 1, 0),
    ("",      "R",   "",   "..", 0, 0),
    ("W",     "W",   "W",  "..", 3, 0),
    ("W",     "R",   "R",  "R.", 1, 3),
    ("",      "R",   "",   "W.", 1, 1),
    ("WRRR",  "",    "R",  ".W", 2, 1),
    ("",      "",    "",   ".R", 0, 0),
    ("",      "",    "",   "WW", 2, 0),
    ("",      "",    "",   "RW", 1, 0),
    ("W",     "WR",  "R",  "WR", 3, 3),
    ("WRR",   "",    "R",  "..", 1, 3),
    ("WRRRR", "",    "RR", "..", 1, 3),
    ("W",     "R",   "M",  "..", 1, 3),
    ("WRRR",  "W",   "S",  "..", 2, 0),
    ("WR",    "R",   "W",  ".R", 2, 0),
)

TABLES = ("answer_records", "wrong_questions", "exams")
PROFILES = {0: 0, 301: 4, 302: 8}
OLDER = {
    "0.7.0": "9fa59a8a97ffa7a6ef5306035f2c29456337d068aa21f5a0fd02fc67e5f82c6f",
    "0.7.1": "161da880c46685fcedf180ff0b4e3f6b0c512fe7be7ab892a3ab79752f995fe5",
    "0.7.2": "b46b94990906a307f596805136d3e632a5dda8e2780ed886636d8a3da7f81a39",
    "0.8.0": "c5afbf6d063ba802d0cbd5ac8a73532db31228a85e4682096f6a860d0092a46b",
}
RAW = (
    "banks", "questions", "exams", "study_saved_exams", "study_saved_marks",
    "study_current", "study_state", "study_refs", "study_dirty", "settings",
    "answer_records", "study_saved_answer_records", "study_events",
)


def copy_db(source, target):
    assert not target.exists()
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as src:
        with closing(sqlite3.connect(target)) as dst:
            src.backup(dst)


def rows(c, table, exclude=()):
    names = [r[1] for r in c.execute(f"PRAGMA table_info({table})") if r[1] not in exclude]
    assert names, table
    return list(c.execute(f"SELECT {','.join(names)} FROM {table} ORDER BY rowid"))


def snapshot(db, raw=False):
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("PRAGMA quick_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        if raw:
            return {t: rows(c, t, ("omitted", "pending") if t == "study_events" else ("omitted",))
                    for t in RAW}
        result = {t: rows(c, t) for t in (*RAW, "wrong_questions", "study_saved_wrong_questions")}
        if c.execute("SELECT 1 FROM sqlite_master WHERE name='study_omission_history'").fetchone():
            result["study_omission_history"] = rows(c, "study_omission_history")
        return result


def assert_snapshot(db, expected, raw=False):
    after = snapshot(db, raw)
    assert expected.keys() == after.keys()
    for key in expected:
        assert expected[key] == after[key], ("数据变化", key, len(expected[key]), len(after[key]))


def profile_scenarios(uid, question_ids):
    offset = PROFILES[uid]
    rotated = question_ids[offset:] + question_ids[:offset]
    actions = list(HISTORIES)
    if uid:
        # 登录用户有独立的操作日志。特意让真错、手动掌握和重置被之后的交卷覆盖。
        actions[6] = ("WM", "", "", "..", 1, 3)
        actions[7] = ("WRRR", "S", "R", "..", 1, 1)
        actions[21] = ("WR", "M", "R", "..", 1, 3)
        actions[22] = ("WM", "WS", "", "..", 2, 0)
    return dict(zip(rotated, actions))


def create_space(old, version, db, uid, bid, ids, other):
    # 仅在空的临时库中设置学习空间编号，以便原版走自身事件记录逻辑。没有登录会话或云端地址。
    if uid:
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE study_current SET uid=?", (uid,))
            c.execute("INSERT INTO study_state(uid) VALUES(?)", (uid,))
    scenarios = profile_scenarios(uid, ids)
    kind = {qid: i % 4 for i, qid in enumerate(ids)}
    with instance(old, db, version) as (_, base_url, _):
        api = request(base_url)
        for index in (0, 1, 2):
            for qid, history in scenarios.items():
                for action in history[index]:
                    if action in "MS":
                        verb = "master" if action == "M" else "reset"
                        assert api(f"wrong/{qid}/{verb}", {})["ok"]
                    else:
                        text = (RIGHT if action == "R" else WRONG)[kind[qid]]
                        outcome = api("practice/answer", dict(question_id=qid, answer=text,
                                                               mode="order", time_ms=17 + index))
                        assert outcome["is_correct"] == (action == "R")
            if index == 2:
                break
            eid = exam_id(api, bid)
            answers = {str(q): (RIGHT if h[3][index] == "R" else WRONG)[kind[q]]
                       for q, h in scenarios.items() if h[3][index] != "."}
            old_report = api(f"exam/{eid}/submit", {"answers": answers})
            assert set(old_report["wrong_ids"]) == {q for q, h in scenarios.items() if h[3][index] != "R"}
        for qid in (ids[0], ids[4], ids[9], other[1]):
            api(f"questions/{qid}", {"bookmarked": True, "note": f"保留笔记 {uid} / {qid}"}, "PATCH")
        # 另一题库历史与空答无关。旧版在普通练习接受的空串也不能按考试漏答处理。
        assert not grade(api, other[0], WRONG[0])["is_correct"]
        assert grade(api, other[0], RIGHT[0])["is_correct"]
        assert not grade(api, other[1], "")["is_correct"]
        ongoing = exam_id(api, bid)
        api(f"exam/{ongoing}/answer", dict(question_id=ids[0], answer="B"))
    with closing(sqlite3.connect(db)) as c, c:
        # 对仍有真错的条目添加标注，检查迁移是否误删再重建。
        c.execute("UPDATE wrong_questions SET reasons=? WHERE question_id=?",
                  (f"审题标记 {uid}", list(scenarios)[2]))
        if uid:
            # 模拟部分事件已经同步，其他仍在待发队列。
            c.execute("UPDATE study_events SET pending=0 WHERE seq%3=0")
            assert c.execute("SELECT count(*) FROM study_events WHERE kind='wrong'").fetchone()[0] > 0
        return {q: reason for q, reason in c.execute("SELECT question_id,reasons FROM wrong_questions")
                if reason}


def assemble(folder, old, version, active):
    base = folder / "empty.db"
    with instance(old, base, version) as (_, base_url, _):
        api = request(base_url)
        bid, ids = bank(api, "错题验收", len(HISTORIES))
        _, other = bank(api, "原有学习记录", 4)
    parts = {}
    labels = {}
    for uid in PROFILES:
        parts[uid] = folder / f"space-{uid}.db"
        copy_db(base, parts[uid])
        labels[uid] = create_space(old, version, parts[uid], uid, bid, ids, other)
    result = folder / "before.db"
    copy_db(parts[active], result)
    # 各空间由原版独立生成。拼成一台设备上的活动和暂存表，刻意让多个空间的卷号与答题 ID 相同。
    for uid, db in parts.items():
        if uid == active:
            continue
        with closing(sqlite3.connect(result)) as c, c:
            c.execute("ATTACH DATABASE ? AS old", (str(db),))
            for table in TABLES:
                c.execute(f"INSERT INTO main.study_saved_{table} SELECT ?,s.* FROM old.{table} s", (uid,))
            c.execute("INSERT INTO main.study_saved_marks SELECT ?,id,bookmarked,note FROM old.questions "
                      "WHERE bookmarked OR note<>''", (uid,))
            c.execute("INSERT OR IGNORE INTO main.study_state SELECT * FROM old.study_state")
            fields = "account,eid,stamp,ref,kind,data,pending,qid"
            c.execute(f"INSERT INTO main.study_events({fields}) SELECT {fields} FROM old.study_events")
    return result, bid, ids, other, labels


def check_space(c, uid, active, ids, other, labels, original):
    scenarios = profile_scenarios(uid, ids)
    prefix = "" if uid == active else "study_saved_"
    where, args = ("", ()) if uid == active else (" WHERE uid=?", (uid,))
    table = prefix + "wrong_questions"
    cards = {r[0]: r[1:] for r in c.execute(
        "SELECT question_id,wrong_count,correct_streak,mastery,status,reasons,last_wrong_at,"
        f"last_correct_at,next_review_at FROM {table}{where}", args)}
    assert set(cards) == {q for q, h in scenarios.items() if h[4]} | set(other[:2]), (uid, set(cards))
    # 逐列比较无关题库的错题，连复习日、标签、错次和历史时间都不能变化。
    for rec in original[table]:
        if prefix and rec[0] != uid:
            continue
        r = rec[1:] if prefix else rec
        if r[0] in other:
            assert cards[r[0]] == (*r[2:6], r[-1], *r[6:9]), (uid, r[0], cards[r[0]], r)
    invalid = set()
    genuine = {}
    for qid, mode, answer, ok, eid, date, omitted in c.execute(
            f"SELECT question_id,mode,user_answer,is_correct,exam_id,answered_at,omitted "
            f"FROM {prefix}answer_records{where} ORDER BY id", args):
        assert bool(omitted) == (mode == "exam" and not answer.strip()), (uid, qid, answer, omitted)
        if omitted:
            invalid.add((eid, qid))
        else:
            genuine.setdefault(qid, []).append((ok, date))
    assert invalid == {(i + 1, q) for q, h in scenarios.items() for i in range(2) if h[3][i] == "."}
    for qid, h in scenarios.items():
        count, streak = h[4:]
        if not count:
            continue
        expected = (count, streak, (0, 1, 2, 5)[streak],
                    "mastered" if streak == 3 else "active", labels[uid].get(qid, ""))
        card = cards[qid]
        assert card[:5] == expected, (uid, qid, h, card, expected)
        assert card[5] == [date for ok, date in genuine[qid] if not ok][-1]
        if not any(set(stage) & set("MS") for stage in h[:3]):
            last = card[6] if streak else card[5]
            days = (1, 1, 3, 30)[streak]
            expected_due = c.execute("SELECT datetime(?,?)", (last, f"+{days} days")).fetchone()[0]
            assert card[7] == expected_due, (uid, qid, card, expected_due)
    return len(invalid)


def check_api(api, active, bid, ids):
    expected = profile_scenarios(active, ids)
    actual = api(f"wrong?bank_id={bid}&status=all")["items"]
    assert {q["id"]: (q["wrong_count"], q["correct_streak"]) for q in actual} == {
        q: h[4:] for q, h in expected.items() if h[4]}
    for n in range(2):
        report = api(f"exam/{n+1}")["report"]
        assert set(report["wrong_ids"]) == {q for q, h in expected.items() if h[3][n] == "W"}
        assert set(report["unanswered_ids"]) == {q for q, h in expected.items() if h[3][n] == "."}
        assert report["graded_count"] == sum(h[3][n] != "." for h in expected.values())
        assert report["score"] == round(sum(h[3][n] == "R" for h in expected.values()) * 100 / len(ids), 1)
    draft = api("exam/3")
    assert draft["status"] == "ongoing" and draft["answers"][str(ids[0])] == "B"
    stats = api(f"banks/{bid}")["stats"]
    assert stats["wrong_active"] == sum(h[4] > 0 and h[5] < 3 for h in expected.values())
    assert stats["wrong_mastered"] == sum(h[5] == 3 for h in expected.values())
    attempts = sum(sum(ch in "WR" for ch in "".join(h[:4])) for h in expected.values())
    assert stats["attempts"] == attempts, (stats, attempts)
    assert stats["done"] == sum(any(ch in "WR" for ch in "".join(h[:4])) for h in expected.values())


def check_events(c, original):
    pending = {r[0]: r[7] for r in original["study_events"]}
    hidden = 0
    for seq, raw, queued, flag in c.execute("SELECT seq,data,pending,omitted FROM study_events"):
        data = json.loads(raw)
        omitted = data.get("mode") == "exam" and not data["answer"].strip()
        assert bool(flag) == omitted
        assert queued == (0 if omitted else pending[seq])
        hidden += int(omitted)
    return hidden


def forced_rollback(program, db, original):
    # 只给临时副本设置触发器。在事件和答题记录均已标记后，强制一次错题写入失败。
    message = "rollback-test-wrong-card"
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("CREATE TRIGGER fail_once BEFORE DELETE ON wrong_questions "
                  f"BEGIN SELECT RAISE(ABORT,'{message}'); END")
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP") if k in os.environ}
    env.update(TISHUA_DB=str(db), TISHUA_HOST="127.0.0.1", PORT="0", LOCALAPPDATA=str(db.parent))
    proc = subprocess.run([program], env=env, cwd=db.parent, capture_output=True,
                          creationflags=subprocess.CREATE_NO_WINDOW, timeout=15)
    assert proc.returncode != 0 and message.encode() in proc.stderr, (proc.returncode, proc.stderr[-200:])
    assert_snapshot(db, original)
    with closing(sqlite3.connect(db)) as c, c:
        for t in ("answer_records", "study_events", "study_saved_answer_records"):
            assert "omitted" not in [r[1] for r in c.execute(f"PRAGMA table_info({t})")]
        assert not c.execute("SELECT 1 FROM sqlite_master WHERE name='learning_answers'").fetchall()
        c.execute("DROP TRIGGER fail_once")


def verify(program, version, active, folder, current):
    old = ROOT / "dist" / f"题刷刷-Windows预览-v{version}.exe"
    assert hashlib.sha256(old.read_bytes()).hexdigest() == PACKS[version][1], version
    source, bid, ids, other, labels = assemble(folder, old, version, active)
    original = snapshot(source)
    raw = snapshot(source, True)
    db = folder / "upgrade.db"
    copy_db(source, db)
    forced_rollback(program, db, original)
    baseline = None
    for start in range(3):
        with instance(program, db, current) as (_, base_url, _):
            check_api(request(base_url), active, bid, ids)
        assert_snapshot(db, raw, True)
        with closing(sqlite3.connect(db)) as c:
            removed = sum(check_space(c, uid, active, ids, other, labels, original) for uid in PROFILES)
            events = check_events(c, original)
        if start == 0:
            baseline = snapshot(db)
        else:
            assert_snapshot(db, baseline)
    assert_snapshot(source, original)
    count = sum(len(original[key]) for key in ("answer_records", "study_saved_answer_records"))
    print(f"v{version} 通过。3 个空间，{count} 条原始作答中排除 {removed} 次漏答，"
          f"同步事件保留 {len(original['study_events'])} 条，其中 {events} 条停止计入学习。"
          "原卷、草稿、笔记、真实错误、故障回滚及连续启动检查通过。")


def verify_older(program, version, folder, current):
    old = ROOT / "dist" / f"题刷刷-Windows预览-v{version}.exe"
    assert hashlib.sha256(old.read_bytes()).hexdigest() == OLDER[version]
    db = folder / "earlier.db"
    with instance(old, db, version) as (_, base, _):
        api = request(base)
        bid, ids = bank(api, version, 24)
        assert not grade(api, ids[23], WRONG[3])["is_correct"]
        for _ in range(2):
            assert grade(api, ids[23], RIGHT[3])["is_correct"]
        eid = exam_id(api, bid)
        report = api(f"exam/{eid}/submit", {"answers": {str(ids[0]): "A", str(ids[1]): "A", str(ids[2]): "对"}})
        assert len(report["wrong_ids"]) == 22
    with closing(sqlite3.connect(db)) as c:
        original = rows(c, "answer_records"), rows(c, "exams")
    for _ in range(2):
        with instance(program, db, current) as (_, base, _):
            api = request(base)
            state = api(f"banks/{bid}")["stats"]
            assert (state["done"], state["wrong_active"], state["attempts"]) == (4, 2, 6)
            actual = api(f"wrong?bank_id={bid}&status=all")["items"]
            assert {q["id"]: (q["wrong_count"], q["correct_streak"]) for q in actual} == {
                ids[1]: (1, 0), ids[23]: (1, 2)}
            rec = api(f"exam/{eid}")["report"]
            assert rec["score"] == report["score"] and rec["wrong_ids"] == [ids[1]]
            assert sorted(rec["unanswered_ids"]) == ids[3:]
        with closing(sqlite3.connect(db)) as c:
            assert (rows(c, "answer_records", ("omitted",)), rows(c, "exams")) == original
    print(f"v{version} 通过。排除 21 次漏答，保留本场真错及原先连对两次的旧错题。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path, help="指定已编译的本地修复版 Windows 程序")
    parser.add_argument("--older", action="store_true", help="加测 v0.7.0 至 v0.8.0 旧版访客空间")
    args = parser.parse_args()
    if not __debug__ or os.name != "nt":
        parser.error("请在 Windows 上使用启用了断言的 Python。")
    program = args.program.resolve(strict=True)
    if hashlib.sha256(program.read_bytes()).hexdigest() in ({entry[1] for entry in PACKS.values()} | set(OLDER.values())):
        parser.error("参数应为修复版，旧版仅用于造库。")
    current = re.search(r'(?m)^version = "([^"]+)"', (ROOT / "Cargo.toml").read_text("utf-8"))[1]
    for version, uid in (("0.8.1", 0), ("0.8.2", 301)):
        with tempfile.TemporaryDirectory(prefix="tss-history-") as folder:
            verify(program, version, uid, Path(folder), current)
    if args.older:
        for version in OLDER:
            with tempfile.TemporaryDirectory(prefix="tss-earlier-") as folder:
                verify_older(program, version, Path(folder), current)


if __name__ == "__main__":
    main()
