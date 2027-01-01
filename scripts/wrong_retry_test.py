"""只用已归档的 Windows 预览程序、临时 SQLite 和合成题。用 --ui 附加浏览器回归。"""
import argparse
import csv
import hashlib
import http.client
import io
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import zipfile
from contextlib import closing, contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKS = {
    "0.8.1": ("受邀用户版", "f95c3a3f514a7d2ee18cf9b2c0e4bb98a02f4ade474b76ff34f4c39d65133fd5"),
    "0.8.2": ("本机体验包", "f59b1f3ea191dabd6306ca6f4b875fed232847c432b99803206703d3e10fce26"),
}
SIZE = 1834
RIGHT = ("A", "A,C", "对", "7")
WRONG = ("B", "B", "错", "9")


def unpack(folder, version):
    label, expected = PACKS[version]
    archive = ROOT.parent / f"题刷刷-v{version}-{label}.zip"
    with zipfile.ZipFile(archive) as z:
        name, = [p for p in z.namelist() if p.endswith(f"Windows预览-v{version}.exe")]
        exe = z.read(name)
        assert hashlib.sha256(exe).hexdigest() == expected
        apk, = [p for p in z.namelist() if p.endswith(f"题刷刷-v{version}.apk")]
        with zipfile.ZipFile(io.BytesIO(z.read(apk))) as a:
            lib = a.read("lib/arm64-v8a/libtishuashua.so")
    path = folder / f"test-{version}.exe"
    path.write_bytes(exe)
    print(version, "EXE SHA-256", expected)
    return path, lib


@contextmanager
def instance(program, db, version):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP") if k in os.environ}
    env.update(TISHUA_HOST="127.0.0.1", PORT=str(port), TISHUA_DB=str(db),
               LOCALAPPDATA=str(db.parent), NO_PROXY="127.0.0.1", HTTPS_PROXY="http://127.0.0.1:1",
               HTTP_PROXY="http://127.0.0.1:1")
    proc = subprocess.Popen([str(program)], env=env, cwd=db.parent, stdout=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=30)

    def once(path, body=None, method=None):
        assert proc.poll() is None
        client.request(method or ("GET" if body is None else "POST"), path,
                       None if body is None else json.dumps(body, ensure_ascii=False).encode(),
                       {"Content-Type": "application/json"})
        res = client.getresponse()
        data = res.read()
        assert res.status == 200, (path, res.status, data[:240])
        return data

    def get(path, body=None, method=None):
        try:
            return once(path, body, method)
        except ConnectionError:
            # 断开的长连接只重试只读请求，避免重复提交答案。
            if body is not None or method is not None:
                raise
            client.close()
            return once(path)
        finally:
            # 两个操作只取路径参数。保留与 App 一致的 {} 请求体，但不复用可能已被关闭的连接。
            if path.startswith("/api/wrong/") and path.endswith(("/master", "/reset")):
                client.close()

    def api(path, body=None, method=None):
        return json.loads(get("/api/" + path, body, method))

    try:
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError("临时进程启动失败")
            if db.exists():
                try:
                    assert get("/api/health").decode() == "tishuashua-" + version
                    break
                except ConnectionRefusedError:
                    client.close()
            time.sleep(.05)
        else:
            raise TimeoutError("临时实例没有就绪")
        yield api, f"http://127.0.0.1:{port}", get
    finally:
        client.close()
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=10)


