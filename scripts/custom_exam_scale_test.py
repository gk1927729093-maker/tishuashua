"""用合成 CSV 验证 100 个章节的筛选和组卷。计时含本机 HTTP 及 JSON，排除浏览器绘制。"""
import argparse
from collections import Counter
from contextlib import closing
from pathlib import Path
import sqlite3
from statistics import median
import subprocess
import tempfile
from time import perf_counter

from study_sync_test import request
from ui_smoke_test import instance


def section(index):
    return f"第 {index:03} 章"


def make_bank(api):
    rows = ["章节,题型,题干,选项A,选项B,选项C,选项D,答案,解析"]
    for i in range(1, 101):
        chapter = section(i)
        for j in range(1, 51):
            n = i * 1000 + 6*j
            rows.extend([
                f"{chapter},单选题,{n} 加 1 是多少？,{n+1},{n+2},{n+3},{n+4},A,加一。",
                f"{chapter},多选题,比 {n} 大的数有哪些？,{n+1},{n+2},{n-1},{n-2},AB,比较大小。",
                f"{chapter},判断题,{n} 是偶数。,,,,,对,可以被 2 整除。",
                f"{chapter},填空题,{n} 减 1 等于____。,,,,,{n-1},减一。",
            ])
    return api('import/commit', dict(bank_name="100 章测试", file_name="测试.csv",
                                    format="csv", content="\n".join(rows)))["bank_id"]


def sample(label, operation):
    times = []
    for iteration in range(10):
        start = perf_counter()
        result = operation()
        if iteration:
            times.append(1000 * (perf_counter() - start))
    print(f"{label}，预热后 9 次中位数 {median(times):.1f} ms，范围 {min(times):.1f} 至 {max(times):.1f} ms。")
    return result


def verify(api, bank, database):
    catalog = sample("统计 20,000 题", lambda: api(f"exam/catalog?bank_id={bank}"))
    groups = catalog['groups']
    counts = {'single': 40, 'multiple': 20, 'judge': 20, 'fill': 20}
    assert len(groups) == 400 and all(g['all'] == g['unanswered'] == 50 for g in groups)
    assert {g['kind'] for g in groups} == counts.keys()

    def draw(chapters=None):
        custom = dict(counts=counts, order="mixed")
        if chapters:
            custom["chapters"] = chapters
        return api("exam/start", dict(bank_id=bank, custom=custom, summary_only=True, duration_min=300))

    for label, selected in [('全库抽 100 题', None), ('跨页选两章抽 100 题', [section(1), section(100)])]:
        exam = sample(label, lambda: draw(selected))
        assert exam["total"] == 100 and not exam["questions"] and exam["duration_sec"] == 18000
        detail = sample("读取试卷", lambda: api("exam/" + str(exam['exam_id'])))
        items = detail["questions"]
        assert len(set(q["id"] for q in items)) == 100
        assert Counter(q["qtype"] for q in items) == counts
        if selected:
            assert {q["chapter"] for q in items}.issubset(selected)

    # 只修改独立测试库的开考时间，模拟离开后到期。到期前已保存的答案优先。
    test = api('exam/start', dict(bank_id=bank, duration_min=1,
               custom=dict(counts={'single': 2}, points={'single': 2.5})))
    a, b = [q["id"] for q in test["questions"]]
    prefix = 'exam/' + str(test['exam_id'])
    api(prefix+'/answer', {'question_id': a, 'answer': 'A'})
    with closing(sqlite3.connect(database)) as db, db:
        stmt = "UPDATE exams SET started_at=datetime('now','localtime','-90 seconds') WHERE id=?"
        assert db.execute(stmt, (test['exam_id'],)).rowcount == 1
    assert api(prefix)['remaining_sec'] == 0
    assert api(prefix+'/answer', {'question_id': a, 'answer': 'C'}, reject=True) == 400
    report = api(prefix+'/submit', {'answers': {str(a): 'D', str(b): 'D'}})
    assert (report['score'], report['max_score'], report['correct_count']) == (2.5, 5, 1)
    print("到期后保留原答案，按自定义分值计分通过。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('exe', type=Path)
    parser.add_argument('--ui', action='store_true')
    args = parser.parse_args()
    if not __debug__:
        parser.error("请启用 Python 断言。")
    with tempfile.TemporaryDirectory(prefix='tss-custom-scale-') as tmp:
        work = Path(tmp)
        with instance(args.exe.resolve(strict=True), work, '', 'scale') as url:
            api = request(url)
            bank = make_bank(api)
            verify(api, bank, work/'scale.db')
            if args.ui:
                script = Path(__file__).with_name('custom_exam_ui.cjs')
                subprocess.run(['node', str(script), url, str(bank), '--scale'], check=True, timeout=90)


if __name__ == "__main__":
    main()
