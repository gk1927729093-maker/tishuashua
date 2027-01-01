"""用独立 SQLite 合成 1 万题、10 万条答题事件。测试时间为本机调试版耗时。"""
from contextlib import closing
from pathlib import Path
import sqlite3
import statistics
import sys
import tempfile
import time

from build_version import VERSION
from wrong_retry_test import instance


def measure(api, path):
    samples = []
    for _ in range(4):
        t = time.perf_counter()
        result = api(path)
        samples.append((time.perf_counter() - t) * 1000)
    print(f"{path} 首次 {samples[0]:.0f} ms，后 3 次中位 {statistics.median(samples[1:]):.0f} ms")
    return result


def run(program, database):
    with instance(program, database, VERSION) as (api, _, _), closing(sqlite3.connect(database)) as db:
        bank = api("banks", {"name": "合成规模测试"})["id"]
        with db:
            db.execute("""WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<10000)
                INSERT INTO questions(bank_id,qtype,stem,options,answer,sort_index,fingerprint,created_at)
                SELECT ?,'single','题目 '||x,'[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]',
                'A',x,'q'||x,datetime('now','localtime') FROM seq""", [bank])
            db.execute("""WITH RECURSIVE rounds(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rounds WHERE n<10)
                INSERT INTO answer_records(question_id,bank_id,user_answer,is_correct,answered_at,omitted,time_ms,mode)
                SELECT q.id,q.bank_id,CASE WHEN n=10 THEN '' WHEN n<3 AND q.sort_index%5=0 THEN 'B' ELSE 'A' END,
                  (n<10 AND (n>=3 OR q.sort_index%5<>0)),datetime('now','localtime','-'||(11-n)||' days'),
                  n=10,7000,'order' FROM rounds CROSS JOIN questions q WHERE q.bank_id=?""", [bank])
            db.execute("""INSERT INTO answer_context(record,uid,qid,reference)
                SELECT id,0,question_id,'A' FROM answer_records WHERE bank_id=? AND omitted=0""", [bank])
        full = measure(api, "season/insights")
        assert full["first"] == {"total":10000,"correct":8000}
        assert full["repeat"] == {"total":80000,"correct":78000}
        assert len(full["traps"]) == 20 and all(t["key"]=="B" and t["times"]==2 for t in full["traps"])
        light = measure(api, "season/insights?traps_only=true")
        assert light == {"traps":full["traps"]}
        queue = measure(api, f"banks/{bank}/queue")
        assert len(queue["done"]) == len(queue["units"]) == 10000 and not queue["today"]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-coach-") as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp) / "records.db")