def bank(api, label, n=SIZE, inverted=False):
    content = io.StringIO()
    writer = csv.writer(content, lineterminator="\n")
    writer.writerow(("题型", "题干", "选项A", "选项B", "选项C", "选项D", "答案"))
    for i in range(n):
        k = i % 4
        stem = f"合成{label}第{i+1}题，" + ("哪个数字是偶数？", "哪些数字是偶数？", "2 是偶数。", "3 加 4 等于____。")[k]
        choices = [2, 3, 5, 7] if k == 0 else [2, 3, 4, 7] if k == 1 else [""] * 4
        key = ("B", "B,D", "错", "9")[k] if inverted else RIGHT[k]
        writer.writerow([("单选", "多选", "判断", "填空")[k], stem, *choices, key])
    result = api("import/commit", {"bank_name": "合成" + label, "format": "csv", "content": content.getvalue()})
    assert result["inserted"] == n and result["failed"] == result["skipped"] == 0
    bid = result["bank_id"]
    items = practice(api, bid, "order")
    assert len(items) == n
    assert all(q["stem"].startswith(f"合成{label}第{i+1}题") for i, q in enumerate(items))
    return bid, [q["id"] for q in items]


def practice(api, bid, mode):
    return api("practice/start", {"bank_id": bid, "mode": mode})["questions"]


def grade(api, qid, text, mode="order"):
    return api("practice/answer", {"question_id": qid, "answer": text, "mode": mode})


def check(api, db, bid, name, total, done, attempts, correct, active, mastered=0, blanks=0):
    stats = api(f"banks/{bid}")["stats"]
    pct = int(correct * 1000 / attempts + .5) / 10 if attempts else 0
    assert stats == dict(total=total, done=done, attempts=attempts, accuracy=pct,
                         wrong_active=active, wrong_mastered=mastered), (name, stats)
    meta = next(b for b in api("banks")["banks"] if b["id"] == bid)
    assert (meta["done_count"], meta["wrong_active"], meta["accuracy"]) == (done, active, pct)
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
        record = con.execute("""SELECT count(distinct question_id),count(*),coalesce(sum(is_correct),0),
            coalesce(sum(user_answer=''),0) FROM answer_records WHERE bank_id=?""", [bid]).fetchone()
        assert record == (done, attempts, correct, blanks), (name, record)
        stored = dict(con.execute("SELECT status,count(*) FROM wrong_questions WHERE bank_id=? GROUP BY status", [bid]))
        assert (stored.get("active", 0), stored.get("mastered", 0)) == (active, mastered)
    assert len(practice(api, bid, "unanswered")) == total - done
    wrong = {q["id"] for q in practice(api, bid, "wrong")}
    listing = api(f"wrong?bank_id={bid}&status=active")
    assert len(wrong) == listing["total"] == active
    assert wrong == {q["id"] for q in listing["items"]}
    print(f"{name} | 已做 {done} 未做 {total-done} | 累计对 {correct}/{attempts} ({pct}%) "
          f"| 空答记录 {blanks} | 未掌握 {active} 已掌握 {mastered}", flush=True)
    return wrong


def snapshot(db, path):
    with closing(sqlite3.connect(db)) as src, closing(sqlite3.connect(path)) as dest:
        src.backup(dest)


def first_round(api, db):
    bid, ids = bank(api, "练习")
    missed = {qid for i, qid in enumerate(ids) if i % 40 < 4}
    assert len(missed) == 184
    assert len(practice(api, bid, "memorize")) == SIZE
    check(api, db, bid, "开练、背题", SIZE, 0, 0, 0, 0)
    for i, qid in enumerate(ids):
        ok = qid not in missed
        result = grade(api, qid, (RIGHT if ok else WRONG)[i % 4])
        assert result["is_correct"] == ok and result["correct_answer"] == RIGHT[i % 4]
        if i == 99:
            assert check(api, db, bid, "部分提交", SIZE, 100, 100, 88, 12) == missed.intersection(ids[:100])
    assert check(api, db, bid, "整库刷完", SIZE, SIZE, SIZE, 1650, 184) == missed
    return bid, ids, missed


