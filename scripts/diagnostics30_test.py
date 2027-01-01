"""用一次性账号和回环服务核对诊断预览、去重和站主统计，不读取任何日常资料。"""
from contextlib import ExitStack, closing
from pathlib import Path
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from account_ui_test import client_for
from admin_web_test import Web, service
from build_version import CODE
from study_sync_test import request
from ui_smoke_test import instance


def run(src, work, stack):
    binary = shutil.copy2(src, work / ("server" + src.suffix))
    port, database, owner, _ = stack.enter_context(service(str(binary), work))
    remote = f"http://127.0.0.1:{port}"
    client = client_for(work, remote, binary="tss-bank-client")
    url = stack.enter_context(instance(client, work, "", "mobile"))
    api = request(url)
    uid = api("cloud/login", owner)["account_id"]
    # 临时桌面客户端在空白测试库中模拟手机的公开设备类型。
    with closing(sqlite3.connect(database)) as db, db:
        assert db.execute("UPDATE cloud_devices SET platform='Android' WHERE account_id=?", [uid]).rowcount == 1
    api("cloud/profile")
    site = Web(port)
    site.call("login", owner)
    start = site.call("analytics")["diagnostics"]
    assert start["builds"] == [{"code": CODE, "devices": 1}] and not start["records"], start
    args = dict(base=url, admin=remote+"/admin/", owner=owner, code=CODE)
    if len(sys.argv)>2:
        args["shots"] = str(Path(sys.argv[2]).resolve())
    subprocess.run(["node", str(Path(__file__).with_suffix(".cjs"))],
                   input=json.dumps(args).encode(), cwd=work, check=True, timeout=135)
    data = site.call("analytics", {"days":7})["diagnostics"]
    assert data["records"] == [{"code":CODE, "kind":0, "count":1}, {"code":CODE, "kind":7, "count":1}], data
    with closing(sqlite3.connect(database)) as db:
        assert db.execute("SELECT count(*) FROM cloud_diagnostic_receipts").fetchone()[0] == 1
        assert [r[1] for r in db.execute("PRAGMA table_info(cloud_diagnostic_totals)")] == ["day","code","kind","amount"]
    print("摘要默认关闭、主动预览、失败重试、回执去重、统计字段和 Android 版本分布通过。")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="tss-diag-") as temp, ExitStack() as stack:
        folder = Path(temp)
        os.environ.setdefault("CARGO_TARGET_DIR", str(folder / "target"))
        os.environ["CARGO_NET_OFFLINE"] = "true"
        run(Path(sys.argv[1]).resolve(strict=True), folder, stack)
