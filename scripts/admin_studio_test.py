"""测试在线题库工作台。仅使用回环服务、临时 SQLite 和内存生成的示例，不访问正式账号。
python -B -X utf8 scripts/admin_studio_test.py <服务程序> [--ui]
"""
import base64
from contextlib import closing
from copy import deepcopy
import io
import json
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import zipfile

from admin_web_test import Web, request, service


def archive(files, main, parts):
    # OOXML 从包根关系定位主文档。缺少这个文件时，Excel 读取器无法识别工作簿。
    files["_rels/.rels"] = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        f'Target="{main}"/></Relationships>')
    files["[Content_Types].xml"] = (
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        + "".join(f'<Override PartName="/{name}" ContentType="application/vnd.openxmlformats-officedocument.{kind}+xml"/>'
                  for name, kind in parts.items())
        + "</Types>")
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as z:
        for name, value in files.items():
            z.writestr(name, value.encode("utf-8"))
    return data.getvalue()


def docx():
    lines = ["1. 世界上最大的海洋是？", "A. 大西洋", "B. 太平洋", "答案：B"]
    return archive({"word/document.xml":
                    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
                    + "".join(f"<w:p><w:r><w:t>{line}</w:t></w:r></w:p>" for line in lines)
                    + "</w:body></w:document>"}, "word/document.xml",
                   {"word/document.xml": "wordprocessingml.document.main"})


def xlsx():
    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    rows = []
    for i, values in enumerate([["题型", "题干", "答案"], ["判断", "栈是后进先出。", "对"]], 1):
        cells = "".join(f'<c r="{k}{i}" t="inlineStr"><is><t>{v}</t></is></c>'
                        for k, v in zip("ABC", values))
        rows.append(f'<row r="{i}">{cells}</row>')
    return archive({
        "xl/workbook.xml": f'<workbook xmlns="{ns}" xmlns:r="{rel}"><sheets><sheet name="试题" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'<Relationship Type="{rel}/worksheet" Target="worksheets/sheet1.xml" Id="rId1"/></Relationships>',
        "xl/worksheets/sheet1.xml": f'<worksheet xmlns="{ns}"><sheetData>{"".join(rows)}</sheetData></worksheet>'},
        "xl/workbook.xml", {"xl/workbook.xml": "spreadsheetml.sheet.main",
                            "xl/worksheets/sheet1.xml": "spreadsheetml.worksheet"})


def file(kind, data):
    return {"kind": kind, "content": base64.b64encode(data).decode("ascii")}


def version(row):
    return {"id": row["id"], "version": row["version"]}


