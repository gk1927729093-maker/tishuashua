"""2.5 题库更新逐题对照验收。仅在回环地址、临时库和合成账号中运行。

python -B -X utf8 scripts/impact25_test.py <web-admin 服务端可执行文件> [--ui]
设置 TSS_CAPTURE_DIR 可保留 Edge 移动视口的真实页面截图。
"""
from collections import Counter
from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from unittest.mock import patch

from account_cloud_test import running
from account_ui_test import client_for
from bank_updates_test import add, ids, question, version
from study_sync_test import provision, request
from ui_smoke_test import instance


TITLE = "期末冲刺 · 综合练习"
STEMS = {20: "直角三角形的两个锐角互余。", 22: "平行四边形的对角线互相平分。", 24: "两个奇数相加，结果一定是偶数。",
         39: "所有奇数都能被 3 整除。", 42: "正方形的两条对角线互相垂直。"}
NOTE = "只在本机保存的合成笔记"
ANSWER = "仅本人填写的合成错答"
ORIGINAL = set(range(1, 43))
REMOVED = set(range(2, 27, 2))
UNCHANGED = {1, 3, 5}
CHANGED = ORIGINAL - REMOVED - UNCHANGED
ADDED = 3
FIRST = {"note": {1, 42, 24}, "bookmarked": {41, 22}, "wrong": {39, 20}}
FLAGS = {**FIRST, "flagged": {36, 14}, "practiced": {39, 20, 37, 16, 38, 18, 12, *range(30, 36)}}
PRIORITY = set.union(*FIRST.values()) - UNCHANGED
MINE = set.union(*FLAGS.values()) - UNCHANGED


def explanation(i, revised=False):
    if i == 39:
        return "5 是奇数，但 5 除以 3 余 2。一个反例就能否定这个命题。" if revised else "9 和 15 均可被 3 整除。"
    if i == 20:
        return "三角形内角和为 180°，去掉一个直角，两个锐角之和为 90°。"
    return f"新版解析 {i}" if revised else f"旧解析 {i}"


def seed(api):
    rows = [dict(qtype="judge", stem=STEMS.get(i, f"{i} 的平方是 {i*i}。"), answer="对", explanation=explanation(i),
                 chapter="基础知识", knowledge="概念辨析", tags="期末复习", source="模拟教材", difficulty=2)
            for i in range(1, 43)]
    rows[40].update(qtype="reading", stem="Where is the cat?", passage="A cat sleeps near a tree.",
                    options=[dict(key="A", text="Near a tree"), dict(key="B", text="At home")], answer="A")
    result = api("import/commit-rows", dict(bank_name=TITLE, source_type="text", rows=rows))
    assert result["inserted"] == 42
    return result["bank_id"], dict(enumerate(result["report"]["inserted_ids"], 1))


def publish(api, visible):
    remote, = api("cloud/remote")["banks"]
    assert api("cloud/publish", dict(remote_id=remote["id"], revision=remote["revision"],
                                     published=visible))["published"] == visible
    return remote["id"]


def remove_source(work, bank, qids, removed):
    # 只在发布者的临时库模拟旧端物理移除。新端回收站不应发布为云端删除。
    with closing(sqlite3.connect(work / "publisher.db")) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        changed = db.executemany("DELETE FROM questions WHERE bank_id=? AND id=?",
                                 [(bank, qids[i]) for i in removed]).rowcount
        assert changed == len(removed)


def revise(api, actions, work, bank, qids):
    publish(api, False)
    assert not actions("status")["updates"]
    for i in sorted(CHANGED):
        edits = dict(explanation=explanation(i, True))
        if i == 39:
            edits["answer"] = "错"
        api(f"questions/{qids[i]}", edits, "PATCH")
    remove_source(work, bank, qids, REMOVED)
    for i in range(ADDED):
        add(api, bank, f"追加的合成题 {i + 1}。")
    assert not actions("backup", bank_id=bank)["skipped"]
    publish(api, True)


def mark(api, qids):
    for i in FLAGS["note"]:
        api(f"questions/{qids[i]}", dict(note=NOTE + str(i)), "PATCH")
    for i in FLAGS["bookmarked"]:
        api(f"questions/{qids[i]}", dict(bookmarked=True), "PATCH")
    for i in FLAGS["flagged"]:
        api(f"review/{qids[i]}", dict(enabled=True))
    for i in FLAGS["practiced"]:
        wrong = i in FLAGS["wrong"] or i in (37, 16)
        record = api("practice/answer", dict(question_id=qids[i], answer=ANSWER if wrong else "对", time_ms=600))
        assert record["is_correct"] == (not wrong)
        if i in (37, 16):
            api(f"wrong/{qids[i]}/master", {})