def retry(api, db, bid, ids, missed):
    answers = {qid: RIGHT[i % 4] for i, qid in enumerate(ids)}
    for streak in range(1, 4):
        batch = practice(api, bid, "wrong")
        assert len(batch) == len(missed) and {q["id"] for q in batch} == missed
        for q in batch:
            result = grade(api, q["id"], answers[q["id"]], "wrong")
            assert result["is_correct"] and result["correct_streak"] == streak
            assert result["wrong_count"] == 1 and result["mastered_now"] == (streak == 3)
        check(api, db, bid, f"第{streak}次全对", SIZE, SIZE, SIZE+184*streak,
              1650+184*streak, 184 if streak < 3 else 0, 184 if streak == 3 else 0)
    result = grade(api, ids[0], "B")
    assert (result["wrong_count"], result["correct_streak"], result["wrong_status"]) == (2, 0, "active")
    api(f"wrong/{ids[0]}/master", {})
    assert not practice(api, bid, "wrong")
    api(f"wrong/{ids[0]}/reset", {})
    assert check(api, db, bid, "再错、手动掌握和激活", SIZE, SIZE, 2387, 2202, 1, 183) == {ids[0]}


def exam_id(api, bid):
    return api("exam/start", dict(bank_id=bid, count=0, duration_min=30, summary_only=True))["exam_id"]


def blank_exam(api, db):
    bid, ids = bank(api, "白卷")
    eid = exam_id(api, bid)
    report = api(f"exam/{eid}/submit", {})
    assert report["total"] == SIZE and report["score"] == report["correct_count"] == 0
    assert set(report["wrong_ids"]) == set(ids)
    assert all(q["user_answer"] == "" for q in report["wrong_list"])
    check(api, db, bid, "全库交白卷", SIZE, SIZE, SIZE, 0, SIZE, blanks=SIZE)
    return bid, eid