def studio(exe, folder):
    with service(exe, folder) as (port, db, owner, _):
        web = Web(port)
        web.call("studio", status=401)
        web.call("login", owner)
        web.call("studio", status=403, extra={"X-CSRF-Token": ""})
        assert not web.call("studio")["drafts"]
        code = web.call("issue", {"hours": 24, "count": 1})["items"][0]["code"]
        moderator = {"username": "审核同学", "password": secrets.token_hex(8)}
        member = request(port, "register", body={**moderator, "invite": code, "platform": "Android"})
        bearer = member["token"]
        uid = member["account_id"]
        password = owner["password"]
        web.call("member-action", {"id": uid, "role": "user", "op": "promote", "password": password})
        other = Web(port)
        other.call("login", moderator)
        for op in ("studio", "studio-import", "studio-save", "studio-bank", "studio-history", "studio-publish", "studio-revert", "studio-withdraw"):
            other.call(op, status=403)
        call = web.call
        foreign = request(port, "banks", bearer, {"name": "他人的私有库", "questions": [{"qtype": "judge", "stem": "样题", "answer": "对"}]})
        assert call("studio")["banks"] == []
        call("studio-bank", {"id": foreign["id"], "revision": 1}, 404)
        print("工作台仅限站主，会话和 CSRF 校验、生效权限及他人私有库隔离通过。", flush=True)

        for kind, content, answer in (("docx", docx(), "B"), ("xlsx", xlsx(), "对"),
                                      ("csv", "题型,题干,答案\n判断,二加二等于四,对".encode(), "对")):
            try:
                result = call("studio-import", file(kind, content))
            except AssertionError as error:
                raise AssertionError(f"工作台未能导入 {kind.upper()} 测试样本") from error
            assert result["report"]["errors"] == 0 and result["sheet"]["questions"][0]["answer"] == answer, kind
        call("studio-import", file("docx", b"broken"), 400)
        call("studio-import", file("xlsx", b"broken"), 400)
        call("studio-import", file("csv", b"\xff\xff"), 400)
        call("studio-import", {"kind": "exe", "content": "AA=="}, 400)
        call("studio-import", {"kind": "paste", "content": ""}, 400)
        pasted = call("studio-import", {"kind": "paste", "content": "1. 栈的特点是后进先出。\n答案：对"})
        assert pasted["sheet"]["questions"][0]["qtype"] == "judge"
        en = "题型,材料,题干,选项A,选项B,答案,章节\n阅读理解,A small boat.,What's small?,A boat,A car,A,第一课\n阅读理解,,What's missing?,Boat,Car,B,第一课"
        English = call("studio-import", file("csv", en.encode()))["sheet"]
        assert len(English["questions"]) == 2
        assert all(q["passage"] == "A small boat." for q in English["questions"])
        damaged = "题型,题干,答案\n判断,例题一,对\n判断,例题一,对\n判断,缺少答案,\n判断,例题一,错"
        checks = call("studio-import", file("csv", damaged.encode()))
        assert len(checks["sheet"]["questions"]) == 4
        assert checks["report"]["duplicates"] == 1 and checks["report"]["errors"] == 2, checks["report"]
        bad = call("studio-save", {"name": "待修订", "sheet": checks["sheet"]})
        call("studio-publish", {**version(bad), "password": password}, 400)
        assert not call("studio")["banks"]
        print("DOCX、XLSX、CSV、粘贴文字、共用阅读原文、坏文件拒绝、重复与缺答检查通过。", flush=True)

        data = {"name": "初版模拟题库", "description": "测试", "sheet": English}
        initial = call("studio-save", data)
        call("studio-save", {**data, "id": initial["id"], "version": 9999}, 409)
        assert not request(port, "public", bearer)["banks"]
        call("studio-publish", {**version(initial), "password": secrets.token_hex(10)}, 400)
        live = call("studio-publish", {**version(initial), "password": password, "acknowledge": True})
        bank = {"id": live["bank"], "revision": live["revision"]}
        original = call("studio-bank", bank)
        before = original["sheet"]
        assert before["questions"][1]["passage"] == "A small boat."
        assert len(set(before["slots"])) == 2
        assert request(port, "public", bearer)["banks"][0]["id"] == bank["id"]
        call("studio-publish", {**version(initial), "password": password, "acknowledge": True}, 409)
        opened = call("studio-open", version(live))
        revised = {k: opened[k] for k in ("id", "version", "bank", "revision", "name", "sheet")}
        revised["sheet"]["slots"] = [before["slots"][1], None]
        revised["sheet"]["questions"] = [deepcopy(before["questions"][1]), {"qtype": "judge", "stem": "新题", "answer": "对"}]
        revised["sheet"]["questions"][0]["answer"] = "A"
        saved = call("studio-save", revised)
        assert call("studio-bank", bank)["sheet"] == before
        second = call("studio-publish", {**version(saved), "password": password, "acknowledge": True})
        assert second["bank"] == bank["id"] and second["revision"] == bank["revision"] + 1
        assert second["slots"][0] == before["slots"][1]
        assert second["slots"][1] not in before["slots"]
        call("studio-bank", bank, 409)
        current = {"id": live["bank"], "revision": second["revision"]}
        previous = {**current, "previous": bank["revision"]}
        assert call("studio-history", current)["items"][0]["revision"] == bank["revision"]
        assert call("studio-revision", previous)["sheet"] == before
        restored = call("studio-revert", {**previous, "password": password})
        assert restored["published"] and restored["revision"] == second["revision"] + 1
        final = {"id": bank["id"], "revision": restored["revision"]}
        assert call("studio-bank", final)["sheet"] == before
        call("studio-withdraw", {**final, "password": password})
        assert not request(port, "public", bearer)["banks"]
        assert not call("studio")["banks"][0]["published"]
        print("草稿隔离、发布、旧版冲突、跨版题目身份、新版本恢复与撤下保留通过。", flush=True)

        call("studio-trash", version(bad))
        call("studio-open", version(bad), 404)
        trashed = next(row for row in call("studio")["drafts"] if row["id"] == bad["id"])
        call("studio-restore", version(trashed))
        recovered = next(row for row in call("studio")["drafts"] if row["id"] == bad["id"])
        assert not recovered["removed"] and call("studio-open", version(recovered))["report"]["errors"] == 2
        call("studio-trash", version(recovered))
        trashed = next(row for row in call("studio")["drafts"] if row["id"] == bad["id"])
        call("studio-purge", {**version(trashed), "password": password})
        assert all(row["id"] != bad["id"] for row in call("studio")["drafts"])
        with closing(sqlite3.connect(db)) as sql:
            assert sql.execute("PRAGMA quick_check").fetchone() == ("ok",)
            assert not sql.execute("PRAGMA foreign_key_check").fetchone()
            history = sql.execute("SELECT summary FROM web_audit").fetchall()
            assert all(password not in row[0] and "A small boat." not in row[0] for row in history)
        print("回收站、恢复、永久清理与操作日志无题目内容通过。", flush=True)


def ui(exe, folder):
    with service(exe, folder) as (port, db, owner, _):
        manifest = {"base": f"http://127.0.0.1:{port}/admin/", "owner": owner,
                    "workbook": file("xlsx", xlsx())["content"]}
        subprocess.run(["node", str(Path(__file__).with_name("admin_studio_ui_test.cjs").resolve())], cwd=folder,
                       input=json.dumps(manifest).encode(), check=True, timeout=240)


if __name__ == "__main__":
    executable = str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-studio-") as root:
        studio(executable, Path(root))
    if "--ui" in sys.argv:
        with tempfile.TemporaryDirectory(prefix="tss-studio-ui-") as root:
            ui(executable, Path(root))
