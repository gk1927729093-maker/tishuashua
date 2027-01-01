"""回环升级验收。仅在临时目录使用原版合成事件、旧版服务端和重编译的修复版客户端。"""
import hashlib
import json
import os
from contextlib import closing, ExitStack
from pathlib import Path
import secrets
import sqlite3
import tempfile

from account_cloud_test import running
from build_version import VERSION as CURRENT_VERSION
from account_ui_test import client_for
from study_sync_test import provision, request, sync
from wrong_retry_test import PACKS, ROOT, bank, exam_id, grade, instance, practice

VERSION = "0.8.2"
CSV = """题型,题干,选项A,选项B,选项C,答案
单选,同步题零,甲,乙,丙,A
单选,同步题一,甲,乙,丙,A
单选,同步题二,甲,乙,丙,A
单选,同步题三,甲,乙,丙,A
多选,同步题四,甲,乙,丙,AC
填空,同步题五,,,,甲;乙
填空,同步题六,,,,甲;乙
填空,同步题七,,,,甲;乙
填空,同步题八,,,,甲;乙
填空,同步题九,,,,甲;乙
判断,同步题十,,,,对"""
# 成功提交过的题、仅因漏答记错的题及真实错题的独立预期。
CARDS = {1: (1, 2), 2: (1, 3), 4: (1, 0), 6: (1, 0), 8: (1, 0), 9: (1, 0), 10: (1, 3)}
ATTEMPTS = 3 + 4 + 1 + 5
SKIPPED = {0, 1, 2, 5, 7, 10}


def add(api):
    result = api("import/commit", {"bank_name": "升级与合并", "format": "csv", "content": CSV})
    bid = result["bank_id"]
    ids = [q["id"] for q in practice(api, bid, "order")]
    assert len(ids) == 11
    return bid, ids


def legacy(old, db, signed):
    with instance(old, db, VERSION) as (_, base, _):
        bid, ids = add(request(base))
    if signed:
        # 旧版程序照常写入本地事件表，仅设置合成空间编号，不接入用户账号或任何线上服务。
        with closing(sqlite3.connect(db)) as c, c:
            c.execute("UPDATE study_current SET uid=77")
            c.execute("INSERT INTO study_state(uid) VALUES(77)")
    with instance(old, db, VERSION) as (_, base, _):
        api = request(base)
        for idx in (1, 2, 10):
            assert not grade(api, ids[idx], "错" if idx == 10 else "B")["is_correct"]
        for idx in (1, 2, 2, 2):
            assert grade(api, ids[idx], "A")["is_correct"]
        if signed:
            api(f"wrong/{ids[10]}/master", {})
        api(f"questions/{ids[0]}", {"bookmarked": True, "note": "漏答题上的笔记也要保留"}, "PATCH")
        eid = exam_id(api, bid)
        values = {3: "A", 4: "A", 5: "甲;", 6: "甲;错", 7: ";", 8: "甲;乙;", 9: "乙;甲"}
        report = api(f"exam/{eid}/submit", {"answers": {str(ids[i]): v for i, v in values.items()}})
        assert len(report["wrong_ids"]) == 10
        assert grade(api, ids[1], "A")["is_correct"]
        if not signed:
            api(f"wrong/{ids[10]}/master", {})
        empty = exam_id(api, bid)
        if signed:
            assert len(api(f"exam/{empty}/submit", {})["wrong_ids"]) == 11
        else:
            api(f"exam/{empty}/answer", {"question_id": ids[0], "answer": "B"})
    return bid, ids


def check(api, bid, ids, cards=CARDS, attempts=ATTEMPTS):
    details = api(f"wrong?bank_id={bid}&status=all")["items"]
    actual = {ids.index(q["id"]): (q["wrong_count"], q["correct_streak"]) for q in details}
    assert actual == cards, (actual, cards)
    stats = api(f"banks/{bid}")["stats"]
    assert stats["attempts"] == attempts, (stats, attempts)
    assert stats["done"] == 8 and stats["wrong_mastered"] == sum(v[1] == 3 for v in cards.values())
    assert {q["id"] for q in practice(api, bid, "unanswered")} == {ids[i] for i in (0, 5, 7)}
    zero = api(f"questions/{ids[0]}")["question"]
    assert zero["bookmarked"] and zero["note"] == "漏答题上的笔记也要保留"


def event_backup(db, uid):
    with closing(sqlite3.connect(db)) as c:
        return c.execute("SELECT eid,stamp,ref,kind,data FROM cloud_study WHERE account=? ORDER BY seq",
                         (uid,)).fetchall()


def inject_legacy(db, server, account):
    # 只填充隔离的服务端测试库，复现用户升级之前或较晚到达的旧事件。
    with closing(sqlite3.connect(db)) as c:
        events = c.execute("SELECT eid,stamp,ref,kind,data FROM study_events WHERE account=77 ORDER BY seq").fetchall()
    with closing(sqlite3.connect(server)) as c, c:
        c.executemany("INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES(?,?,?,?,?,?)",
                      [(account, *e) for e in events])
    assert event_backup(server, account) == events
    return events


def rewind(db, uid):
    with closing(sqlite3.connect(db)) as c, c:
        # 让客户端重拉相同事件，验证旧数据重试、同步和重启均不会重复入账。
        assert c.execute("UPDATE study_state SET cursor=0 WHERE uid=?", (uid,)).rowcount == 1


def retrieve(stack, exe, path):
    _, address, _ = stack.enter_context(instance(exe, path, CURRENT_VERSION))
    return request(address)