def privacy(result):
    text = json.dumps(result, ensure_ascii=False)
    assert NOTE not in text and ANSWER not in text and '"user_answer"' not in text


def collect(actions, bank, mode, *, initial=None, revision=None, token=None, scope="all"):
    args = dict(bank_id=bank, filter=scope)
    if mode == "impact":
        args.update(revision=revision, impact_id=token)
    items, counts = [], None
    while True:
        page = initial if initial is not None and not items else actions(mode, offset=len(items), **args)
        privacy(page)
        assert page["offset"] == len(items) and len(page["items"]) <= 12
        if mode == "impact":
            assert isinstance(token, str) and token and page["impact_id"] == token
        else:
            assert page["impact_id"] is None or isinstance(page["impact_id"], str)
        stats = tuple(page[k] for k in ("total", "affected", "pending", "matched"))
        if counts is None:
            counts = stats
        assert stats == counts and counts[-1] == counts[{"all": 0, "mine": 1, "pending": 2}[scope]]
        items.extend(page["items"])
        if page["next"] is None:
            break
        assert page["items"] and page["next"] == len(items) < page["matched"]
    assert len(items) == counts[-1]
    assert len({(x["kind"], x["qid"], x["index"]) for x in items}) == len(items)
    return counts[:3], items


def pages(actions, bank, preview=None):
    mode = "impact" if preview is not None else "retained"
    initial = preview["impact"] if preview is not None else None
    key = dict(token=initial["impact_id"], revision=preview["revision"]) if initial else {}
    counts, all_items = collect(actions, bank, mode, initial=initial, **key)
    assert len(all_items) > 12
    assert counts == (len(all_items), sum(x["affected"] for x in all_items), sum(x["pending"] for x in all_items))
    for scope, flag in (("mine", "affected"), ("pending", "pending")):
        filtered, items = collect(actions, bank, mode, scope=scope, **key)
        assert filtered == counts and items == [x for x in all_items if x[flag]]
    if initial:
        assert actions(mode, bank_id=bank, filter="all", offset=0, impact_id=key["token"],
                       revision=key["revision"]) == initial
    return all_items


def check_items(items, qids, *, retained=False, visitor=False):
    old = {v: k for k, v in qids.items()}
    current = sorted(ORIGINAL - REMOVED)
    expected = REMOVED if retained else ORIGINAL - UNCHANGED
    assert {old[x["qid"]] for x in items if x["qid"] is not None} == expected
    assert Counter(x["kind"] for x in items) == ({"retained": 13} if retained else
                                                  {"changed": len(CHANGED), "retained": 13, "added": ADDED})
    high = PRIORITY & expected
    if not visitor:
        assert {x["qid"] for x in items[:len(high)]} == {qids[i] for i in high}
    for x in items:
        i = old.get(x["qid"])
        for flag, positions in FLAGS.items():
            assert x[flag] is (not visitor and i in positions), (i, flag, x[flag])
        assert x["affected"] is (not visitor and i in MINE)
        assert x["pending"] is (i in REMOVED) and isinstance(x["reason"], str)
        if i is None:
            assert x["kind"] == "added" and x["before"] is None and x["old_index"] is None
            assert x["index"] > len(current) and "追加的合成题" in x["after"]["stem"]
            continue
        assert x["before"]["explanation"] == explanation(i)
        assert x["old_index"] == i, (i, x["old_index"])
        if i in REMOVED:
            assert x["index"] is None and x["after"] is None
            continue
        assert x["index"] == current.index(i) + 1 and x["after"]["explanation"] == explanation(i, True)
        if i == 39:
            assert x["before"]["answer"] == "对" and x["after"]["answer"] == "错"
        if i == 41:
            for q in (x["before"], x["after"]):
                assert "A cat sleeps" in q["stem"] and "Where is the cat?" in q["stem"]
                assert q["options"][1] == dict(key="B", text="At home")


