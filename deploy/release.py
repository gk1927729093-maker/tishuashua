"""准备并原子发布 Android 更新。只处理校验后的 APK 与公开清单。"""
from pathlib import Path
from datetime import datetime, timedelta, timezone
import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import tempfile
import zipfile


FILES = {"android":"android.apk"}
LATEST = "android.json"
ROLLOUT = "android-rollout.json"


def checked(condition, reason):
    if not condition:
        raise SystemExit(reason)


def metadata(path):
    checked(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= 300 * 1024**2, "文件大小或路径异常")
    digest=hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024*1024),b""):
            digest.update(chunk)
    return dict(bytes=path.stat().st_size,sha256=digest.hexdigest())


def validate(info):
    checked(isinstance(info,dict) and {"version","code","notes"}<=info.keys(), "清单缺少版本、编码或更新说明")
    checked(isinstance(info["version"],str) and
            re.fullmatch(r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}",info["version"]), "无效版本号")
    checked(type(info["code"]) is int and 16<=info["code"]<2100000000, "无效版本编码")
    minimum=info.get("min_code",0)
    checked(type(minimum) is int and 0<=minimum<=info["code"], "min_code 必须是 0 到 code 之间的整数")
    checked(isinstance(info["notes"], list) and 0<len(info["notes"])<=12 and
            all(isinstance(n,str) and n.strip() and len(n)<=180 for n in info["notes"]), "请提供 1 至 12 条简短更新说明")
    return minimum


def _pool_string(pool, index):
    """读取 Android 二进制 XML 字符串池中的一项，兼容 UTF-8 和 UTF-16。"""
    error = "APK 的 AndroidManifest.xml 字符串池异常"
    header = struct.unpack_from("<H", pool, 2)[0]
    count, styles, flags, start, styles_at = struct.unpack_from("<5I", pool, 8)
    end = styles_at or len(pool)
    checked(header >= 28 and index < count and header + 4 * (count + styles) <= start < end <= len(pool), error)
    pos = start + struct.unpack_from("<I", pool, header + 4 * index)[0]
    utf8 = bool(flags & 0x100)
    width, fmt, high_bit = (1, "<B", 0x80) if utf8 else (2, "<H", 0x8000)

    def length():
        nonlocal pos
        first = struct.unpack_from(fmt, pool, pos)[0]
        pos += width
        if first & high_bit:
            rest = struct.unpack_from(fmt, pool, pos)[0]
            pos += width
            return ((first & (high_bit - 1)) << (width * 8)) | rest
        return first

    # UTF-8 先存 UTF-16 码元数，再存字节数。UTF-16 只存码元数。
    if utf8:
        length()
    size = length() * width
    checked(pos + size + width <= end and pool[pos + size:pos + size + width] == bytes(width), error)
    return bytes(pool[pos:pos + size]).decode("utf-8" if utf8 else "utf-16-le")


def manifest_version(data):
    """只读取 APK 根元素中实际编译的 android:versionName 和 android:versionCode。"""
    error = "无法识别 APK 的二进制 AndroidManifest.xml"
    try:
        kind, pos, total = struct.unpack_from("<HHI", data)
        checked(kind == 0x0003 and 8 <= pos <= total == len(data), error)
        pool = None
        while pos < total:
            kind, header, size = struct.unpack_from("<HHI", data, pos)
            checked(8 <= header <= size <= total - pos, error)
            block = memoryview(data)[pos:pos + size]
            pos += size
            if kind == 0x0001:  # RES_STRING_POOL_TYPE
                checked(pool is None, error)
                pool = block
            elif kind == 0x0102:  # RES_XML_START_ELEMENT_TYPE
                checked(pool is not None and header >= 16, error)
                _, name, start, width, count = struct.unpack_from("<IIHHH", block, header)
                checked(_pool_string(pool, name) == "manifest" and start >= 20 and width >= 20
                        and header + start + width * count <= size, error)
                values = {}
                for i in range(count):
                    ns, key, _, length, _, tag, value = struct.unpack_from(
                        "<IIIHBBI", block, header + start + i * width)
                    if ns == 0xffffffff or _pool_string(pool, ns) != "http://schemas.android.com/apk/res/android":
                        continue
                    attr = _pool_string(pool, key)
                    if attr not in ("versionCode", "versionCodeMajor", "versionName"):
                        continue
                    checked(length == 8 and attr not in values, error)
                    if attr == "versionName":
                        checked(tag == 0x03, "APK 的 versionName 必须是直接写入的版本字符串")
                        values[attr] = _pool_string(pool, value)
                    else:
                        checked(tag in (0x10, 0x11), "APK 的版本编码必须是整数")
                        values[attr] = value
                checked("versionName" in values and "versionCode" in values, "APK 未声明完整版本信息")
                return values["versionName"], (values.get("versionCodeMajor", 0) << 32) | values["versionCode"]
    except (struct.error, UnicodeDecodeError) as exc:
        raise SystemExit(error) from exc
    raise SystemExit(error)


def verify_versions(info, apk):
    """准备和激活时独立复核，防止仅修改清单就把旧包发布为新版本。"""
    version, code = info["version"], info["code"]
    marker = f"TSS-RELEASE:{version}:{code};".encode("ascii")
    health = f"tishuashua-{version}".encode("ascii")

    def verify_binary(binary, platform):
        tags = set(re.findall(rb"TSS-RELEASE:[0-9]+\.[0-9]+\.[0-9]+:[0-9]+;", binary))
        checked(health in binary and tags == {marker}, f"{platform} 内置版本与清单 {version} ({code}) 不符")

    try:
        with zipfile.ZipFile(apk) as package:
            checked(package.testzip() is None, "APK 内部文件校验失败")
            actual = manifest_version(package.read("AndroidManifest.xml"))
            checked(actual == (version, code),
                    f"APK 实际版本 {actual[0]} ({actual[1]}) 与清单 {version} ({code}) 不符")
            checked(version.encode("ascii") in package.read("classes.dex"), "请检查 APK 启动器版本")
            verify_binary(package.read("lib/arm64-v8a/libtishuashua.so"), "Android 服务")
    except (zipfile.BadZipFile, KeyError) as exc:
        raise SystemExit("APK 安装包损坏或缺少必要文件") from exc


def prepare(args):
    info=json.loads(args.notes.read_text(encoding="utf-8-sig"))
    minimum=validate(info)
    # 清单显式设置最低编码，新通道后续默认普通更新。
    checked(set(info)-{"min_code"}=={"version","code","notes"}, "清单只允许版本、编码、说明和可选的最低版本编码")
    v=info["version"]
    apk=args.dist/f"题刷刷-v{v}.apk"
    verify_versions(info, apk)
    info["published"]=datetime.now(timezone(timedelta(hours=8))).date().isoformat()
    info["notify"]=bool(args.notify or minimum>0)
    args.out.mkdir(mode=0o700,parents=True,exist_ok=False)
    dest=args.out/FILES["android"]
    shutil.copyfile(apk,dest)
    info["android"]=metadata(dest)
    (args.out/"release.json").write_text(json.dumps(info,ensure_ascii=False,indent=2)+"\n",encoding="utf8")
    print("已生成发布文件",args.out)


def activate(args):
    source=args.source.resolve(strict=True)
    dest=args.root
    data=(source/"release.json").read_bytes()
    checked(len(data)<16384,"版本说明过长")
    info=json.loads(data)
    minimum=validate(info)
    checked(set(info)-{"min_code"}=={"version","code","notes","notify","published","android"}
        and type(info["notify"]) is bool and isinstance(info["published"],str)
        and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}",info["published"]), "更新清单字段错误")
    # 独立执行激活时也要开启强制更新提醒。无需调整的旧清单原样发布。
    if minimum>0 and not info["notify"]:
        info["notify"]=True
        data=(json.dumps(info,ensure_ascii=False,indent=2)+"\n").encode("utf8")
        checked(len(data)<16384,"版本说明过长")
    for key,name in FILES.items():
        checked(info[key]==metadata(source/name),name+" 的实际校验值不符")
    verify_versions(info, source/FILES["android"])
    checked(dest.is_absolute() and dest.resolve()==dest,"目录不得跳转")
    if not dest.exists():
        dest.mkdir(mode=0o755)
        dest.chmod(0o755)
    target=dest/str(info["code"])
    latest=dest/LATEST
    if latest.exists():
        old=json.loads(latest.read_bytes())
        checked(info["code"]>=old["code"],"拒绝发布更低的版本")
        if info["code"]==old["code"]:
            checked(all(info[a]==old[a] for a in ("version","android")),"同一版本编码不能指向不同文件")
            # 避免误用启用强制更新之前的同版文件，导致旧客户端重新获得在线权限。
            checked(not old.get("min_code",0) or "min_code" in info,"同版撤回强制更新请明确设置 min_code=0")
    if target.exists():
        checked(not target.is_symlink() and all(metadata(target/name)==info[k] for k,name in FILES.items()),
                "现有安装文件不相同，请提高版本编码")
    else:
        folder=Path(tempfile.mkdtemp(prefix=".prepare-",dir=dest))
        try:
            for k,name in FILES.items():
                dst=folder/name
                shutil.copyfile(source/name,dst)
                checked(metadata(dst)==info[k],"安装文件复核失败")
                dst.chmod(0o644)
            folder.chmod(0o755)
            folder.rename(target)
        finally:
            if folder.exists():
                for name in FILES.values():
                    (folder/name).unlink(missing_ok=True)
                folder.rmdir()
    with tempfile.NamedTemporaryFile(dir=dest,delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    temp=Path(f.name)
    temp.chmod(0o644)
    temp.replace(latest)
    policy=f"强制更新，最低版本编码 {minimum}" if minimum else ("开启提醒" if info["notify"] else "仅手动检查")
    print("发布完成",info["version"],policy)


if __name__=="__main__":
    p=argparse.ArgumentParser()
    sub=p.add_subparsers(dest="action",required=True)
    a=sub.add_parser("prepare")
    a.add_argument("notes",type=Path)
    a.add_argument("dist",type=Path)
    a.add_argument("out",type=Path)
    a.add_argument("--notify",action="store_true")
    b=sub.add_parser("activate")
    b.add_argument("source",type=Path)
    b.add_argument("--root",type=Path,default=Path("/opt/tishuashua/releases"))
    opts=p.parse_args()
    (prepare if opts.action=="prepare" else activate)(opts)