def verify(folder, old, env):
    cloud = folder / "mock-cloud.db"
    first, second, earlier = (folder / name for name in ("guest.db", "receiver.db", "earlier.db"))
    bid, ids = legacy(old, first, False)
    legacy(old, earlier, True)
    guest = dict(username="本地合并验收", password=secrets.token_hex(7))
    signed = dict(username="旧事件验收", password=secrets.token_hex(7))
    server_env = {**env, "TISHUA_CLOUD_ONLY": "1", "TISHUA_CLOUD_TOKEN": "", "TISHUA_DB": str(cloud)}
    provision(str(old), server_env, guest)
    with ExitStack() as services:
        port = services.enter_context(running(str(old), folder, server_env))
        address = f"http://127.0.0.1:{port}"
        app = client_for(folder, address, binary="tss-upgrade-client")
        with ExitStack() as clients:
            a = retrieve(clients, app, first)
            b = retrieve(clients, app, second)
            check(a, bid, ids)
            report = a("exam/1")["report"]
            assert set(report["unanswered_ids"]) == {ids[i] for i in SKIPPED}
            assert set(report["wrong_ids"]) == {ids[i] for i in (4, 6, 8, 9)}
            assert a("exam/2")["status"] == "ongoing"
            uid = a("cloud/login", guest)["account_id"]
            assert a(f"banks/{bid}")["stats"]["attempts"] == 0
            assert a("study/status")["guest"] > 0
            assert b("cloud/login", guest)["account_id"] == uid
            assert not sync(b)["received"]
            for _ in range(2):
                assert a("study/claim", {"account_id": uid, "confirm": "合并"})["guest"] == 0
            check(a, bid, ids)
            assert a("exam/1")["report"] == report and a("exam/2")["answers"][str(ids[0])] == "B"
            sync(a)
            assert sync(b)["unmatched"] > 0
            bank(b, "使题号错位", 4)
            bid2, ids2 = add(b)
            assert ids2 != ids
            assert sync(b)["unmatched"] == 0
            check(b, bid2, ids2)
            assert not b("exams")["exams"] and not b("exams")["ongoing"]
            events = event_backup(cloud, uid)
            assert sum(k == "answer" for _, _, _, k, _ in events) == ATTEMPTS
            assert not any(json.loads(e[-1]).get("answer") in ("", ";", "甲;") for e in events)
            print("访客升级、主动合并两次、先同步后导入、目标题号变化、原机保存卷面通过。")
            invite = a("cloud/admin/invite", {})["code"]
            b("cloud/unpair", {})
            other = b("cloud/register", {**signed, "invite": invite})["account_id"]
            assert b(f"banks/{bid2}")["stats"]["attempts"] == 0
            assert not b(f"questions/{ids2[0]}")["question"]["note"]
            assert sync(b)["received"] == 0
            previous = inject_legacy(earlier, cloud, other)
            assert sync(b)["received"] == len(previous)
            check(b, bid2, ids2)
            rewind(second, other)
            assert sync(b)["received"] == 0
            assert sync(b)["received"] == 0
            check(b, bid2, ids2)
            assert event_backup(cloud, other) == previous
            assert event_backup(cloud, uid) == events
            with closing(sqlite3.connect(second)) as c:
                assert c.execute("SELECT count(*) FROM study_events WHERE account=? AND omitted=1",
                                 (other,)).fetchone()[0] == len(SKIPPED) + len(ids)
                assert c.execute("SELECT count(*) FROM learning_answers").fetchone()[0] == ATTEMPTS
            print(f"原版迟到的 {len(previous)} 条事件保留，过滤 17 次漏答。重复拉取、不同用户同题隔离通过。")
        with ExitStack() as clients:
            a = retrieve(clients, app, first)
            b = retrieve(clients, app, second)
            assert sync(b)["received"] == 0
            check(b, bid2, ids2)
            # 后续对一题真实错题继续重练，触发事件重放。不能让原来的空卷复活。
            assert grade(b, ids2[1], "A", "wrong")["is_correct"]
            mastered = {**CARDS, 1: (1, 3)}
            sync(b)
            check(b, bid2, ids2, mastered, ATTEMPTS + 1)
            b("cloud/unpair", {})
            b("cloud/login", guest)
            sync(b)
            check(b, bid2, ids2)
            check(a, bid, ids)
            a("cloud/unpair", {})
            a("cloud/login", signed)
            sync(a)
            check(a, bid, ids, mastered, ATTEMPTS + 1)
            assert not a("exams")["exams"] and not a("exams")["ongoing"]
            a("cloud/unpair", {})
            a("cloud/login", guest)
            sync(a)
            check(a, bid, ids)
            assert a("exam/1")["report"] == report and a("exam/2")["status"] == "ongoing"
            assert event_backup(cloud, uid) == events
            assert event_backup(cloud, other)[:len(previous)] == previous
            print("重启、双向切换、真实重练、第二设备重放与原机草稿恢复通过。")


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("请在 Windows 下启用 Python 断言运行。")
    old = ROOT / "dist" / f"题刷刷-Windows预览-v{VERSION}.exe"
    assert hashlib.sha256(old.read_bytes()).hexdigest() == PACKS[VERSION][1]
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP") if k in os.environ}
    env.update(TISHUA_HOST="127.0.0.1", NO_PROXY="127.0.0.1", HTTPS_PROXY="http://127.0.0.1:1",
               HTTP_PROXY="http://127.0.0.1:1")
    os.environ["CARGO_NET_OFFLINE"] = "true"
    with tempfile.TemporaryDirectory(prefix="tss-hist-sync-") as temp:
        folder = Path(temp)
        env["LOCALAPPDATA"] = str(folder)
        os.environ.setdefault("CARGO_TARGET_DIR", str(folder / "target"))
        verify(folder, old, env)


if __name__ == "__main__":
    main()
