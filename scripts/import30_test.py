"""对合成试题执行预检、原文对照、修正、真实提交与撤销。只使用独立空白库和回环地址。"""
from contextlib import closing
from pathlib import Path
import os
import sqlite3
import subprocess
import sys
import tempfile
import zipfile

from ui_smoke_test import instance

if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        raise SystemExit("用法 python scripts/import30_test.py 本机调试程序")
    exe = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="tss-quality-") as folder:
        work = Path(folder)
        source = work / "合成原文.docx"
        with zipfile.ZipFile(source, "w") as z:
            z.writestr("word/document.xml",
                       '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                       '<w:body><w:p/>' + "".join(
                           f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>" for text in [
                               "第1题 （判断）合成判断甲。", "答案：对",
                               "第3题 （判断）合成判断乙。", "答案：错", "解析：正确答案是对。"
                           ]) + "</w:body></w:document>")
        with instance(exe, work, "", "quality") as base:
            subprocess.run(["node", str(Path(__file__).with_name("import30_ui.cjs")), base, str(source)],
                           check=True, env={**os.environ, "NO_PROXY": "localhost,127.0.0.1"})
        with closing(sqlite3.connect(work / "quality.db")) as db:
            assert db.execute("PRAGMA quick_check").fetchone()[0] == "ok"
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            assert not db.execute("SELECT id FROM questions WHERE stem LIKE '质检合成%'").fetchall()
            assert not db.execute("SELECT id FROM questions WHERE stem LIKE '合成判断%'").fetchall()
            print("通过撤销后题目无残留和外键完整性检查。")
