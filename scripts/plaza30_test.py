"""用合成账号验证真实回环上的广场、跨端同步、题库修订和后台质量汇总。
运行 python -B scripts/plaza30_test.py <启用 web-admin 的服务端程序>，需要本地 Rust 工具链。
"""
from contextlib import ExitStack
from pathlib import Path
import json
import os
import secrets
import shutil
import sys
import tempfile
from urllib.parse import urlencode

from account_ui_test import client_for
from admin_web_test import Web, service
from bank_updates_test import add, ids, question, version
from study_sync_test import request
from ui_smoke_test import instance

MARK = "cloud/plaza/quality"


def plaza(api, scope="all"):
    data = api("cloud/plaza?scope=" + scope)
    assert data["quality"]["scope"] == scope
    return data


def only(api, scope="all"):
    data = plaza(api, scope)
    assert data["total"] == 1
    item, = data["banks"]
    return item


def change(api, ref, action, **fields):
    result = api(MARK, dict(ref, action=action, **fields))
    assert result["ok"]
    return result["quality"]


def verify(port, owner, author, phone, tablet, peer):
    site, staff = Web(port), Web(port)
    assert site.call("login", owner)["role"] == "owner"
    assert author("cloud/login", owner)["role"] == "owner"
    assert phone("cloud/plaza?scope=all", reject=True) == 401
    assert phone(MARK, {"action": "clear_unavailable"}, reject=True) == 401
    first = dict(username="广场体验甲", password=secrets.token_hex(8))
    second = dict(username="广场体验乙", password=secrets.token_hex(8))

    def register(api, account):
        return api("cloud/register", dict(account, invite=author("cloud/admin/invite", {})["code"]))["account_id"]

    uid, peer_uid = register(phone, first), register(peer, second)
    assert uid != peer_uid and tablet("cloud/login", first)["account_id"] == uid
    staff.call("login", second, status=401)
    staff.call("banks", status=401)

    bid = author("banks", {"name": "合成数字练习"})["id"]
    add(author, bid, "三是偶数。")  # 故意在初版留一个错误答案，供后续正常纠错。
    add(author, bid, "零是整数。")
    rid = author("cloud/upload", {"bank_id": bid})["id"]

    def publish(enabled):
        current, = author("cloud/remote")["banks"]
        assert current["id"] == rid and current["published"] is not enabled
        arg = dict(remote_id=rid, revision=current["revision"], published=enabled)
        assert author("cloud/publish", arg)["published"] is enabled

    assert not plaza(phone)["banks"] and not site.call("banks")["items"]
    publish(True)
    legacy = phone("cloud/plaza")
    assert "quality" not in legacy and "quality" not in legacy["banks"][0]
    ref = dict(remote_id=rid, revision=only(phone)["quality"]["revision"])
    assert change(phone, ref, "favorite", enabled=True)["favorite"]
    assert only(tablet, "favorites")["id"] == rid and not plaza(peer, "favorites")["banks"]
    assert change(tablet, ref, "subscribe", enabled=True)["subscribed"]
    assert only(phone, "subscriptions")["id"] == rid and not plaza(peer, "subscriptions")["banks"]
    assert not plaza(phone, "updates")["banks"]
    for who, scope, keyword, expected in [(tablet, "favorites", "数字", 1), (peer, "favorites", "数字", 0),
                                          (phone, "subscriptions", "英语", 0)]:
        query = urlencode(dict(scope=scope, q=keyword))
        assert who("cloud/plaza?" + query)["total"] == expected
    assert change(phone, ref, "rate", rating=2)["votes"] == 1
    assert change(tablet, ref, "rate", rating=5)["votes"] == 1
    assert change(peer, ref, "rate", rating=3)["average"] == 4
    mine = only(phone)["quality"]
    assert mine["rating"] == 5 and mine["votes"] == 2 and mine["average"] == 4
    assert only(peer)["quality"]["rating"] == 3 and only(author)["quality"]["rating"] == 0
    print("合成账号注册、私有题库、旧客户端、跨端收藏和订阅、每人一票与改分均通过。", flush=True)

    note_a = dict(category="answer", message="请复核奇偶性。")
    note_b = dict(category="format", message="建议统一数字的排版。")
    change(phone, ref, "feedback", category="other", message="首次反馈")
    change(tablet, ref, "feedback", **note_a)
    change(peer, ref, "feedback", **note_b)
    assert only(phone)["quality"]["feedback"] == note_a and only(peer)["quality"]["feedback"] == note_b
    assert only(author)["quality"]["feedback"] is None
    assert note_b["message"] not in json.dumps(plaza(phone), ensure_ascii=False)
    assert first["username"] not in json.dumps(plaza(peer), ensure_ascii=False)
    key = dict(id=rid, revision=ref["revision"])
    staff.call("questions", key, status=401)
    site.call("member-action", dict(id=peer_uid, role="user", op="promote", password=owner["password"]))
    assert staff.call("login", second)["role"] == "admin"
    for admin in (site, staff):
        row, = admin.call("banks")["items"]
        if admin is staff:
            assert row["author"] is None
        assert row["quality"] == dict(votes=2, average=4, favorites=1, subscriptions=1, feedback=2)
        report = admin.call("questions", key)["quality"]
        assert sorted(report.pop("comments"), key=lambda c: c["category"]) == [note_a, note_b]
        assert report == row["quality"]
    site.call("member-action", dict(id=peer_uid, role="admin", op="demote", password=owner["password"]))
    staff.call("questions", key, status=401)
    print("按账号编辑反馈、匿名质量汇总、普通用户限制、授权管理和降级后撤权均通过。", flush=True)

    local = phone("cloud/plaza/download", {"remote_id": rid})["bank_id"]
    qid = ids(phone, local)[0]
    phone(f"questions/{qid}", dict(bookmarked=True, note="合成私人笔记"), "PATCH")
    issue = phone("cloud/corrections", dict(action="submit", question_id=qid, category="answer",
                                             expected_revision=ref["revision"], message="三是奇数，答案应为错。"))
    rev = author("cloud/corrections", dict(action="approve", id=issue["id"], answer="错"))["revision"]
    assert rev > ref["revision"] and phone(MARK, dict(ref, action="seen"), reject=True) == 409
    latest = dict(remote_id=rid, revision=rev)
    assert only(phone, "updates")["update_bank"] == local and only(tablet, "updates")["update_bank"] is None
    assert not plaza(peer, "updates")["banks"]
    assert only(phone)["quality"]["feedback"] is None
    assert only(peer)["quality"]["feedback"] is None
    assert site.call("banks")["items"][0]["quality"]["feedback"] == 0
    assert site.call("questions", dict(id=rid, revision=rev))["quality"]["comments"] == []
    assert not change(tablet, latest, "seen")["updated"] and not plaza(phone, "updates")["banks"]
    updates = version(phone, uid)
    assert updates("preview", bank_id=local, revision=rev)["changed"] == 1
    assert updates("apply", bank_id=local, revision=rev)["changed"] == 1
    saved = question(phone, qid)
    assert saved["answer"] == "错" and saved["bookmarked"] and saved["note"] == "合成私人笔记"
    assert only(phone)["update_bank"] is None
    assert "合成私人笔记" not in json.dumps(site.call("questions", dict(id=rid, revision=rev)), ensure_ascii=False)
    print("审核修订、旧版拒绝、跨端已读、仅本机显示对比入口和保留私人笔记均通过。", flush=True)

    change(peer, latest, "favorite", enabled=True)
    change(peer, latest, "subscribe", enabled=True)
    publish(False)
    view = plaza(phone)
    assert view["banks"] == [] and view["quality"]["unavailable"] == 1
    assert phone(MARK, dict(latest, action="rate", rating=1), reject=True) == 409
    assert peer(MARK, {"action": "clear_unavailable"})["cleared"] == 1
    assert plaza(tablet)["quality"]["unavailable"] == 1 and plaza(peer)["quality"]["unavailable"] == 0
    site.call("questions", dict(id=rid, revision=rev), status=409)
    publish(True)
    restored = only(tablet, "updates")["quality"]
    assert restored["updated"] and restored["favorite"] and restored["rating"] == 5
    assert not plaza(peer, "updates")["banks"] and not plaza(peer, "favorites")["banks"]
    assert only(peer)["quality"]["rating"] == 3
    assert question(phone, qid)["note"] == "合成私人笔记"
    latest["revision"] = restored["revision"]
    change(phone, latest, "subscribe", enabled=False)
    assert not plaza(tablet, "updates")["banks"] and only(tablet, "favorites")["id"] == rid
    tablet("cloud/unpair", {})
    assert tablet("cloud/plaza?scope=favorites", reject=True) == 401
    print("撤回后不可见、按账号清理失效收藏、重发提醒、取消订阅和退出隔离均通过。")


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) != 2:
        raise SystemExit("用法 python -B scripts/plaza30_test.py 启用 web-admin 的服务端程序路径")
    with tempfile.TemporaryDirectory(prefix="tss-plaza30-") as tmp, ExitStack() as stack:
        work = Path(tmp)
        os.environ.setdefault("CARGO_TARGET_DIR", str(work / "target"))
        os.environ.setdefault("CARGO_NET_OFFLINE", "true")
        src = Path(sys.argv[1]).resolve(strict=True)
        binary = shutil.copy2(src, work / ("server" + src.suffix))
        port, _, owner, _ = stack.enter_context(service(str(binary), work))
        client = client_for(work, f"http://127.0.0.1:{port}")
        callers = [request(stack.enter_context(instance(client, work, "", role)))
                   for role in ("author", "phone", "tablet", "peer")]
        verify(port, owner, *callers)
