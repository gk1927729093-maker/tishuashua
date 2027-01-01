"""仅回环地址。覆盖公告的权限、时间边界、长轮询和两个阅读入口。"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from admin_web_test import service, Web, request
import json
import secrets
import subprocess
import sys
import tempfile
import time


def verify(exe, folder):
    with service(exe, folder) as (p, db, owner, env):
        web = Web(p)
        def feed(after=""):
            return request(p, "notices" + ("?after=" + after if after else ""))
        before = feed()
        assert not before["items"] and len(before["cursor"]) == 64
        request(p, "notices?after=1", status=400)
        for op in ("notices", "notice-save", "notice-publish", "notice-withdraw", "notice-archive", "notice-restore"):
            web.call(op, status=401)
        web.call("login", owner)
        staff = {"username": "公告助理", "password": secrets.token_hex(10)}
        code = web.call("issue", {"count": 1, "hours": 24})["items"][0]["code"]
        mid = request(p, "register", body={**staff, "invite": code, "platform": "Android"})["account_id"]
        web.call("member-action", {"op": "promote", "id": mid, "role": "user", "password": owner["password"]})
        other = Web(p)
        other.call("login", staff)
        for op in ("notices", "notice-save", "notice-publish", "notice-withdraw", "notice-archive", "notice-restore"):
            other.call(op, status=403)
        now = int(time.time())
        row = dict(title="小测安排", body="请先下载题库。\r\n<script>不会执行</script>", kind="exam",
                   pinned=True, starts=0, ends=now+86400)
        for invalid in ({"title": " "}, {"title": "a"*61}, {"kind": "html"}, {"body": "a"*2001},
                        {"ends": now}, {"starts": now+86400}, {"body": "\u202e内容"}, {"author": "fake"}):
            web.call("notice-save", {**row, **invalid}, 400)
        web.call("notice-save", row, 403, {"Origin":"https://example.invalid"})
        web.call("notice-save", row, 403, {"X-CSRF-Token":""})
        first = web.call("notice-save", row)
        target = web.call("notice-save", {**row, **first, "title":"A 小测安排"})
        web.call("notice-save", {**row, **first}, 409)
        assert not feed()["items"] and web.call("notices", {"query": "a 小测"})["drafts"] == 1
        web.call("notice-publish", target, 400)
        web.call("notice-publish", {**target, "password": secrets.token_hex(10)}, 400)
        print("站主权限、来源、二次确认、草稿保密、字段长度、内容检索和并发修订校验通过。", flush=True)
        def change(action, item):
            data = {k: item[k] for k in ("id","revision")}
            if action in ("publish","withdraw"):
                data["password"] = owner["password"]
            return web.call("notice-" + action, data)
        with ThreadPoolExecutor(1) as pool:
            listener = pool.submit(feed, before["cursor"])
            time.sleep(.12)
            live = change("publish", target)
            assert live["status"] == "live"
            info = listener.result(timeout=8)
        msg, = info["items"]
        assert set(msg) == {"title","body","kind","pinned","starts","ends","revision","id"}
        assert msg["body"] == row["body"].replace("\r\n","\n")
        assert info["cursor"] != before["cursor"]
        web.call("notice-save", {**row, **target}, 409)
        # 使用短时间窗验证服务本身会唤醒等待端，期间不发后台编辑请求。
        clock = int(time.time())
        planned = web.call("notice-save", {**row, "title":"定时提醒", "pinned":False,
                                            "starts":clock+4, "ends":clock+7})
        assert change("publish", planned)["status"] == "scheduled"
        assert web.call("notices", {"filter":"scheduled"})["total"] == 1
        assert feed()["items"] == [msg]
        active = feed(info["cursor"])
        assert [m["title"] for m in active["items"]] == [msg["title"], "定时提醒"]
        assert feed(active["cursor"])["items"] == [msg]
        expired, = web.call("notices", {"filter":"expired"})["items"]
        assert expired["id"] == planned["id"]
        archived = change("archive", expired)
        assert archived["status"] == "archived" and web.call("notices")["total"] == 1
        assert change("restore", archived)["status"] == "draft"
        assert change("withdraw", live)["status"] == "withdrawn" and not feed()["items"]
        assert row["body"] not in json.dumps(web.call("audit"), ensure_ascii=False)
        print("公开字段、发布唤醒、定时开始、置顶顺序、自动到期、归档恢复和撤回通过。", flush=True)


def browser(exe, work):
    from account_ui_test import client_for
    from ui_smoke_test import instance
    with service(exe, work) as (port, db, owner, env):
        url = "http://127.0.0.1:" + str(port)
        client = client_for(work, url)
        with instance(client, work, "", "notice-client") as app:
            script = Path(__file__).resolve().with_name("admin_notices_ui_test.cjs")
            params = {"base": url, "owner": owner, "app": app}
            subprocess.run(["node", str(script)], input=json.dumps(params).encode(), cwd=work, check=True, timeout=155)


if __name__ == "__main__":
    if not __debug__:
        sys.exit("请启用断言。")
    exe = str(Path(sys.argv[1]).resolve(strict=True))
    if "--ui-only" not in sys.argv:
        with tempfile.TemporaryDirectory(prefix="tss-notices-") as d:
            verify(exe, Path(d))
    if "--ui" in sys.argv or "--ui-only" in sys.argv:
        with tempfile.TemporaryDirectory(prefix="tss-notices-ui-") as d:
            browser(exe, Path(d))
