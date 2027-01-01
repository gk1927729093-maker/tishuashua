"""题刷刷Android 发布凭证。仅由构建电脑保管独立私钥，网页与服务器只接收签名。

双击或无参数运行可选择已签名的 APK。脚本模式可用 init 和 sign，见 --help。
签名只确认发布者认可的安装文件，不会运行安装包，也不依赖 Android 私钥。
"""
from pathlib import Path
import argparse
import base64
import binascii
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
import release

APP = "com.tishuashua.app"
FORMAT = "tishuashua-android-v2"
LIMIT = 300 * 1024**2
HEX = re.compile(r"[0-9a-f]{64}")


def need(condition, message):
    if not condition:
        raise ValueError(message)


def openssl_path():
    specified = os.environ.get("TSS_PUBLISH_OPENSSL")
    if specified:
        path = Path(specified)
    elif os.name == "nt":
        path = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git/usr/bin/openssl.exe"
    else:
        path = Path("/usr/bin/openssl")
    need(path.is_absolute() and path.is_file(), "找不到 OpenSSL 3，请设置 TSS_PUBLISH_OPENSSL 的绝对路径。")
    return str(path)


def openssl(*args):
    result = subprocess.run([openssl_path(), *map(str, args)], timeout=15,
                            stdin=subprocess.DEVNULL, capture_output=True,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return result.returncode == 0


def default_dir():
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "Tishuashua" / "Publisher"
    return Path.home() / ".local/share/tishuashua/publisher"


def create_keys(directory):
    directory = Path(directory)
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    need(not directory.is_symlink(), "请使用独立的本机目录。")
    private, public = directory / "private.pem", directory / "public.pem"
    need(not any(p.exists() or p.is_symlink() for p in (private, public)),
         "此目录已有发布凭证，请保留原有密钥。")
    with tempfile.TemporaryDirectory(dir=directory) as d:
        src = Path(d) / "private.pem"
        dst = Path(d) / "public.pem"
        need(openssl("genpkey", "-algorithm", "ED25519", "-out", src) and
             openssl("pkey", "-in", src, "-pubout", "-out", dst),
             "无法生成独立发布密钥，请确认使用 OpenSSL 3。")
        for origin, target in ((src, private), (dst, public)):
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
            with os.fdopen(fd, "wb") as f, origin.open("rb") as source:
                shutil.copyfileobj(source, f)
    return public


def payload(body):
    return json.dumps(body, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("ascii")


def validate_signature(proof, public):
    need(isinstance(proof, dict) and set(proof) == {
        "format", "version", "code", "android", "signature"
    } and proof["format"] == FORMAT, "请使用题刷刷构建工具生成的 .tssproof 发布凭证。")
    for name in release.FILES:
        file = proof[name]
        need(isinstance(file, dict) and set(file) == {"sha256", "bytes"}
             and isinstance(file["sha256"], str) and HEX.fullmatch(file["sha256"])
             and type(file["bytes"]) is int and 0 < file["bytes"] <= LIMIT,
             "发布凭证内的文件信息不完整。")
    release.validate(dict(version=proof["version"], code=proof["code"], notes=["预检"]))
    body = proof.copy()
    encoded = body.pop("signature")
    message = "发布凭证签名无效，请使用这台服务器信任的构建电脑重新生成。"
    need(isinstance(encoded, str) and len(encoded) == 88, message)
    try:
        signature = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError(message) from exc
    need(len(signature) == 64 and base64.b64encode(signature).decode() == encoded, message)
    with tempfile.TemporaryDirectory() as d:
        src, sig = Path(d) / "body", Path(d) / "signature"
        src.write_bytes(payload(body))
        sig.write_bytes(signature)
        need(openssl("pkeyutl", "-verify", "-pubin", "-rawin", "-inkey", public,
                     "-in", src, "-sigfile", sig), message)
    return body


def manifest_package(data):
    """提取 Android 根 manifest 上无命名空间的 package。"""
    error = "APK 未声明正确的题刷刷包名。"
    try:
        kind, pos, total = struct.unpack_from("<HHI", data)
        need(kind == 3 and 8 <= pos <= total == len(data), error)
        pool = None
        while pos < total:
            kind, header, size = struct.unpack_from("<HHI", data, pos)
            need(8 <= header <= size <= total - pos, error)
            block = memoryview(data)[pos:pos + size]
            pos += size
            if kind == 1:
                need(pool is None, error)
                pool = block
            elif kind == 0x0102:
                need(pool is not None and header >= 16, error)
                _, name, start, width, count = struct.unpack_from("<IIHHH", block, header)
                need(release._pool_string(pool, name) == "manifest" and width >= 20 and start >= 20
                     and header + start + width * count <= size, error)
                package = None
                for i in range(count):
                    ns, key, raw, length, _, tag, value = struct.unpack_from(
                        "<IIIHBBI", block, header + start + i * width)
                    if ns == 0xffffffff and release._pool_string(pool, key) == "package":
                        need(package is None and length == 8 and tag == 3, error)
                        package = release._pool_string(pool, value)
                        need(raw == 0xffffffff or release._pool_string(pool, raw) == package, error)
                need(package == APP, error)
                return package
    except (struct.error, UnicodeDecodeError) as exc:
        raise ValueError(error) from exc
    raise ValueError(error)


def inspect_apk(apk):
    with zipfile.ZipFile(apk) as z:
        entries = z.infolist()
        need(0 < len(entries) <= 20000 and len({e.filename for e in entries}) == len(entries)
             and sum(e.file_size for e in entries) <= 600 * 1024**2
             and all(not e.flag_bits & 1 and e.file_size <= LIMIT for e in entries),
             "APK 的内部文件大小、加密状态或重复路径异常。")
        need(z.getinfo("AndroidManifest.xml").file_size <= 4 * 1024**2 and
             all(z.getinfo(path).file_size <= 120 * 1024**2
                 for path in ("lib/arm64-v8a/libtishuashua.so", "classes.dex")),
             "APK 的应用清单或核心程序超过预检资源上限。")
        manifest = z.read("AndroidManifest.xml")
        manifest_package(manifest)
        return release.manifest_version(manifest)


def build_proof(apk, directory):
    public, private = directory / "public.pem", directory / "private.pem"
    need(public.is_file() and private.is_file() and not private.is_symlink(),
         "本机没有发布密钥。请在已授权的构建电脑上生成凭证。")
    android = release.metadata(apk)
    version, code = inspect_apk(apk)
    body = dict(format=FORMAT, version=version, code=code, android=android)
    release.validate(dict(version=version, code=code, notes=["校验"]))
    release.verify_versions(body, apk)
    need(android == release.metadata(apk),
         "校验时文件发生变化，请等待构建完成。")
    with tempfile.TemporaryDirectory() as d:
        src, sig = Path(d) / "body", Path(d) / "signature"
        src.write_bytes(payload(body))
        need(openssl("pkeyutl", "-sign", "-rawin", "-inkey", private, "-in", src, "-out", sig),
             "无法生成签名，请检查发布密钥及 OpenSSL 版本。")
        proof = dict(body, signature=base64.b64encode(sig.read_bytes()).decode("ascii"))
    validate_signature(proof, public)
    return proof


def save_proof(apk, directory, out=None):
    proof = build_proof(apk, directory)
    out = out or apk.with_suffix(".tssproof")
    need(out.suffix.lower() == ".tssproof" and not out.is_symlink(), "凭证文件后缀应为 .tssproof。")
    encoded = payload(proof) + b"\n"
    if out.exists():
        need(out.is_file() and out.stat().st_size == len(encoded) and out.read_bytes() == encoded,
             "目标已存在且内容不同，请另选保存位置。")
    else:
        with out.open("xb") as f:
            f.write(encoded)
    return out


def dialog():
    import tkinter as tk
    from tkinter import filedialog, messagebox
    root = tk.Tk()
    root.withdraw()
    try:
        apk = filedialog.askopenfilename(title="选择已签名的题刷刷 Android 安装包",
                                         filetypes=[("Android 安装包", "*.apk")])
        if not apk:
            return
        target = filedialog.asksaveasfilename(title="保存Android 发布凭证", defaultextension=".tssproof",
                                              initialdir=str(Path(apk).parent),
                                              initialfile=Path(apk).with_suffix(".tssproof").name,
                                              filetypes=[("题刷刷发布凭证", "*.tssproof")])
        if not target:
            return
        if messagebox.askokcancel("核对安装文件", f"确认安装包来自你信任的构建环境？\n\n{apk}"):
            result = save_proof(Path(apk), default_dir(), Path(target))
            messagebox.showinfo("凭证已生成", f"{result}\n\n在网页发布中心选中 APK 和此凭证。请勿上传私钥。")
    except (Exception, SystemExit) as exc:
        messagebox.showerror("未生成凭证", str(exc))
    finally:
        root.destroy()


def main():
    if len(sys.argv) == 1:
        dialog()
        return
    parser = argparse.ArgumentParser(description="题刷刷Android 发布凭证")
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init", help="首次建立独立的本机密钥")
    sign = sub.add_parser("sign", help="校验并生成Android 发布凭证")
    for p in (init, sign):
        p.add_argument("--key-dir", type=Path, default=default_dir())
    sign.add_argument("apk", type=Path)
    sign.add_argument("--out", type=Path)
    args = parser.parse_args()
    if args.command == "init":
        print("公钥已生成", create_keys(args.key_dir))
    else:
        print("发布凭证已生成", save_proof(args.apk, args.key_dir, args.out))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        raise SystemExit(str(exc)) from exc