def exam_controls(api, db):
    for expired in [False, True]:
        bid, ids = bank(api, "超时" if expired else "部分答卷", 100)
        eid = exam_id(api, bid)
        for i, qid in enumerate(ids[:20]):
            api(f"exam/{eid}/answer", dict(question_id=qid, answer=(RIGHT if i < 16 else WRONG)[i % 4]))
        attempt = next(e for e in api("exams")["ongoing"] if e["id"] == eid)
        assert attempt["answered"] == 20 and attempt["total"] == 100
        check(api, db, bid, "考中已存20题，尚未交卷", 100, 0, 0, 0, 0)
        if expired:
            # 只调整此临时数据库里这份卷的开考时间，不调整系统时钟。
            with closing(sqlite3.connect(db)) as con, con:
                con.execute("UPDATE exams SET started_at=datetime('now','localtime','-1 hour') WHERE id=?", [eid])
            assert api(f"exam/{eid}")["remaining_sec"] == 0
        extra = {str(qid): RIGHT[i % 4] for i, qid in enumerate(ids) if i >= 20}
        report = api(f"exam/{eid}/submit", {"answers": extra})
        right = 16 if expired else 96
        assert report["score"] == right and len(report["wrong_ids"]) == 100 - right
        check(api, db, bid, "超时补交" if expired else "按时补交", 100, 100, 100, right,
              100-right, blanks=80 if expired else 0)

    bid, ids = bank(api, "对照")
    for i, qid in enumerate(ids):
        assert grade(api, qid, RIGHT[i % 4])["is_correct"]
    check(api, db, bid, "整库普通练习全对", SIZE, SIZE, SIZE, SIZE, 0)
    eid = exam_id(api, bid)
    assert api(f"exam/{eid}/submit", {})["score"] == 0
    check(api, db, bid, "同库再交白卷", SIZE, SIZE, 2*SIZE, SIZE, SIZE, blanks=SIZE)
    for i, qid in enumerate(ids):
        assert grade(api, qid, RIGHT[i % 4], "wrong")["correct_streak"] == 1
    check(api, db, bid, "白卷后全库重练全对1次", SIZE, SIZE, 3*SIZE, 2*SIZE, SIZE, blanks=SIZE)
    old_report = api(f"exam/{eid}")["report"]
    assert old_report["score"] == 0 and len(old_report["wrong_ids"]) == SIZE

    # 留空能否撤销已掌握、打断原有连对？用一组新题单独验证。
    bid, ids = bank(api, "历史状态", 4)
    for i, streak in enumerate((3, 2, 1)):
        grade(api, ids[i], WRONG[i])
        for _ in range(streak):
            grade(api, ids[i], RIGHT[i], "wrong")
    check(api, db, bid, "交卷前分别连对3、2、1次，另有1道新题", 4, 3, 9, 6, 2, 1)
    eid = exam_id(api, bid)
    api(f"exam/{eid}/submit", {})
    check(api, db, bid, "四题全部漏答交卷", 4, 4, 13, 6, 4, blanks=4)
    cards = api(f"wrong?bank_id={bid}")["items"]
    assert all(q["correct_streak"] == 0 for q in cards)
    assert sorted(q["wrong_count"] for q in cards) == [1, 2, 2, 2]

    # 分类边界依次为清空、少选、空白、只填一空、只含占位符、完整正确、完整错误。
    content = """题型,题干,选项A,选项B,选项C,答案
单选,合成边界1,甲,乙,丙,A
多选,合成边界2,甲,乙,丙,AC
判断,合成边界3,,,,对
填空,合成边界4,,,,甲;乙
填空,合成边界5,,,,甲;乙
填空,合成边界6,,,,甲;乙
填空,合成边界7,,,,甲;乙"""
    bid = api("import/commit", dict(bank_name="合成边界", format="csv", content=content))["bank_id"]
    ids = [q["id"] for q in practice(api, bid, "order")]
    assert len(ids) == 7
    eid = exam_id(api, bid)
    api(f"exam/{eid}/answer", dict(question_id=ids[0], answer="A"))
    for qid, text in zip(ids, ["", "A", "  ", "甲;", ";", "甲;乙", "甲;丙"]):
        api(f"exam/{eid}/answer", dict(question_id=qid, answer=text))
    ongoing = next(e for e in api("exams")["ongoing"] if e["id"] == eid)
    assert ongoing["answered"] == 3
    report = api(f"exam/{eid}/submit", {})
    assert set(report["wrong_ids"]) == set(ids) - {ids[5]}
    check(api, db, bid, "交卷前显示已答3/7，交卷后", 7, 7, 7, 1, 6, blanks=2)


def key_controls(api, db):
    # 故意给四种题型填入格式合法、内容错误的标准答案，与正常库做对照。
    bid, ids = bank(api, "错误答案对照", 40, inverted=True)
    for i, qid in enumerate(ids):
        assert not grade(api, qid, RIGHT[i % 4])["is_correct"]
    for i, qid in enumerate(ids):
        assert not grade(api, qid, RIGHT[i % 4], "wrong")["is_correct"]
    check(api, db, bid, "人为错配答案并重练", 40, 40, 80, 0, 40)
    for i, qid in enumerate(ids):
        api(f"questions/{qid}", {"answer": RIGHT[i % 4]}, "PATCH")
        assert grade(api, qid, RIGHT[i % 4], "wrong")["is_correct"]
    check(api, db, bid, "修正标准答案再重练", 40, 40, 120, 40, 40)
    bid, ids = bank(api, "空串边界", 4)
    for qid in ids:
        assert not grade(api, qid, "")["is_correct"]
    check(api, db, bid, "接口主动交空串", 4, 4, 4, 0, 4, blanks=4)