def verify_learning(api, qids):
    for i in ORIGINAL:
        q = question(api, qids[i])
        assert q["explanation"] == explanation(i, i in CHANGED)
        assert q["note"] == (NOTE + str(i) if i in FLAGS["note"] else "")
        assert q["bookmarked"] == (i in FLAGS["bookmarked"])
        assert q["flagged"] == (i in FLAGS["flagged"])
        if i in FLAGS["wrong"] or i in (37, 16):
            assert q["wrong_status"] == ("mastered" if i in (37, 16) else "active")
            assert q["wrong_count"] == 1
        if i in REMOVED:
            assert not q["can_report"]
        attempts = api(f"review/{qids[i]}")["items"]
        assert len(attempts) == int(i in FLAGS["practiced"])
        if i in FLAGS["wrong"]:
            assert attempts[0]["answer"] == ANSWER
    assert question(api, qids[39])["answer"] == "错"


def browser(base, phase):
    if "--ui" not in sys.argv:
        return
    fixture = dict(title=TITLE, question=STEMS[39], kept=STEMS[20], revised=explanation(39, True), mine=len(MINE),
                   retained=len(REMOVED), related=len(REMOVED & MINE), total=len(CHANGED) + ADDED + len(REMOVED))
    subprocess.run(["node", str(Path(__file__).with_name("impact25_ui.cjs")), base, phase],
                   env=dict(os.environ, TSS_IMPACT_FIXTURE=json.dumps(fixture)), check=True, timeout=105)


def second_revision(publisher, source, work, bank, original, copies):
    # 仅旧请求客户端的保留题中有一条来自未保存原序号的旧版，必须继续显示未知。
    _, legacy_bank, legacy_ids = copies[-1]
    with closing(sqlite3.connect(work / "legacy.db")) as db, db:
        assert db.execute("UPDATE bank_link_items SET position=-1 WHERE bank_id=? AND qid=? AND position<0",
                          (legacy_bank, legacy_ids[2])).rowcount == 1
    publish(publisher, False)
    source("status")
    publisher(f"questions/{original[3]}", {"explanation": "第二轮补充解析"}, "PATCH")
    # 第 9 题在第一轮后是第 5 题。再移除时需要分别保留每个版本里的原题号。
    remove_source(work, bank, original, {9})
    assert not source("backup", bank_id=bank)["skipped"]
    publish(publisher, True)
    for actions, bid, qids in copies:
        expected = {qids[i]: i for i in REMOVED}
        if qids is legacy_ids:
            expected[qids[2]] = None
        assert {x["qid"]: x["old_index"] for x in pages(actions, bid)} == expected
        expected[qids[9]] = 5
        key = dict(bank_id=bid, revision=actions("status")["updates"][0]["latest"])
        preview = actions("preview", **key)
        assert not preview["blocked"]
        listed = collect(actions, bid, "impact", revision=key["revision"],
                         token=preview["impact"]["impact_id"], scope="pending")[1]
        assert any(x["qid"] == qids[9] for x in listed)
        assert all(x["old_index"] == expected[x["qid"]] for x in listed)
        actions("apply", **key, impact_id=preview["impact"]["impact_id"])
        assert {x["qid"]: x["old_index"] for x in pages(actions, bid)} == expected
        assert actions("status")["retained"][0]["retained_count"] == 14
    print("两轮更新后仍保留各题移除前的题号，旧记录缺失序号时保持未知")


