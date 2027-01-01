"""只在合成的临时学习空间验证隔夜复测，时钟变更通过移动测试行的日期实现。"""
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

from build_version import VERSION
from wrong_retry_test import instance


def main(exe, test_dir):
    db = test_dir / "night.db"
    with instance(exe, db, VERSION) as (api, url, _):
        csv = "题型,题干,答案,解析\n" + "".join(
            f"判断,题号 {i} 是整数。,对,验收解析 {i}\n" for i in range(1, 9))
        bank = api("import/commit", {"bank_name":"隔夜练习","content":csv,"format":"csv"})["bank_id"]
        for mode in ["before", "after"]:
            if mode == "after":
                with closing(sqlite3.connect(db)) as con:
                    assert con.execute("UPDATE night_review SET due=date('now','localtime')").rowcount == 8
                    con.commit()
            subprocess.run(["node",str(Path(__file__).with_suffix(".cjs")),url,mode,str(bank)],check=True,timeout=95)
            rows = api("season/night")["items"]
            assert len(rows) == 1, rows
            current = rows[0]
            if mode == "before":
                assert current["later"] == 8 and current["wrong"] == 6 and current["flagged"] == 4, current
                assert not current["ids"]
            else:
                assert len(current["ids"]) == 6 and current["attempted"] == 2, current
                assert current["correct"] == 1 and current["later"] == 1
                assert api(f"banks/{bank}")["stats"]["attempts"] == 10
    with instance(exe, db, VERSION) as (api, _, _):
        assert api("season/night")["items"][0] == current
    print("手机界面完成冲刺，6 错、4 存疑重合 2 道，隔夜共 8 题。首答 1 对 1 错、跳过 6 道，重启后与数据库一致。")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-night21-") as folder:
        main(Path(sys.argv[1]).resolve(), Path(folder))
