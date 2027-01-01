"""在两个独立临时库中验收离线换机，数据全程为合成资料。"""
from pathlib import Path
from contextlib import closing
import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile

from build_version import VERSION
from study_sync_test import request
from wrong_retry_test import instance, bank, exam_id, grade, practice


def alter(bundle, editor):
    content = json.loads(bundle["body"])
    editor(content)
    raw = json.dumps(content, ensure_ascii=False)
    return {"bundle": {"body": raw, "sha256": hashlib.sha256(raw.encode()).hexdigest()}}


def test(exe, tmp):
    source, dest = tmp / "原机.db", tmp / "新机.db"
    with instance(exe, source, VERSION) as (_, base, _):
        api = request(base)
        bid, ids = bank(api, "迁移原题", 100)
        a, b, c, d = ids[:4]
        api(f"questions/{a}", {"note": "合成笔记", "bookmarked": True}, "PATCH")
        grade(api, a, "B")
        grade(api, a, "B")
        grade(api, b, "B")
        api(f"wrong/{b}/master", {})
        api(f"wrong/{a}/reasons", {"uid": 0, "reason_mask": 5})
        api(f"review/{a}", {"enabled": True})
        api("cards", dict(kind="pair", front="相似题", back="差异", peer=b))
        api("season/night", {"bank": bid, "wrong": [a], "flagged": [a]})
        sid = exam_id(api, bid)
        report = api(f"exam/{sid}/submit", dict(answers={str(c): "错", str(d): "7"}))
        assert report["wrong_ids"] == [c]
        eid = exam_id(api, bid)
        api(f"exam/{eid}/answer", {"question_id": a, "answer": "B"})
        with closing(sqlite3.connect(source)) as db, db:
            db.execute("UPDATE exams SET started_at=(SELECT started_at FROM exams WHERE id=?) WHERE id=?", (sid, eid))
        before = api(f"banks/{bid}")["stats"]
        ix = api("portable/index")
        assert ix["questions"][str(a)] == bid and ix["exams"][str(eid)] == bid
        params = dict(local={"v": 1, "budget": 45}, media=False, include_banks=True)
        assert api("portable/export", dict(params, local={"v": 1, "cloud": "禁止包含"}), reject=True) == 400
        export = api("portable/export", params)
        bundle = export["bundle"]
        assert export["summary"]["records"] == before["attempts"] == 5
        assert export["summary"]["exams"] == 2
    with instance(exe, dest, VERSION) as (_, base, _):
        api = request(base)
        orphan, _ = bank(api, "占位", 4)
        exam_id(api, orphan)
        payload = {"bundle": bundle}
        start = api("portable/index")
        check = api("portable/preview", payload)
        assert check["local"] == params["local"]
        assert check["stats"]["added_banks"] == 1
        assert api("portable/index") == start
        assert api("portable/preview", {"bundle": dict(bundle, body=bundle["body"]+" ")}, reject=True) == 400
        assert api("portable/preview", alter(bundle, lambda x: x.update(owner="other")), reject=True) == 409
        broken = alter(bundle, lambda x: x["history"]["records"][-1].update(ms=-99))
        assert api("portable/preview", broken, reject=True) == 400
        assert api("portable/restore", dict(payload, token="invalid"), reject=True) == 409
        assert api("portable/index") == start
        bank(api, "改变预览之后的题号分配", 3)
        assert api("portable/restore", dict(payload, token=check["token"]), reject=True) == 409
        fresh = api("portable/preview", payload)
        restored = api("portable/restore", dict(payload, token=fresh["token"]))["stats"]
        assert restored == fresh["stats"]
        target = restored["banks"][str(bid)]
        m = lambda i: restored["questions"][str(i)]
        assert target != bid and m(a) != a
        report_id, draft_id = (restored["exams"][str(i)] for i in (sid, eid))
        assert report_id != draft_id and restored["fresh_exams"] == [draft_id]
        assert restored["cards"] == restored["flags"] == 1
        assert api(f"banks/{target}")["stats"] == before
        assert api(f"exam/{report_id}")["report"]["wrong_ids"] == [m(c)]
        assert api(f"exam/{draft_id}")["answers"] == {str(m(a)): "B"}
        api(f"exam/{draft_id}/answer", {"question_id": m(a), "answer": "A"})
        assert api("season/night")["items"][0]["bank"] == target
        q = practice(api, target, "order")[0]
        assert q["note"] == "合成笔记" and q["bookmarked"]
        api(f"questions/{m(a)}", {"note": "新机修改的笔记", "bookmarked": True}, "PATCH")
        again = api("portable/preview", payload)
        duplicate = api("portable/restore", dict(payload, token=again["token"]))["stats"]
        assert duplicate["records"] == duplicate["added_banks"] == duplicate["cards"] == 0
        assert duplicate["fresh_exams"] == [] and duplicate["exams"] == restored["exams"]
    with instance(exe, dest, VERSION) as (api, _, _):
        assert api(f"banks/{target}")["stats"] == before
        assert api(f"exam/{draft_id}")["answers"] == {str(m(a)): "A"}
        assert practice(api, target, "order")[0]["note"] == "新机修改的笔记"
        with closing(sqlite3.connect(dest)) as db:
            assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            assert db.execute("SELECT count(*) FROM exams WHERE bank_id=?", (target,)).fetchone() == (2,)
            assert db.execute("SELECT count(*) FROM study_cards WHERE peer=?", (m(b),)).fetchone() == (1,)
            assert db.execute("SELECT wrong_count,length(reasons)>0 FROM wrong_questions WHERE question_id=?", (m(a),)).fetchone() == (2, 1)
        print("离线迁移通过。题号重映射、同秒双卷、错因与掌握状态、收藏、笔记、复习卡、复测、草稿、损坏回滚、冲突与重复恢复已核验。")


def browser(exe, tmp):
    with instance(exe, tmp / "浏览器导出.db", VERSION) as (src, url, _), \
         instance(exe, tmp / "浏览器导入.db", VERSION) as (dest, other, _):
        _, ids = bank(src, "文件往返", 20)
        grade(src, ids[1], "B")
        subprocess.run(["node", str(Path(__file__).with_name("portable22_edge.cjs")), url,
                        other, str(tmp/"迁移.tssbackup")], check=True, timeout=80)
        bid = next(b["id"] for b in dest("banks")["banks"] if b["name"] == "合成文件往返")
        assert dest(f"banks/{bid}")["stats"]["wrong_active"] == 1
        print("独立移动浏览器实际备份文件导出、核对及还原通过。")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-portable-") as path:
        test(Path(sys.argv[1]).resolve(), Path(path))
        if '--ui' in sys.argv:
            browser(Path(sys.argv[1]).resolve(), Path(path))
