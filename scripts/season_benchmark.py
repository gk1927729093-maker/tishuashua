"""用合成的大题库比较旧版与 2.0 的本机接口。测试数据不离开回环地址。"""
import argparse
import json
from pathlib import Path
from statistics import median
import tempfile
from time import perf_counter

from build_version import VERSION
from wrong_retry_test import SIZE, instance


def bench(program, version, size, repeat):
    csv = "题型,题干,答案,章节,解析\n" + "".join(
        f"判断,第 {i} 题。两个偶数之和一定是偶数。,对,第{i//50+1}章,2m + 2n = 2(m+n)。\n" for i in range(size))
    request = dict(bank_name="接口性能回归", content=csv, format="csv")
    metrics = {}
    def measure(label, call, count=repeat):
        samples = []
        for _ in range(count):
            start = perf_counter()
            raw = call()
            samples.append(1000 * (perf_counter() - start))
        metrics[label] = {"ms": round(median(samples), 2), "bytes": len(raw)}
        return json.loads(raw)
    with tempfile.TemporaryDirectory(prefix="tss-api-") as folder:
        with instance(program, Path(folder) / "test.db", version) as (api, _, get):
            data = measure("导入", lambda: get("/api/import/commit", request), 1)
            assert data["inserted"] == size and not data["failed"]
            bank = data["bank_id"]
            exam = api("exam/start", dict(bank_id=bank, duration_min=120, count=size))
            assert len(exam["questions"]) == size
            answers = {str(q["id"]): "错" for q in exam["questions"]}
            report = measure("整卷交卷", lambda: get(f"/api/exam/{exam['exam_id']}/submit", {"answers": answers}), 1)
            assert report["graded_count"] == size
            def read_wrong():
                path = f"/api/wrong?status=active&bank_id={bank}"
                return get(path if version == "0.8.3" else path+"&limit=30")
            first = measure("错题首批", read_wrong)
            assert first["total"] == size and len(first["items"]) == (size if version == "0.8.3" else min(30, size))
            req = dict(bank_id=bank, mode="order", question_ids=[q["id"] for q in exam["questions"][:20]])
            part = measure("指定20题", lambda: get("/api/practice/start", req))
            assert len(part["questions"]) == 20
            measure("学习统计", lambda: get("/api/stats"))
            measure("题库列表", lambda: get("/api/banks"))
            if version != "0.8.3":
                assert "answer" not in first["items"][0]
                seen = {q["id"] for q in first["items"]}
                for offset in range(30, size, 30):
                    batch = api(f"wrong?status=active&bank_id={bank}&limit=30&offset={offset}")
                    assert len(batch["items"]) == min(30, size-offset)
                    seen.update(q["id"] for q in batch["items"])
                assert seen == {q["id"] for q in exam["questions"]}
    return metrics


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("binary", type=Path)
    p.add_argument("--version", default=VERSION)
    p.add_argument("--size", type=int, default=SIZE)
    p.add_argument("--repeat", type=int, default=11)
    args = p.parse_args()
    print(json.dumps(bench(args.binary.resolve(), args.version, args.size, args.repeat), ensure_ascii=False))
