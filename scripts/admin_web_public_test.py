"""检查题刷刷正式站点公开资源和匿名访问边界。不发送身份信息或执行管理操作。"""
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

BASE = "https://akun.uno/tishuashua/admin/"
ROOT = Path(__file__).resolve().parents[1]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def check(file, status=200, origin="https://akun.uno"):
    public = file.startswith("notices/")
    is_feed = file == "feed"
    is_api = file.startswith("api/")
    headers = {"Origin": origin, "X-TSS-Admin": "1", "Content-Type": "application/json"} if is_api else {}
    if public:
        url = BASE.removesuffix("admin/") + file.removesuffix("/redirect") if file.endswith("/redirect") else BASE.removesuffix("admin/") + file
    elif is_feed:
        url = BASE.removesuffix("admin/") + "api/cloud/notices"
    else:
        url = BASE + file if file != "redirect" else BASE[:-1]
    request = Request(url, data=b"{}" if is_api else None, headers=headers)
    try:
        reply = build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=14)
    except HTTPError as e:
        reply = e
    with reply:
        assert reply.status == status, (file, reply.status)
        assert "no-store" in str(reply.headers.get_all("Cache-Control"))
        assert reply.headers.get("X-Frame-Options") == "DENY"
        assert "frame-ancestors 'none'" in reply.headers.get("Content-Security-Policy", "")
        assert reply.headers.get("Referrer-Policy") == "no-referrer"
        assert "noindex" in reply.headers.get("X-Robots-Tag", "")
        assert reply.headers.get("Set-Cookie") is None
        if file == "redirect":
            assert reply.headers["Location"] == "/tishuashua/admin/"
        elif file == "notices/redirect":
            assert reply.headers["Location"] == "/tishuashua/notices/"
        elif is_feed:
            data = json.load(reply)
            assert set(data) == {"items", "cursor", "server_time"} and len(data["cursor"]) == 64
            assert len(data["items"]) <= 20
            for n in data["items"]:
                assert set(n) == {"id","revision","title","kind","pinned","body","starts","ends"}
                assert n["starts"] <= data["server_time"] < n["ends"]
        elif is_api:
            assert set(json.load(reply)) == {"error"}
        else:
            filename = (file.removeprefix("notices/") or "bulletin.html") if public else file or "index.html"
            folder = "static" if filename == "orbit.webp" else "web-admin"
            assert (ROOT / folder / filename).read_bytes() == reply.read(), filename
        return (file or "index.html", status)


def main():
    cases = [("redirect", 308), ("notices/redirect", 308), ("feed",)]
    cases.extend(("notices/" + s,) for s in ("","bulletin.css","bulletin.js","orbit.webp"))
    cases.extend((s,) for s in ("", "app.js", "panels.js", "icons.js", "console.css", "orbit.webp",
                                     "notices.js", "notices.css", "desk.css", "studio.js", "studio.css",
                                     "publisher.js", "publisher.css", "operations.js", "operations.css"))
    cases.extend(("api/" + k, 401) for k in (
        "session", "overview", "members", "invites", "banks", "corrections", "release", "audit",
        "analytics", "operations", "ops-tree", "ops-backup", "ops-verify", "publisher", "publisher-chunk",
        "publisher-apply", "studio", "studio-import", "studio-publish", "notices", "notice-save",
        "notice-publish", "notice-withdraw"
    ))
    cases.append(("api/session", 403, "https://example.invalid"))
    with ThreadPoolExecutor(3) as pool:
        tests = [pool.submit(check, *t) for t in cases]
        for test in tests:
            print(*test.result())
    print("后台公网校验通过", len(cases))


if __name__ == "__main__":
    main()
