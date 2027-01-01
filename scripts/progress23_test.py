"""真实预检进度、竞态取消和章节导入。仅向合成的本机回环实例发请求。"""
import concurrent.futures
import http.client
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.parse

from build_version import VERSION
from wrong_retry_test import instance


def csv(n):
    rows = ["题号,题型,题干,答案,章节,解析"]
    for i in range(n):
        rows.append(f"{i+101},判断,第{i+1}道合成判断题,对,分章{i//100+1:02d},本地演示题{i+1}")
    return "\n".join(rows).encode()


def post(base, name, body):
    port = urllib.parse.urlsplit(base).port
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=40)
    try:
        conn.request("POST", f"/api/import/prepare?kind=text&name=demo.csv&progress={name}",
                     body, {"Content-Type": "application/octet-stream", "X-TSS-Profile":"0"})
        with conn.getresponse() as result:
            return result.status, json.loads(result.read())
    finally:
        conn.close()


def verify(exe, temp):
    with instance(exe, temp / "progress.db", VERSION) as (api, url, _):
        before = api("import/jobs")["jobs"]
        body = csv(1834)
        early = secrets.token_hex(16)
        assert api(f"import/progress/{early}/cancel", {})["cancelled"]
        status, result = post(url, early, body)
        assert status == 400 and "已取消" in result["error"], result
        long_file = csv(25000)
        job = secrets.token_hex(16)
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            job_path = "import/progress/"+job
            pending = pool.submit(post, url, job, long_file)
            while not pending.done():
                state = api(job_path)
                if state.get("samples"):
                    assert len(state["samples"])<=6 and state["parsed"]>=len(state["samples"])
                    assert "合成判断题" in state["samples"][-1]["stem"]
                    assert api(job_path + "/cancel", {})["cancelled"]
                    break
                time.sleep(.004)
            status, result = pending.result()
            assert status == 400 and "已取消" in result["error"], status
            assert api(job_path) == {"cancelled": True}
        job = secrets.token_hex(16)
        start = time.perf_counter()
        status, result = post(url, job, body)
        cost = time.perf_counter()-start
        assert status == 200 and result["importable"] == 1834
        first = result["rows"][0]
        assert first["original_no"] == "101" and "2" in first["location"], first
        assert api("import/progress/"+job+"/cancel", {})["cancelled"]
        assert api("import/confirm", {"ticket": result["ticket"], "bank_name": "不得创建"})["expired"]
        assert before == api("import/jobs")["jobs"]
        print(f"合成 1834 题预检 {round(cost*1000)} ms。上传前、预览中、收到完整结果后取消均无写入，票据清理通过。")
        if "--ui" in sys.argv:
            (temp / "模拟卷.csv").write_bytes(body)
            (temp / "取消.csv").write_bytes(long_file)
            subprocess.run(["node", str(Path(__file__).with_suffix(".cjs")),url, str(temp), *sys.argv[3:]],
                           check=True, timeout=120)
            new = [r for r in api("import/jobs")["jobs"] if r not in before]
            assert len(new) == 1
            bid = new[0]["bank_id"]
            actual = api("practice/start", dict(bank_id=bid, mode="order", count=0))["questions"]
            assert len(actual) == 100
            assert [r["stem"] for r in actual] == [f"第{i}道合成判断题" for i in range(101,201)]
            print("移动端预览 1834 题，只勾选第二章导入 100 题，按原题序逐题验收通过。")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-live-import-") as temp:
        verify(Path(sys.argv[1]).resolve(), Path(temp))
