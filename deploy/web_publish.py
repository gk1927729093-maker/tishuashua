"""题刷刷发布助手。

独立服务只通过本地 Unix socket 接受受限指令，不读取账号库，不运行上传的文件。
正式配置和隔离验收见脚本 --help。上传的文件和凭证在公开下载目录外暂存。
"""
import argparse
import base64
import binascii
from contextlib import contextmanager, redirect_stdout
from datetime import datetime, timezone, timedelta
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import zipfile

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))
import release
from web_publish_sign import need, inspect_apk, validate_signature

ROOT = Path("/opt/tishuashua/releases")
STATE = Path("/var/lib/tss-publisher")
SOCK = Path("/run/tss-publisher/publish.sock")
PUBLIC = BASE / "public.pem"
JAR = BASE / "apksigner.jar"
# 来自项目已经发布的 v0.8.0 安装包的公开签名证书 SHA-256，私钥不进服务器。
SIGNER = "08b86f88c6ed97149516cc1b51a89dfe501fa1ea845b2e7da0b552704dff133f"
CLOCK = timezone(timedelta(hours=8))
CHUNK = 1024 * 1024
SIZES = {5, 10, 25, 50, 75, 100}
LIMIT = 3 * 1024 * 1024
METHODS = {
    "publisher": [],
    "publisher-start": ["current_tag", "proof", "notes", "force"],
    "publisher-chunk": ["id", "platform", "offset", "data"],
    "publisher-check": ["id", "notes", "force"],
    "publisher-discard": ["id"],
    "publisher-apply": ["id", "seal", "percent"],
    "publisher-rollout": ["tag", "percent"],
    "publisher-policy": ["current_tag", "minimum", "notes"],
}


class Conflict(Exception):
    pass


def require(condition, text="发布信息已变化，请刷新后核对。"):
    if not condition:
        raise Conflict(text)


def now():
    return int(time.time())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode("utf8")


def read_data(path, limit=16384):
    need(not path.is_symlink() and path.is_file() and path.stat().st_size <= limit,
         "发布记录缺失或大小异常。")
    return path.read_bytes()


def store(path, data, public=False):
    """先刷盘再切换文件。私有草稿不会进入 Caddy 的安装包目录。"""
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        tmp.chmod(0o644 if public else 0o600)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def save_json(path, data, public=False):
    store(path, encode(data), public)


def valid_notes(notes):
    need(isinstance(notes, list) and 1 <= len(notes) <= 12 and all(
        isinstance(note, str) and note.strip() and len(note) <= 180
        and not any(ord(c) < 32 for c in note) for note in notes),
        "请填写 1 至 12 条更新说明，每条最多 180 个字符。")
    return [note.strip() for note in notes]


def validate_manifest(manifest):
    release.validate(manifest)
    need(set(manifest) - {"min_code"} == {
        "android", "code", "version", "notes", "notify", "published"
    } and type(manifest["notify"]) is bool and isinstance(manifest["published"], str)
         and re.fullmatch(r"\d{4}-\d{2}-\d{2}", manifest["published"]),
         "版本清单字段有误。")
    return manifest


def verify_apksigner(apk, jar):
    java = Path(os.environ.get("TSS_PUBLISH_JAVA", "/usr/bin/java"))
    need(java.is_absolute() and java.is_file() and jar.is_absolute() and jar.is_file(),
         "签名检查组件未就绪，请联系服务器维护人员。")
    process = subprocess.run([
        str(java), "-Xms16m", "-Xmx192m", "-XX:ActiveProcessorCount=2", "-XX:+UseSerialGC",
        "-XX:ReservedCodeCacheSize=32m", "-Djava.awt.headless=true", "-Dfile.encoding=UTF-8",
        "-Duser.language=en", "-Duser.country=US", "-jar", str(jar), "verify", "--verbose",
        "--print-certs", str(apk)
    ], stdin=subprocess.DEVNULL, capture_output=True, timeout=20,
       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    details = process.stdout.decode("utf-8", errors="replace").replace("\r", "")
    signers = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$",
                         details, re.MULTILINE)
    need(process.returncode == 0 and signers == [SIGNER] and
         re.search(r"^Number of signers: 1$", details, re.MULTILINE)
         and re.search(r"^Verified using v[23] scheme .*: true$", details, re.MULTILINE),
         "Android 签名验证失败，或证书与已发布的题刷刷不一致。")