def sync_only(folder):
    # 编译时只向临时副本追加测试。未启用云端服务，不需要登录或任何账号配置。
    for sub in ("src", "static"):
        shutil.copytree(ROOT / sub, folder / sub)
    for name in ("Cargo.toml", "Cargo.lock"):
        shutil.copyfile(ROOT / name, folder / name)
    (folder / "samples").mkdir()
    (folder / "samples" / "英语专项练习.csv").touch()
    for name in ("mirror.rs", "progress.rs"):
        module = ROOT / "scripts" / "wrong_retry_sync" / name
        with (folder / "src" / "api" / "learning" / name).open("ab") as target:
            target.write(b"\n" + module.read_bytes())
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE",
                                      "RUSTFLAGS", "CARGO_HOME", "RUSTUP_HOME") if k in os.environ}
    env.update(CARGO_NET_OFFLINE="true", CARGO_TARGET_DIR=str(folder / "target"),
               CARGO_PROFILE_TEST_DEBUG="0", CARGO_PROFILE_DEV_DEBUG="0")
    subprocess.run(["cargo", "test", "--locked", "--offline", "--quiet", "-j", "8", "wrong_review",
                    "--", "--nocapture", "--test-threads=1"], cwd=folder, env=env, check=True)


def main(folder, options):
    for version in PACKS:
        program, lib = unpack(folder, version)
        db = folder / (version + ".db")
        with instance(program, db, version) as (api, _, get):
            status = api("update/status")
            assert status["current"] == version
            print("实测版本", version, "编码", status["code"])
            for filename in ("study.js", "library.js", "kit.js", "sync.js"):
                asset = get("/static/" + filename)
                assert lib.count(asset) == 1
                # 仅报告与工作区的差异，历史制品回归不依赖工作区保持原样。
                print(filename, len(asset), "字节，与同版 APK 一致，与工作区相同", asset == (ROOT / "static" / filename).read_bytes())
            del lib
            trial = first_round(api, db)
            if version == "0.8.1":
                upgrade = folder / "upgrade.db"
                snapshot(db, upgrade)
                previous = trial
            blank, exam = blank_exam(api, db)
            if options.ui:
                early, _ = bank(api, "提前交卷")
                ui_db = folder / ("ui-" + version + ".db")
                snapshot(db, ui_db)
            retry(api, db, *trial)
            exam_controls(api, db)
            key_controls(api, db)
        if options.ui:
            with instance(program, ui_db, version) as (api, base, _):
                args = ["node", str(Path(__file__).with_name("wrong_retry_ui.cjs")), base,
                        str(trial[0]), str(blank), str(exam), str(early)]
                if options.shots:
                    args.append(str(options.shots.resolve() / version))
                subprocess.run(args, check=True, timeout=180)
                check(api, ui_db, trial[0], "页面回归后", SIZE, SIZE, SIZE+187, 1650+186, 184)
                check(api, ui_db, blank, "延迟判分回包后", SIZE, SIZE, SIZE+2, 1, SIZE, blanks=SIZE)
                assert api(f"exam/{exam}")["report"]["score"] == 0
                check(api, ui_db, early, "全库提前交卷，实际作答100题", SIZE, SIZE, SIZE, 88, 1746, blanks=1734)
    with instance(program, upgrade, "0.8.2") as (api, _, _):
        assert check(api, upgrade, previous[0], "旧库升级后", SIZE, SIZE, SIZE, 1650, 184) == previous[2]
        retry(api, upgrade, *previous)
    print("两个版本及跨版本临时库断言全部通过。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--ui", action="store_true", help="需要 Node、Playwright 和 Chromium 或 TSS_BROWSER")
    group.add_argument("--sync-only", action="store_true", help="只运行离线 Rust 同步单测，需准备好依赖缓存")
    parser.add_argument("--shots", type=Path, help="可选，配合 --ui 将合成画面写入新目录")
    opts = parser.parse_args()
    if not __debug__ or os.name != "nt":
        parser.error("请在 Windows 下启用 Python 断言运行。")
    if opts.shots and (not opts.ui or opts.shots.exists()):
        parser.error("--shots 需要 --ui 和不存在的目录。")
    with tempfile.TemporaryDirectory(prefix="tss-wrong-retry-") as location:
        if opts.sync_only:
            sync_only(Path(location))
        else:
            main(Path(location), opts)
