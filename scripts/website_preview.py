"""在本机预览介绍网站，浏览器只可访问页面和静态资源。"""
import argparse
import re
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "website"
PREFIX = "/tishuashua"
TYPES = {".js": "text/javascript", ".css": "text/css", ".webp": "image/webp",
         ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".html": "text/html; charset=utf-8",
         ".json": "application/json", ".csv": "text/csv; charset=utf-8"}


class Preview(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in (PREFIX + "/", PREFIX + "/index.html"):
            query = urlsplit(self.path).query
            self.send_response(308)
            self.send_header("Location", PREFIX + ("?" + query if query else ""))
            self.end_headers()
            return
        if path in ("/", PREFIX):
            file = SITE / "index.html"
        elif path == PREFIX + "/import-guide.html":
            file = SITE / "import-guide.html"
        elif path == PREFIX + "/api/cloud/update":
            file = ROOT / "docs" / "website" / "release-example.json"
        elif re.fullmatch(PREFIX + r"/assets/[a-z0-9-]+\.(?:webp|svg|jpg|css|js|csv)", path):
            file = SITE / "assets" / path.split("/")[-1]
        elif re.fullmatch(PREFIX + r"/(?:(?:admin|notices)/|releases/[1-9]\d*/android\.apk)", path):
            self.send_response(302)
            self.send_header("Location", "https://akun.uno" + path)
            self.end_headers()
            return
        else:
            self.send_error(404)
            return
        if file.resolve() != file or not file.is_file():
            self.send_error(404)
            return
        data = file.read_bytes()
        self.send_response(200)
        if file.suffix == ".csv":
            self.send_header("Content-Disposition", "attachment")
            self.send_header("X-Robots-Tag", "noindex")
        self.send_header("Content-Type", TYPES[file.suffix])
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command == "GET":
            self.wfile.write(data)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--open", action="store_true", help="用默认浏览器打开预览")
    cli.add_argument("--port", type=int, default=0, help="默认使用系统分配的空闲端口")
    args = cli.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", args.port), Preview) as server:
        url = "http://127.0.0.1:" + str(server.server_port) + PREFIX
        print("本地预览使用随包提供的示例版本信息。下载、公告和后台链接指向正式站点。")
        print("按 Ctrl+C 退出预览。")
        print(url, flush=True)
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