def verify_files(source, info, jar):
    apk = source / release.FILES["android"]
    need(release.metadata(apk) == info["android"], "Android 文件大小或 SHA-256 与发布凭证不一致。")
    need(inspect_apk(apk) == (info["version"], info["code"]),
         "Android 包名或版本与本次发布不匹配。")
    verify_apksigner(apk, jar)
    release.verify_versions(info, apk)


def match_proof(body, data):
    need(all(data.get(key) == body[key] for key in ("android", "code", "version")),
         "发布凭证与清单不匹配，请重新核对安装文件。")


def check_destination(root, info):
    destination = root / str(info["code"])
    if destination.exists() or destination.is_symlink():
        need(destination.is_dir() and not destination.is_symlink() and
             all(release.metadata(destination / name) == info[key] for key, name in release.FILES.items()),
             "该版本编码已关联其他安装包，不能原地替换。")
    return destination


def activate(source, root):
    """保留软件原有的Android 版本核验、防回退和原子发布逻辑。"""
    with redirect_stdout(io.StringIO()):
        release.activate(SimpleNamespace(source=source, root=root))


def safe_version(info):
    return tuple(map(int, info["version"].split(".")))


def disk_ready(where, bytes_needed):
    need(shutil.disk_usage(where).free >= bytes_needed + 128 * 1024**2,
         "剩余磁盘空间不足，已停止发布。")