def verify(publisher, student, legacy, cloud, work, owner, student_url):
    uid = publisher("cloud/login", owner)["account_id"]
    source = version(publisher, uid)
    bank, original = seed(publisher)
    source("auto", bank_id=bank, enabled=True)
    assert not source("backup", bank_id=bank)["skipped"]
    rid = publish(publisher, True)
    assert not source("status")["updates"]
    guest = version(student, 0)
    for mode in ("status", "preview", "impact", "retained", "apply"):
        assert guest(mode, bank_id=bank, revision=1, impact_id="inactive", reject=True) in (400, 401, 403, 409)
    assert cloud("cloud/bank-updates", dict(action="catalog"), reject=True) == 401
    assert student("cloud/plaza/download", dict(remote_id=rid), reject=True) == 401

    def register(api, username):
        credentials = dict(username=username, password=secrets.token_hex(5))
        invite = publisher("cloud/admin/invite", {})["code"]
        who = api("cloud/register", dict(credentials, invite=invite))["account_id"]
        bid = api("cloud/plaza/download", dict(remote_id=rid))["bank_id"]
        return credentials, who, bid

    learner, current, bid = register(student, "合成预览甲")
    other, alternate, old_bank = register(legacy, "合成预览乙")
    with closing(sqlite3.connect(work / "cloud.db")) as db:
        assert db.execute("SELECT downloads FROM cloud_banks WHERE id=?", (rid,)).fetchone() == (2,)
    who = version(student, current)
    qids = dict(enumerate(ids(student, bid), 1))
    legacy_ids = dict(enumerate(ids(legacy, old_bank), 1))
    assert len(qids) == 42
    mark(student, qids)
    revise(publisher, source, work, bank, original)
    status = who("status")
    assert not status["retained"]
    assert not who("retained", bank_id=bid)["items"]
    revision = status["updates"][0]["latest"]
    key = dict(bank_id=bid, revision=revision)

    # 未交卷时只能预览。全卷漏答不产生任何练习和错题标记。
    exam = student("exam/start", dict(bank_id=bid, count=0, duration_min=30, summary_only=True))["exam_id"]
    locked = who("preview", **key)
    assert locked["blocked"] and who("apply", **key, impact_id=locked["impact"]["impact_id"], reject=True) == 409
    report = student(f"exam/{exam}/submit", dict(answers={}))
    assert len(report["unanswered_ids"]) == 42 and not report["wrong_ids"]

    with closing(sqlite3.connect(work / "student.db")) as db, closing(sqlite3.connect(work / "cloud.db")) as server:
        downloads = lambda: server.execute("SELECT downloads FROM cloud_banks WHERE id=?", (rid,)).fetchone()[0]
        snapshot = lambda: (db.execute("PRAGMA data_version").fetchone(), downloads())
        before = snapshot()
        preview = who("preview", **key)
        privacy(preview)
        assert not preview["blocked"] and not preview["conflicts"] and len(preview["examples"]) == 4
        assert (preview["changed"], preview["added"], preview["retained"], preview["unchanged"]) == (26, 3, 13, 3)
        assert preview["impact"]["affected"] == len(MINE)
        check_items(pages(who, bid, preview), qids)
        assert snapshot() == before, "预览和翻页不应写入本机库或增加下载次数"
        print("完整多页对照、我的影响、重点题优先、旧版摘要与只读预览通过")

        token = preview["impact"]["impact_id"]
        pointer = dict(key, impact_id=token)
        assert version(student, alternate)("preview", **key, reject=True) == 409
        assert version(student, alternate)("impact", **pointer, reject=True) == 409
        assert who("impact", **key, impact_id=token + "x", reject=True) in (400, 409)
        assert who("impact", **pointer, filter="unknown", reject=True) == 400
        assert who("impact", **pointer, offset=1000, reject=True) == 409
        # 个人标记发生变化后，旧预览不能继续确认。
        student(f"questions/{qids[29]}", dict(note="临时合成笔记"), "PATCH")
        assert who("impact", **pointer, reject=True) == 409
        assert who("apply", **pointer, reject=True) == 409
        student(f"questions/{qids[29]}", dict(note=""), "PATCH")
        previous = who("preview", **key)["impact"]["impact_id"]
        student(f"questions/{qids[28]}", dict(explanation="本机特有的修订"), "PATCH")
        assert who("apply", **key, impact_id=previous, reject=True) == 409
        conflict = who("preview", **key)
        assert conflict["blocked"] and conflict["conflicts"] == 1
        pending = collect(who, bid, "impact", token=conflict["impact"]["impact_id"], revision=revision, scope="pending")[1]
        assert any(x["kind"] == "conflict" and x["qid"] == qids[28] for x in pending)
        assert who("apply", **key, impact_id=conflict["impact"]["impact_id"], reject=True) == 409
        assert question(student, qids[28])["explanation"] == "本机特有的修订"
        student(f"questions/{qids[28]}", dict(explanation="旧解析 28"), "PATCH")
        # 本机暂存不能被更新当成远端移除。恢复后才可重新核对。
        assert student(f"questions/{qids[26]}", method="DELETE")["ok"]
        assert who("preview", **key, reject=True) == 409
        assert who("apply", **key, reject=True) == 409
        assert student(f"recovery/question/{qids[26]}/restore", {})["ok"]

        # 同一台设备共享已下载的广场题库，两个账号的影响标记和预览凭据必须隔离。
        fresh = who("preview", **key)["impact"]["impact_id"]
        student("cloud/unpair", {})
        assert guest("impact", **key, impact_id=fresh, reject=True)
        student("cloud/login", other)
        visitor = version(student, alternate)
        assert visitor("impact", **key, impact_id=fresh, reject=True)
        elsewhere = visitor("preview", **key)
        assert elsewhere["impact"]["affected"] == 0
        check_items(pages(visitor, bid, elsewhere), qids, visitor=True)
        student("cloud/unpair", {})
        student("cloud/login", learner)
        assert question(student, qids[42])["note"] == NOTE + "42"
        print("未交卷保护、本机冲突、个人学习标记过期及同机账号隔离通过")

        # 服务端修订号变化必须让旧的确认请求失效。发布内容保持不变，便于比较。
        stale = who("preview", **key)["impact"]["impact_id"]
        publish(publisher, False)
        publish(publisher, True)
        assert who("apply", **key, impact_id=stale, reject=True) == 409
        assert ids(student, bid) == list(qids.values()) and question(student, qids[39])["answer"] == "对"
        revision = who("status")["updates"][0]["latest"]
        assert revision > key["revision"]
        key["revision"] = revision
        browser(student_url, "preview")
        latest = who("preview", **key)
        check_items(pages(who, bid, latest), qids)
        token = latest["impact"]["impact_id"]
        assert who("apply", **key, impact_id=token)["changed"] == len(CHANGED)
        assert who("apply", **key, impact_id=token, reject=True) == 409
        sequence = ids(student, bid)
        assert sequence[:29] == [qids[i] for i in sorted(ORIGINAL - REMOVED)]
        assert len(sequence) == 45 and set(sequence[-13:]) == {qids[i] for i in REMOVED}
        saved = db.execute("SELECT qid FROM bank_link_items WHERE bank_id=? AND position<0", (bid,))
        assert {qid for qid, in saved} == {qids[i] for i in REMOVED}
        verify_learning(student, qids)
        status = who("status")
        privacy(status)
        assert not status["updates"]
        retained, = status["retained"]
        assert retained["bank_id"] == bid and retained["name"] and retained["retained_count"] == 13
        check_items(pages(who, bid), qids, retained=True)
        browser(student_url, "retained")
        assert version(student, alternate)("retained", bank_id=bid, reject=True) == 409
        student("cloud/unpair", {})
        assert guest("retained", bank_id=bid, reject=True)
        student("cloud/login", other)
        check_items(pages(visitor, bid), qids, retained=True, visitor=True)
        student("cloud/unpair", {})
        student("cloud/login", learner)
        check_items(pages(who, bid), qids, retained=True)

        # 旧版确认请求不含 impact_id，摘要仍只含原有的四个示例。
        old = version(legacy, alternate)
        old_key = dict(bank_id=old_bank, revision=revision)
        old_view = legacy("cloud/bank-updates", dict(action="preview", **old_key))
        assert len(old_view["examples"]) == 4 and not old_view["blocked"]
        assert old("apply", **old_key)["retained"] == 13
        assert downloads() == before[-1]
        print("服务端版本过期、旧请求兼容、学习记录保留与待处理清单跨页恢复通过")
    second_revision(publisher, source, work, bank, original, [(who, bid, qids), (old, old_bank, legacy_ids)])


