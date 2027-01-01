"""用临时数据库测量题库识别与确认写入，除 Python 标准库外只使用同目录脚本。

用法和计时口径见 README.md。只向本机启动的进程发送数据，退出时清理临时数据库。
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import sqlite3
import tempfile
from http.client import HTTPConnection
from pathlib import Path
from statistics import median
from time import perf_counter_ns
from urllib.parse import urlencode, urlsplit

from ui_smoke_test import instance
from verify_history import compare_rows, read_reference


def request(conn, action, body, **query):
    if isinstance(body, bytes):
        kind = "application/octet-stream"
    else:
        kind = "application/json"
        body = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
    url = "/api/import/" + action + ("?" + urlencode(query) if query else "")
    conn.request("POST", url, body=body, headers={"Content-Type": kind})
    res = conn.getresponse()
    data = res.read()
    if res.status != 200:
        raise RuntimeError(f"{action} 失败，HTTP {res.status}")
    return json.loads(data)


def fields(row):
    return row["qtype"], row["stem"], [(o["key"], o["text"]) for o in row["options"]], row["answer"], row["chapter"]


def compare_db(path, bank_id, expected):
    conn = sqlite3.connect(path)
    try:
        items = conn.execute("SELECT qtype,stem,options,answer,chapter FROM questions WHERE bank_id=? ORDER BY sort_index,id",
                             [bank_id])
        actual = [(t, stem, [(o["key"], o["text"]) for o in json.loads(opt)], a, ch) for t, stem, opt, a, ch in items]
        if actual != expected or conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("写入题目与原文不匹配，或数据库完整性检查未通过")
    finally:
        conn.close()


def make_csv(rows):
    data = io.StringIO(newline="")
    writer = csv.writer(data)
    writer.writerow(["题型", "题干", "选项A", "选项B", "选项C", "选项D", "答案", "章节"])
    names = {"single":"单选题","multiple":"多选题","fill":"填空题","judge":"判断题"}
    for typ, stem, opts, answer, ch in rows:
        if len(opts) > 4 or any(k != "ABCD"[n] for n, (k, _) in enumerate(opts)):
            raise ValueError("该脚本只适用于这份至多四个连续选项的分章题库")
        cells = [names[typ], stem, *(text for _, text in opts), *([""] * (4-len(opts))), answer, ch]
        if any(s.lstrip().startswith(("=", "+", "-", "@")) for s in cells):
            raise ValueError("含公式样式的字段，请先检查原文")
        writer.writerow(cells)
    return data.getvalue().encode("utf-8-sig")


def measure(exe, role, data, name, rows, repeats, original=None):
    is_old, word = role == "baseline", role == "word"
    elapsed = []
    with tempfile.TemporaryDirectory(prefix="tss-benchmark-") as temp:
        wd = Path(temp)
        with instance(exe, wd, "", role) as base:
            client = HTTPConnection(urlsplit(base).netloc, timeout=60)
            try:
                if is_old:
                    old = request(client, "extract", original, name=name)["rule_preview"]
                    print(f"旧版原始 Word 可导入 {old['importable']} 题")
                for i in range(repeats + 1):
                    bank = f"基准测试{i}"
                    start = perf_counter_ns()
                    if is_old:
                        payload = {"content":data.decode("utf-8-sig"),"format":"csv","file_name":"history.csv"}
                        p = request(client, "preview", payload)
                    else:
                        p = request(client, "prepare", data, kind="docx" if word else "text", name=name if word else "history.csv")
                    pivot = perf_counter_ns()
                    if is_old:
                        result = request(client, "commit", {**payload, "bank_name":bank,"strategy":"skip"})
                    else:
                        result = request(client, "confirm", {"bank_name":bank,"ticket":p["ticket"],"edits":[],"strategy":"skip"})
                    end = perf_counter_ns()
                    if p["importable"] != len(rows) or result["inserted"] != len(rows) or result["failed"] or result["skipped"]:
                        raise ValueError(f"{role} 预检或写入数不匹配")
                    if i == 0:
                        if [fields(r) for r in p["rows"]] != rows:
                            raise ValueError("预检字段与原文不匹配")
                        compare_db(wd / (role+".db"), result["bank_id"], rows)
                    else:
                        elapsed.append(((pivot-start)/1e6, (end-pivot)/1e6, (end-start)/1e6))
            finally:
                client.close()
    return dict(zip(("pre", "write", "total"),(round(median(col), 2) for col in zip(*elapsed))))


def main():
    ap = argparse.ArgumentParser(description="隔离测量 1,834 道历史题的预检和入库耗时")
    ap.add_argument("exe", type=Path)
    ap.add_argument("docx", type=Path)
    ap.add_argument("--baseline", type=Path, help="可选的旧版本机服务可执行文件")
    ap.add_argument("--repeats", type=int, default=9)
    ap.add_argument("--export", type=Path, help="可选的 CSV 新路径，拒绝覆盖已有文件")
    args = ap.parse_args()
    if args.repeats < 1:
        ap.error("请指定至少一次测量")
    exe = args.exe.resolve(strict=True)
    blob, name = args.docx.read_bytes(), args.docx.name
    reference = read_reference(args.docx)
    with tempfile.TemporaryDirectory(prefix="tss-reference-") as temp:
        with instance(exe, Path(temp), "", "source") as base:
            conn = HTTPConnection(urlsplit(base).netloc, timeout=60)
            try:
                for action in ["extract", "prepare"]:
                    res = request(conn, action, blob, kind="docx", name=name)
                    preview = res.get("rule_preview", res)
                    differences, _ = compare_rows(reference, preview["rows"])
                    if differences:
                        raise ValueError(f"{action} 与原文有差异，{dict(differences)}")
            finally:
                conn.close()
    rows = [fields(r) for r in preview["rows"]]
    normalized = make_csv(rows)
    print(f"两个入口与独立 Word 解析结果均一致，共 {len(rows)} 题。")
    results = {}
    if args.baseline:
        results["before"] = measure(args.baseline.resolve(strict=True), "baseline", normalized, name, rows, args.repeats, blob)
    results["word"] = measure(exe, "word", blob, name, rows, args.repeats)
    results["csv"] = measure(exe, "csv", normalized, name, rows, args.repeats)
    print(f"每组预热一次，测量 {args.repeats} 次，各阶段中位数以毫秒计。")
    print(json.dumps(results, ensure_ascii=False))
    if args.export:
        with args.export.open("xb") as output:
            output.write(normalized)


if __name__ == "__main__":
    main()
