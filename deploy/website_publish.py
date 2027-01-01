"""发布题刷刷静态介绍页。默认只校验本地文件，指定 --apply 才会连接已配置的服务器。"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path


ASSETS = (
    "answer.webp", "banks.webp", "exam.svg", "home.webp", "import.webp",
    "memorize.svg", "orbit.webp", "order.svg", "qr.svg", "random.svg",
    "share.jpg", "site.css", "site.js", "stats.webp", "wave.webp", "wrong.svg",
    "guide.css", "tishuashua-sample.csv",
    "motion.js", "appearance.js", "answer-dark.webp", "home-dark.webp",
    "stats-dark.webp", "banks-dark.webp", "import-dark.webp", "mobile.css", "mobile.js",
)
PUBLIC = ("index.html", "import-guide.html") + tuple("assets/" + name for name in ASSETS)
CONF = "tishuashua.caddyfile"
# 只迁移已核对的官网路由，若线上有其他改动则先合并。
BEFORE = "762eb257f2f4bb5cf3e1a7c06ebf6efc3c52c03ca8bf6552f33f949bcc1b8a0a"


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def manifest(files):
    return {name: digest(files[name]) for name in sorted(PUBLIC)}


def site_id(files):
    return digest(json.dumps(manifest(files), sort_keys=True).encode())[:20]


def local():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--apply", action="store_true", help="经 tishuashua-server 发布到 akun.uno")
    args = cli.parse_args()
    folder = Path(__file__).resolve().parent
    site = folder.parent / "website"
    files = {}
    for name in PUBLIC:
        src = site / name
        require(src.resolve() == src.absolute() and src.is_file(), "静态文件路径异常 " + name)
        files[name] = src.read_bytes()
        require(0 < len(files[name]) < 2 * 1024 * 1024, "静态文件大小异常 " + name)
    files[CONF] = (folder / CONF).read_bytes()
    print("介绍页", site_id(files), len(PUBLIC), "个公开文件", sum(len(files[k]) for k in PUBLIC), "字节", flush=True)
    if args.apply:
        payload = {k: base64.b64encode(v).decode("ascii") for k, v in files.items()}
        command = [
            "ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
            "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
            "-o", "ClearAllForwardings=yes", "tishuashua-server", "python3 -u -",
        ]
        # 只通过既有 SSH 连接的标准输入传输固定清单中的文件，服务器不需要解包。
        source = "WEBSITE_DATA = " + json.dumps(payload) + "\n" + Path(__file__).read_text("utf-8")
        sys.exit(subprocess.run(command, input=source.encode("utf-8")).returncode)


def get(url, expected=200, *, redirect=False):
    raw = subprocess.check_output([
        "curl", "--noproxy", "*", "--resolve", "akun.uno:443:127.0.0.1", "-sS",
        "--max-time", "8", *(["--output", os.devnull] if redirect else []),
        "--write-out", ("%{redirect_url}" if redirect else "") + "%{http_code}", "https://akun.uno" + url,
    ])
    require(int(raw[-3:]) == expected, "响应状态异常 " + url + " " + raw[-3:].decode())
    return raw[:-3]


def validate(config):
    result = subprocess.run(
        ["caddy", "validate", "--config", "-", "--adapter", "caddyfile"],
        input=config, cwd="/etc/caddy", capture_output=True,
    )
    require(result.returncode == 0, "Caddy 配置校验未通过，未应用配置")


def replace_file(path, data):
    stat = path.stat()
    with tempfile.TemporaryDirectory(dir=path.parent, prefix=".tss-") as scratch:
        tmp = Path(scratch) / "candidate"
        tmp.write_bytes(data)
        os.chown(tmp, stat.st_uid, stat.st_gid)
        tmp.chmod(stat.st_mode & 0o777)
        os.replace(tmp, path)


def point(current, target):
    if target is None:
        current.unlink(missing_ok=True)
        return
    with tempfile.TemporaryDirectory(dir=current.parent, prefix=".link-") as scratch:
        link = Path(scratch) / "current"
        link.symlink_to(target)
        os.replace(link, current)


def deploy(payload):
    import fcntl
    files = {k: base64.b64decode(v, validate=True) for k, v in payload.items()}
    require(set(files) == set(PUBLIC) | {CONF}, "发布文件清单不匹配")
    root = Path("/opt/tishuashua/website")
    releases, current = root / "releases", root / "current"
    name = site_id(files)
    dest = releases / name
    main = Path("/etc/caddy/Caddyfile")
    conf = main.with_name(CONF)
    require(os.geteuid() == 0 and conf.is_file() and not conf.is_symlink(), "网关配置路径异常")
    lock = open("/run/lock/tss-website.lock", "a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    old = conf.read_bytes()
    primary = main.read_bytes()
    include = b"import /etc/caddy/tishuashua.caddyfile"
    require(primary.count(include) == 1, "主站没有按预期引用题刷刷片段")
    changed = old != files[CONF]
    require(not changed or digest(old) == BEFORE, "现网片段已有其他改动，请先合并配置")
    require(root.resolve() == root and releases.resolve() == releases, "站点目录指向异常")
    require(current.is_symlink() or not current.exists(), "当前站点路径不是版本链接")
    previous = current.resolve(strict=True) if current.is_symlink() else None
    require(previous is None or previous.parent == releases, "当前版本链接指向异常")
    routes = ["/", "/data/resources.json", "/tishuashua/admin/", "/tishuashua/notices/"]
    baseline = {key: digest(get(key)) for key in routes}
    release = get("/tishuashua/api/cloud/update?platform=android")
    validate(primary.replace(include, files[CONF]))
    for folder in [root, releases]:
        if not folder.exists():
            folder.mkdir()
            folder.chmod(0o755)
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=releases, prefix=".upload-") as scratch:
            staging = Path(scratch)
            (staging / "assets").mkdir()
            (staging / "assets").chmod(0o755)
            for key in PUBLIC:
                (staging / key).write_bytes(files[key])
                (staging / key).chmod(0o644)
            staging.chmod(0o755)
            staging.rename(dest)
    require(dest.resolve() == dest, "版本目录指向异常")
    require(sorted(str(p.relative_to(dest)) for p in dest.rglob("*")) == sorted((*PUBLIC, "assets")), "目录含多余文件")
    for key in PUBLIC:
        path = dest / key
        require(path.resolve() == path and path.read_bytes() == files[key], "静态文件校验失败 " + key)

    backup = None
    if changed or previous != dest:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = Path(tempfile.mkdtemp(prefix="pre-intro-" + stamp + "-", dir="/var/backups/tishuashua"))
        (backup / CONF).write_bytes(old)
        (backup / "Caddyfile.reference").write_bytes(primary)
        (backup / "previous.txt").write_text(str(previous or "") + "\n")
        (backup / "new-files.json").write_text(json.dumps(manifest(files), indent=2))
        print("保留原配置和版本指向", backup)
    require(main.read_bytes() == primary and conf.read_bytes() == old, "配置已发生变化")
    try:
        if previous != dest:
            point(current, dest)
        if changed:
            replace_file(conf, files[CONF])
            subprocess.run(["systemctl", "reload", "caddy"], check=True)
        require(get("/tishuashua") == files["index.html"], "官网首页不一致")
        require(get("/tishuashua/import-guide.html") == files["import-guide.html"], "导入教程不一致")
        for alias in ("/", "/index.html"):
            for query in ("", "?source=check&lang=zh"):
                require(get("/tishuashua" + alias + query, 308, redirect=True)
                        == ("https://akun.uno/tishuashua" + query).encode(), "别名未指向官网规范网址")
        require(get("/tishuashua/releases/17/windows.exe", 302, redirect=True)
                == b"https://akun.uno/tishuashua#windows", "电脑版停服说明未正确跳转")
        for name in ASSETS:
            key = "assets/" + name
            require(get("/tishuashua/" + key) == files[key], "公网资源不一致 " + key)
        for key, value in baseline.items():
            require(digest(get(key)) == value, "现有路由响应改变 " + key)
        require(get("/tishuashua/api/cloud/update?platform=android") == release, "更新清单发生变化")
        require(main.read_bytes() == primary, "主配置发生变化")
    except BaseException:
        if previous != dest and current.resolve() == dest:
            point(current, previous)
        if changed and conf.read_bytes() == files[CONF]:
            replace_file(conf, old)
            subprocess.run(["systemctl", "reload", "caddy"], check=True)
        print("本次切换已回退")
        raise
    print("已核验站点", dest.name, "正式版本", json.loads(release)["version"], "原有路由正常")


if __name__ == "__main__":
    if "WEBSITE_DATA" in globals():
        deploy(WEBSITE_DATA)
    else:
        local()