def main():
    assert __debug__ and len(sys.argv) in (2, 3) and sys.argv[2:] in ([], ["--ui"])
    exe = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-impact25-") as folder, ExitStack() as stack:
        work = Path(folder)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("TISHUA_")}
        env.update(CARGO_NET_OFFLINE="true", LOCALAPPDATA=folder, NO_PROXY="127.0.0.1,localhost",
                   HTTPS_PROXY="http://127.0.0.1:1", HTTP_PROXY="http://127.0.0.1:1")
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        server = dict(env, TISHUA_DB=str(work / "cloud.db"), TISHUA_HOST="127.0.0.1",
                      TISHUA_CLOUD_ONLY="1", TISHUA_CLOUD_TOKEN="")
        owner = dict(username="合成发布人", password=secrets.token_hex(5))
        provision(exe, server, owner)
        port = stack.enter_context(running(exe, folder, server))
        remote = f"http://127.0.0.1:{port}"
        client = client_for(work, remote, "tss-bank-client")
        urls = [stack.enter_context(instance(client, work, "", tag)) for tag in ("publisher", "student", "legacy")]
        verify(*map(request, urls), request(remote), work, owner, urls[1])
        for file in work.glob("*.db"):
            with closing(sqlite3.connect(file)) as conn:
                assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    main()