class Publisher:
    def __init__(self, root=ROOT, state=STATE, public=PUBLIC, jar=JAR):
        self.root = root
        self.state = state
        self.public = public
        self.jar = jar
        need(root.is_absolute() and root.resolve() == root and root.is_dir(), "发布目录异常。")
        need(state.is_absolute() and state.resolve() == state and state.is_dir(), "暂存目录异常。")
        need(state != root and not state.is_relative_to(root), "暂存目录不得位于发布目录内。")
        self.latest = root / release.LATEST
        self.track = root / release.ROLLOUT
        self.journal = state / "events.json"
        self.draft = state / "android-draft.json"

    @contextmanager
    def lock(self):
        with (self.state / ".lock").open("ab") as f:
            if os.name == "posix":
                import fcntl
                try:
                    fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as e:
                    raise Conflict("另一项发布正在进行，请稍后再试。") from e
            yield

    def current(self):
        data = read_data(self.latest)
        return validate_manifest(json.loads(data)), digest(data)

    def rollout(self, base):
        if not self.track.exists():
            return None
        data = read_data(self.track, 32768)
        item = json.loads(data)
        if item["base"] != base:
            return None
        validate_manifest(item["release"])
        return {**item, "tag": digest(data)}

    def fetch(self):
        if not self.draft.exists():
            return None
        return json.loads(read_data(self.draft, 32768))

    def folder(self, draft):
        need(isinstance(draft["id"], str) and re.fullmatch("[a-f0-9]{32}", draft["id"]),
             "草稿编号有误。")
        path = self.state / ("draft-" + draft["id"])
        need(not path.is_symlink(), "草稿目录异常。")
        return path

    def details(self, draft):
        if not draft:
            return None
        where = self.folder(draft)
        data = {key: val for key, val in draft.items() if key != "proof"}
        data["uploaded"] = {key: (where / filename).stat().st_size if (where / filename).exists() else 0
                            for key, filename in release.FILES.items()}
        return data

    def history(self):
        if not self.journal.exists():
            return []
        return json.loads(read_data(self.journal, 32768))

    def record(self, info, action, percent=100):
        event = dict(version=info["version"], code=info["code"], minimum=info.get("min_code", 0),
                     action=action, percent=percent, at=now())
        try:
            save_json(self.journal, [event, *self.history()[:49]])
        except (OSError, ValueError, KeyError):
            # 发布状态以磁盘上的原子清单为准。历史文件单独记录，不能将已生效的发布误报为失败。
            print("已切换版本，发布历史写入失败，请核对管理操作日志。", file=sys.stderr, flush=True)

    def status(self):
        current, tag = self.current()
        return {"available": True, "current": current, "current_tag": tag, "rollout": self.rollout(tag),
                "draft": self.details(self.fetch()), "history": self.history()}

    def require_base(self, tag):
        stable, actual = self.current()
        require(actual == tag, "线上版本已变化。请先刷新并核对当前版本。")
        require(not self.rollout(tag), "请先处理正在进行的灰度发布。")
        return stable

    def start(self, current_tag, proof, notes, force):
        require(not self.fetch(), "已有未完成的发布草稿，请先处理。")
        stable = self.require_base(current_tag)
        need(type(force) is bool, "请明确更新策略。")
        body = validate_signature(proof, self.public)
        need(body["code"] > stable["code"] and safe_version(body) > safe_version(stable),
             "新安装包的版本号和版本编码都必须高于线上正式版。")
        check_destination(self.root, body)
        notes = valid_notes(notes)
        disk_ready(self.state, sum(body[k]["bytes"] for k in release.FILES))
        draft = {**body, "id": secrets.token_hex(16), "current_tag": current_tag,
                 "created": now(), "proof": proof, "notes": notes, "force": force}
        folder = self.folder(draft)
        folder.mkdir(mode=0o700)
        try:
            save_json(self.draft, draft)
        except BaseException:
            folder.rmdir()
            raise
        return self.details(draft)

    def get_draft(self, identifier):
        data = self.fetch()
        require(data and data["id"] == identifier, "草稿已变化，请刷新后核对。")
        return data

    def chunk(self, id, platform, offset, data):
        draft = self.get_draft(id)
        require(not draft.get("seal"), "预检已锁定本次安装文件。")
        need(isinstance(platform, str) and platform in release.FILES and type(offset) is int
             and offset >= 0 and isinstance(data, str) and 0 < len(data) <= 4 * ((CHUNK + 2) // 3),
             "文件分段有误。")
        try:
            chunk = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("文件分段解码失败。") from exc
        size = draft[platform]["bytes"]
        need(len(chunk) == min(CHUNK, size - offset) and 0 < len(chunk) <= CHUNK and offset % CHUNK == 0,
             "分段位置或大小与预期不符。")
        path = self.folder(draft) / release.FILES[platform]
        need(not path.is_symlink(), "文件位置异常。")
        present = path.stat().st_size if path.exists() else 0
        if offset < present:
            with path.open("rb") as f:
                f.seek(offset)
                require(f.read(len(chunk)) == chunk, "该位置已有不同内容，请重新上传。")
            return {"uploaded": present}
        require(offset == present, "上传进度已变化，请刷新后重选原文件续传。")
        disk_ready(self.state, len(chunk))
        with path.open("ab") as f:
            try:
                f.write(chunk)
                f.flush()
                os.fsync(f.fileno())
            except OSError:
                f.truncate(offset)
                raise
        return {"uploaded": offset + len(chunk)}

    def check(self, id, notes, force):
        draft = self.get_draft(id)
        self.require_base(draft["current_tag"])
        need(type(force) is bool, "请明确更新策略。")
        notes = valid_notes(notes)
        body = validate_signature(draft["proof"], self.public)
        match_proof(body, draft)
        verify_files(self.folder(draft), draft, self.jar)
        check_destination(self.root, draft)
        draft.update(notes=notes, force=force, checked=now(), seal=secrets.token_hex(16))
        save_json(self.draft, draft)
        return self.details(draft)

    def discard(self, id):
        draft = self.get_draft(id)
        folder = self.folder(draft)
        # 范围只包含服务自己生成的固定文件，工作目录从不接受浏览器传入的路径。
        for name in (*release.FILES.values(), "release.json"):
            (folder / name).unlink(missing_ok=True)
        if folder.exists():
            folder.rmdir()
        self.draft.unlink()
        return {"discarded": True, "code": draft["code"]}

    def apply(self, id, seal, percent):
        draft = self.get_draft(id)
        require(draft.get("seal") and draft["seal"] == seal, "请重新预检并核对本次发布。")
        need(type(percent) is int and percent in SIZES, "请选择有效发布范围。")
        stable = self.require_base(draft["current_tag"])
        body = validate_signature(draft["proof"], self.public)
        match_proof(body, draft)
        info = {k: body[k] for k in ("code", "version", "android")}
        info.update(notes=draft["notes"], notify=True, published=datetime.now(CLOCK).date().isoformat(),
                    min_code=info["code"] if draft["force"] else stable.get("min_code", 0))
        validate_manifest(info)
        where = self.folder(draft)
        verify_files(where, info, self.jar)
        save_json(where / "release.json", info)
        self.require_base(draft["current_tag"])
        target = check_destination(self.root, info)
        disk_ready(self.root, sum(info[k]["bytes"] for k in release.FILES))
        if percent == 100:
            activate(where, self.root)
            self.record(info, "publish")
        else:
            # 先在不可下载的临时子目录执行与全量相同的原子发布验证。永久目录按版本编码不可变。
            with tempfile.TemporaryDirectory(dir=self.root, prefix=".candidate-") as d:
                stage = Path(d)
                activate(where, stage)
                if not target.exists():
                    (stage / str(info["code"])).rename(target)
            check_destination(self.root, info)
            self.require_base(draft["current_tag"])
            save_json(self.track, dict(base=draft["current_tag"], release=info,
                                       percent=percent, created=now()), public=True)
            self.record(info, "stage", percent)
        try:
            self.discard(id)
        except OSError:
            print("发布已生效，请核对并清除残留草稿。", file=sys.stderr, flush=True)
        return {"code": info["code"], "percent": percent}

    def switch(self, info):
        """只引用不可变的已发布文件，改动由原发布函数原子写入。"""
        source = check_destination(self.root, info)
        need(source.is_dir(), "找不到已经发布的Android 文件，已保留原策略。")
        verify_files(source, info, self.jar)
        with tempfile.TemporaryDirectory(dir=self.state, prefix=".apply-") as d:
            folder = Path(d)
            disk_ready(folder, sum(info[k]["bytes"] for k in release.FILES))
            for name in release.FILES.values():
                shutil.copyfile(source / name, folder / name)
            save_json(folder / "release.json", info)
            activate(folder, self.root)

    def advance(self, tag, percent):
        stable, base = self.current()
        item = self.rollout(base)
        require(item and item.pop("tag") == tag, "灰度任务已发生变化，请重新核对。")
        info = item["release"]
        need(type(percent) is int and percent in SIZES | {0, -1} and percent != item["percent"],
             "请选择新的灰度范围。")
        need(info["code"] > stable["code"] and info.get("min_code", 0) >= stable.get("min_code", 0),
             "灰度版本与正式版不兼容。")
        if percent == 100:
            self.switch(info)
            # 即便清理辅助文件中断，清单摘要变化后旧灰度记录也会自动失效。
            self.track.unlink(missing_ok=True)
            action = "publish"
        elif percent == -1:
            self.track.unlink()
            action = "withdraw"
        else:
            item["percent"] = percent
            save_json(self.track, item, public=True)
            action = "adjust" if percent else "pause"
        self.record(info, action, percent)
        return {"code": info["code"], "percent": percent}

    def policy(self, current_tag, minimum, notes):
        data = self.require_base(current_tag)
        require(not self.fetch(), "请先处理未完成的发布草稿。")
        need(type(minimum) is int and minimum in {0, data["code"], data.get("min_code", 0)},
             "请选择明确的更新策略。")
        notes = valid_notes(notes)
        require(data.get("min_code", 0) != minimum or data["notes"] != notes, "说明和策略均未变化。")
        data.update(notes=notes, min_code=minimum, notify=True)
        self.switch(data)
        self.record(data, "policy")
        return {"code": data["code"], "minimum": minimum}

    def offline(self, source, proof):
        data = validate_manifest(json.loads(read_data(source / "release.json")))
        body = validate_signature(json.loads(read_data(proof, 4096)), self.public)
        match_proof(body, data)
        if self.latest.exists():
            old, tag = self.current()
            require(not self.rollout(tag), "请先在后台处理当前灰度版本。")
            require(not self.fetch(), "请先在后台处理发布草稿。")
            # 唯一的同版本修订用于处理旧版强制升级后的离线启动，仍需正式签名。
            revision = (old["code"] == 16 and data["code"] == 17
                        and old["version"] == data["version"] == "2.0.0"
                        and old.get("min_code") == data.get("min_code") == 16
                        and data.get("notify") is True)
            need(revision or (data["code"] >= old["code"] and (data["code"] == old["code"]
                 or safe_version(data) > safe_version(old))), "不能回退到更早的版本。")
        valid_notes(data["notes"])
        verify_files(source, data, self.jar)
        check_destination(self.root, data)
        if not (self.root / str(data["code"])).exists():
            disk_ready(self.root, sum(data[k]["bytes"] for k in release.FILES))
        activate(source, self.root)
        self.record(data, "offline")
        return {"code": data["code"], "version": data["version"], "min_code": data.get("min_code", 0)}

    def request(self, op, params):
        need(isinstance(op, str) and op in METHODS and isinstance(params, dict)
             and set(params) == set(METHODS[op]), "请求内容不完整。")
        method = {
            "publisher": self.status, "publisher-start": self.start, "publisher-chunk": self.chunk,
            "publisher-check": self.check, "publisher-discard": self.discard,
            "publisher-apply": self.apply, "publisher-rollout": self.advance, "publisher-policy": self.policy
        }[op]
        with self.lock():
            return method(**params)


def limited_error(exc):
    message = str(exc)
    if (not message or len(message) > 220 or "/" in message or "\\" in message
            or not re.search(r"[\u4e00-\u9fff]", message)):
        return "发布数据有误，请重新选择文件并核对版本。"
    return message


def rpc(app, request, key):
    try:
        need(isinstance(request, dict) and set(request) == {"op", "params", "key"}
             and isinstance(request["key"], str)
             and secrets.compare_digest(request["key"].encode(), key.encode()), "请求未通过验证。")
        return {"ok": app.request(request["op"], request["params"])}
    except Conflict as exc:
        return {"error": limited_error(exc), "status": 409}
    except (ValueError, TypeError, KeyError, SystemExit, zipfile.BadZipFile, struct.error) as exc:
        return {"error": limited_error(exc), "status": 400}
    except (OSError, subprocess.SubprocessError):
        return {"error": "安装包处理失败，请检查签名组件和磁盘空间后重试。", "status": 503}
    except Exception:
        print("发布请求异常，已隐藏内部详情。", file=sys.stderr, flush=True)
        return {"error": "发布服务暂不可用，请刷新核对上次操作。", "status": 503}


class Handler(socketserver.StreamRequestHandler):
    timeout = 10

    def handle(self):
        try:
            data = self.rfile.readline(LIMIT + 1)
            if len(data) > LIMIT or not data.endswith(b"\n"):
                return
            response = rpc(self.server.app, json.loads(data), self.server.key)
            encoded = encode(response)
            if len(encoded) < 256 * 1024:
                self.wfile.write(encoded)
        except (RecursionError, ValueError, OSError):
            return


def serve(app, preview=None):
    if preview:
        key = os.environ.get("TSS_PUBLISH_TEST_KEY", "")
        need(re.fullmatch(r"[a-f0-9]{64}", key), "测试凭据有误。")
        server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        store(preview / "port", str(server.server_address[1]).encode())
    else:
        need(SOCK.parent.resolve() == SOCK.parent, "套接字目录异常。")
        if SOCK.exists():
            need(SOCK.is_socket() and not SOCK.is_symlink(), "套接字路径异常。")
            # 正常重启优先使用 RuntimeDirectory 清理的目录，禁止覆盖仍在监听的进程。
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(1)
                try:
                    probe.connect(str(SOCK))
                except ConnectionRefusedError:
                    SOCK.unlink()
                else:
                    raise Conflict("发布助手已在运行。")
        server = socketserver.UnixStreamServer(str(SOCK), Handler)
        SOCK.chmod(0o660)
        key = ""
    with server:
        server.app, server.key = app, key
        server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description="题刷刷发布助手")
    commands = parser.add_subparsers(dest="command", required=True)
    service = commands.add_parser("serve", help="运行 Unix socket 服务")
    service.add_argument("--test-dir", type=Path, help="启用仅限测试目录的回环验收服务")
    activate_cli = commands.add_parser("activate", help="验证构建凭证和Android 安装包，原子启用公开清单")
    activate_cli.add_argument("source", type=Path, help="使用 release.py prepare 生成的目录")
    activate_cli.add_argument("proof", type=Path, help="构建电脑签发的 .tssproof 文件")
    for name, default in (("root", ROOT), ("state", STATE), ("public", PUBLIC), ("jar", JAR)):
        activate_cli.add_argument("--" + name, type=Path, default=default)
    commands.add_parser("check", help="仅验证运行环境、公钥和正式安装包，不更改清单")
    args = parser.parse_args()
    if args.command == "serve" and args.test_dir is not None:
        test = args.test_dir.resolve(strict=True)
        need(test.name.startswith("tss-web-publish-")
             and test.is_relative_to(Path(tempfile.gettempdir()).resolve())
             and not test.is_relative_to(ROOT) and test.joinpath(".isolated").read_bytes() == b"qa",
             "请使用隔离的临时测试目录。")
        pub = Publisher(test / "releases", test / "state", test / "public.pem", test / "apksigner.jar")
        serve(pub, test)
    elif args.command == "serve":
        serve(Publisher())
    elif args.command == "check":
        app = Publisher()
        info, _ = app.current()
        from web_publish_sign import openssl
        need(openssl("pkey", "-pubin", "-in", app.public, "-noout"), "独立发布公钥未安装。")
        verify_files(app.root / str(info["code"]), info, app.jar)
        print("当前Android 程序、APK 签名与独立发布公钥校验通过。")
    else:
        app = Publisher(args.root, args.state, args.public, args.jar)
        with app.lock():
            print(json.dumps(app.offline(args.source.resolve(strict=True), args.proof), ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (Conflict, ValueError, TypeError, KeyError, OSError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        raise SystemExit(limited_error(exc)) from exc
