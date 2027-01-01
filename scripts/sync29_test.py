"""测试个人可选同步。只运行临时服务、临时客户端和合成账号，可追加 --ui 验证触屏交互。"""
from contextlib import ExitStack, closing
from pathlib import Path
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from account_cloud_test import running
from account_ui_test import client_for
from study_sync_test import provision, request
from ui_smoke_test import instance
from wrong_retry_test import bank

PATH = "cloud/study-options"
ALL = ["plans", "cards", "flags", "pace"]


def preview(api, req):
    r = api(PATH, req)
    assert r["account_id"] == req["account_id"] and r["applied"] == 0
    assert set(r["stats"]) == set(req["selected"]) and r["token"]
    return r


def apply(api, req, replace=()):
    p = preview(api, req)
    result = api(PATH, {**req, "token": p["token"], "replace": list(replace)})
    assert result["token"] == p["token"]
    return result


def run(exe, work, stack, ui):
    db = work / "server.db"
    env = {**os.environ, "TISHUA_CLOUD_ONLY": "1", "TISHUA_DB": str(db),
           "TISHUA_HOST": "127.0.0.1", "TISHUA_CLOUD_TOKEN": ""}
    owner = dict(username="合成可选同步", password=secrets.token_hex(6))
    provision(exe, env, owner)
    port = stack.enter_context(running(exe, work, env))
    remote = f"http://127.0.0.1:{port}"
    client = client_for(work, remote)
    urls = [stack.enter_context(instance(client, work, "", name)) for name in ("a", "b", "c")]
    a, b, c = map(request, urls)
    assert request(remote)(PATH, {"selected": ALL}, reject=True) == 401
    uid = a("cloud/login", owner)["account_id"]
    req = dict(account_id=uid, mode="restore", selected=ALL, local={})
    b(PATH, req, reject=True)
    assert b("cloud/login", owner)["account_id"] == uid
    second = c("cloud/register", {"invite": a("cloud/admin/invite", {})["code"],
               "username": "合成独立空间", "password": secrets.token_hex(6)})["account_id"]
    c(PATH, req, reject=True)
    src, ids = bank(a, "同版本题", 4)
    bank(b, "额外题", 4)
    a(f"review/{ids[0]}", {"enabled": True})
    a("cards", {"kind": "points", "front": "自建卡片", "back": "得分一\n得分二"})
    a("cards", {"kind": "pair", "front": "对照", "back": "一和二", "peer": ids[1]})
    setup = {"plans": {"budget": 42, "subject": src, "courses": {
             str(src): {"date": "2030-11-07", "target": 30, "reserve": 3, "archived": False}}},
             "pace": {"enabled": True, "seconds": 15, "special": {str(ids[2]): 49}}}
    upload = {**req, "mode": "upload", "local": setup}
    assert preview(a, upload)["stats"]["cards"]["added"] == 2
    with closing(sqlite3.connect(db)) as s:
        assert not s.execute("SELECT * FROM cloud_study_options").fetchall()
    partial = {**upload, "selected": ["plans"], "local": {"plans": setup["plans"]}}
    assert apply(a, partial)["applied"] == 3
    with closing(sqlite3.connect(db)) as s:
        assert s.execute("SELECT kind,total FROM cloud_study_options").fetchall() == [("plans", 3)]
    assert apply(a, upload)["applied"] == 5
    assert apply(a, upload)["applied"] == 0
    before = preview(b, req)
    assert before["stats"]["flags"]["skipped"] == 1
    assert before["stats"]["plans"]["skipped"] == 2
    assert before["stats"]["pace"]["skipped"] == 1
    assert before["stats"]["cards"]["skipped"] == 1
    assert not b("cards")["items"]
    fresh = preview(c, {**req, "account_id": second})
    assert all(not item["added"] for item in fresh["stats"].values())
    with closing(sqlite3.connect(db)) as s:
        payload = "".join(r[0] for r in s.execute("SELECT data FROM cloud_study_options"))
        assert "合成同版本题" not in payload and owner["password"] not in payload
        assert "自建卡片" in payload
        assert not s.execute("SELECT * FROM cloud_study").fetchall()
    print("通过主动选择、预览不写入、单类发送、重复上传、缺库跳过和账号隔离。", flush=True)

    dst, target = bank(b, "同版本题", 4)
    assert dst != src and target != ids
    assert b(PATH, {**req, "token": before["token"]}, reject=True) == 409
    token = preview(b, req)["token"]
    a(f"review/{ids[3]}", {"enabled": True})
    assert apply(a, {**upload, "selected": ["flags"], "local": {}})["applied"] == 1
    assert b(PATH, {**req, "token": token}, reject=True) == 409
    assert not b("cards")["items"]
    if ui:
        subprocess.run(["node", str(Path(__file__).with_name("sync29_ui.cjs")), urls[1],
                        str(uid), str(dst), str(target[2])], check=True)
        assert b(f"questions/{target[0]}")["question"]["flagged"]
        assert len(b("cards")["items"]) == 2
    local = dict(plans={"courses": {}, "budget": 88}, pace={"enabled": False, "seconds": 8, "special": {}})
    restore = {**req, "local": local}
    first = apply(b, restore)
    assert first["local"]["plans"]["budget"] == 88 and first["local"]["pace"]["seconds"] == 8
    assert first["local"]["plans"]["subject"] == dst and first["local"]["pace"]["special"] == {str(target[2]): 49}
    final = apply(b, {**restore, "local": first["local"]}, ["plans", "pace"])
    assert final["applied"] == 2 and final["local"]["plans"]["budget"] == 42
    assert final["local"]["pace"]["seconds"] == 15
    assert apply(b, {**req, "local": final["local"]})["applied"] == 0
    assert b(f"questions/{target[3]}")["question"]["flagged"]
    assert [card["peer"] for card in b("cards")["items"] if card["kind"] == "pair"] == [target[1]]
    assert b("study/sync", {})["pending"] == 0
    b("cloud/unpair", {})
    assert not b("cards")["items"] and not b(f"questions/{target[0]}")["question"]["flagged"]
    b(PATH, req, reject=True)
    print("通过跨设备重映射、过期预览拒绝、默认保留、二次覆盖、原有学习同步和退出隔离。")


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) not in (2, 3):
        raise SystemExit("用法 python scripts/sync29_test.py 服务端程序路径 [--ui]")
    with tempfile.TemporaryDirectory(prefix="tss-sync29-") as tmp, ExitStack() as contexts:
        path = Path(tmp)
        binary = shutil.copy2(Path(sys.argv[1]).resolve(strict=True), path / ("server" + Path(sys.argv[1]).suffix))
        run(str(binary), path, contexts, "--ui" in sys.argv)
