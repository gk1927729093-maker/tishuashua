"""选择性导入回环验收。所有题目和 SQLite 数据均为临时合成内容。"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from urllib.request import Request

from admin_studio_test import xlsx
from build_version import VERSION
from study_sync_test import HTTP, request
from wrong_retry_test import instance


def verify(program, database):
    with instance(program, database, VERSION) as (_, base, _), closing(sqlite3.connect(database)) as db:
        api = request(base)

        def raw(path, data):
            req = Request(base + "/api/" + path, data, {"Content-Type": "application/octet-stream"})
            with HTTP.open(req, timeout=25) as response:
                return json.load(response)

        def counts():
            return tuple(db.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
                         for name in ("banks", "questions", "import_jobs", "study_photos", "study_media"))

        def question(qid):
            return api(f"questions/{qid}")["question"]

        header = "题型,题干,答案,解析,章节\n"
        csv = header + "判断,第一题,对,旧解析,甲\n判断,第二题,错,二,乙\n判断,第三题,对,三,甲\n"
        preview = raw("import/prepare?kind=text&name=sample.csv", csv.encode())
        assert len(preview["rows"]) == 3
        pending = dict(ticket=preview["ticket"], bank_name="选择甲章")
        before = counts()
        for invalid in ([], [1, 1], [3], None, [-1]):
            assert api("import/confirm", dict(pending, selected_indices=invalid), reject=True) in (400, 422)
        assert counts() == before
        edit = dict(index=2, row=preview["rows"][2]["row"], qtype="judge", stem="已改第三题", answer="对", chapter="甲")
        adopted = api("import/confirm", dict(pending, selected_indices=[2, 0], edits=[edit]))
        assert (adopted["inserted"], adopted["total"], adopted["preview_total"], adopted["unselected"]) == (2, 2, 3, 1)
        assert adopted["atomic_undo"] and adopted["report"]["atomic_undo"] and "undo_guard" not in adopted["report"]
        assert [q["stem"] for q in api(f"banks/{adopted['bank_id']}/questions")["items"]] == ["第一题", "已改第三题"]
        assert next(j for j in api("import/jobs")["jobs"] if j["id"] == adopted["job_id"])["atomic_undo"]
        assert api("import/confirm", pending)["expired"]
        sheet = raw("import/commit-xlsx?bank_name=sheet&selected_indices=%5B0%5D", xlsx())
        assert sheet["atomic_undo"] and sheet["inserted"] == sheet["preview_total"] == 1

        # 原材料中间夹有独立题。拆组、组内错误、编辑材料后再拆组均须拒绝。
        shared = dict(qtype="reading", chapter="阅读", passage="Yesterday it rained.",
                      options=[dict(key="A", text="Yes"), dict(key="B", text="No")], answer="A")
        independent = dict(qtype="judge", stem="独立判断", answer="对")
        first = dict(shared, stem="Did it rain?")
        last = dict(shared, stem="Was it wet?")
        rows = [first, independent, last]
        path = "import/commit-rows"
        before = counts()
        for group, indices in ((rows, [0, 1]), ([first, dict(last, answer="")], [0, 1]),
                               ([dict(first, original_group=0), dict(last, original_group=0, passage="New text.")], [0])):
            assert api(path, dict(bank_name="不可拆组", rows=group, selected_indices=indices), reject=True) == 400
        assert counts() == before
        result = api(path, dict(bank_name="完整阅读", rows=rows, selected_indices=[2, 0]))
        assert result["inserted"] == 2 and result["unselected"] == 1

        # 预览中未选的同题不能引发重复警告，同题异答和坏行仍要保留准确来源。
        rows = [dict(independent, row=7), dict(independent, row=9), dict(independent, row=11, answer="错"),
                dict(independent, row=13, answer="", original_no="4-2", location="第 3 页")]
        result = api(path, dict(bank_name="异答", rows=rows, selected_indices=[3, 2, 1]))
        assert (result["total"], result["inserted"], result["failed"]) == (3, 2, 1)
        report = result["report"]
        bad, = report["failed_rows"]
        assert (bad["index"], bad["row"], bad["original_no"], bad["location"]) == (3, 13, "4-2", "第 3 页")
        warnings = {r["row"]: "".join(r["warnings"]) for r in report["warning_rows"]}
        assert "重复" not in warnings.get(9, "") and "同题异答" in warnings[11]

        # 按原下标关联扫描页。选中坏页时，整笔事务包括照片都不能落库。
        jpeg = "data:image/jpeg;base64,/9j/2Q=="
        photo = dict(bank_name="来源页", rows=[independent, dict(independent, stem="第二道判断")],
                     pages=dict(images=[jpeg], source=[99, 1]))
        before = counts()
        assert api(path, dict(photo, selected_indices=[0]), reject=True) == 400
        assert counts() == before
        result = api(path, dict(photo, selected_indices=[1]))
        qid, = result["report"]["inserted_ids"]
        assert api(f"questions/{qid}/media?source=true")["source"] == jpeg
        assert api(f"import/undo/{result['job_id']}", {})["removed"] == 1
        assert counts()[-2:] == before[-2:]

        # 旧接口没有选择字段。新批次同时覆盖及新增时只能整批撤销，旧学习记录不受影响。
        old = api("import/commit", dict(bank_name="兼容", format="csv", content=header + "判断,旧题,对,旧解析,甲\n"))
        assert not old.get("atomic_undo")
        old_id, = old["report"]["inserted_ids"]
        api(f"questions/{old_id}", dict(note="应保留", bookmarked=True), "PATCH")
        api("practice/answer", dict(question_id=old_id, answer="错", mode="order"))
        overwrite = dict(bank_id=old["bank_id"], strategy="overwrite", format="csv", selected_indices=[2, 0],
                         content=header + "判断,旧题,对,新解析,甲\n判断,未选题,错,无,乙\n判断,新题,对,三,甲\n")
        change = api("import/commit", overwrite)
        assert (change["updated"], change["inserted"]) == (1, 1)
        assert question(old_id)["explanation"] == "新解析"
        job = change["job_id"]
        assert api(f"recovery/import/{job}", {}, reject=True) == 409
        assert not any(row["job"] == job for row in api("recovery")["versions"])
        undone = api(f"import/undo/{job}", {})
        assert (undone["restored"], undone["removed"]) == (1, 1)
        restored = question(old_id)
        assert restored["explanation"] == "旧解析" and restored["bookmarked"] and restored["note"] == "应保留"
        assert api(f"wrong?bank_id={old['bank_id']}&status=active")["total"] == 1
        retry = api("import/commit", overwrite)
        added, = retry["report"]["inserted_ids"]
        api("practice/answer", dict(question_id=added, answer="对", mode="order"))
        assert api(f"import/undo/{retry['job_id']}", {}, reject=True) == 409
        assert question(old_id)["explanation"] == "新解析" and question(added)["stem"] == "新题"
        assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-select23-") as folder:
        verify(Path(sys.argv[1]).resolve(strict=True), Path(folder) / "qa.db")
    print("选择性导入、整组校验、来源索引及原子撤销验收通过")
