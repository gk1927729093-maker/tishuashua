"""只读核对仓库内的发布资料、文档引用、受管文件边界和可选的正式 APK。"""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from build_version import CODE, ROOT, VERSION


def read_json(filename):
    return json.loads((ROOT / filename).read_text(encoding="utf-8-sig"))


def check(condition, detail):
    if not condition:
        raise ValueError(detail)


def verify_manifest(apk):
    manifest = read_json(f"docs/v{VERSION}/release.json")
    check(manifest == read_json("docs/website/release-example.json"), "官网预览清单与发布归档不一致")
    check((manifest["version"], manifest["code"]) == (VERSION, CODE), "Rust 与发布清单版本不一致")
    release = read_json(f"deploy/release-{VERSION}.json")
    check(all(manifest.get(k) == v for k, v in release.items()), "发布说明或最低版本不一致")
    android = manifest["android"]
    check(android["bytes"] > 0 and re.fullmatch("[0-9a-f]{64}", android["sha256"]), "安装包摘要格式错误")
    for file, name, number in (
        ("build_apk.sh", f'VERSION_NAME="{VERSION}"', f'VERSION_CODE="{CODE}"'),
        ("build_windows.ps1", f"$version = '{VERSION}'", f"$versionCode = {CODE}"),
    ):
        script = (ROOT / "android" / file).read_text("utf-8-sig")
        check({name, number}.issubset(script.splitlines()), f"{file} 中的版本号或构建号不匹配")
        check("--ks-pass env:TSS_SIGN_PASS" in script and "--key-pass env:TSS_SIGN_PASS" in script,
              f"{file} 未使用环境变量签名")
        check(not re.search(r"--(?:ks|key)-pass\s+pass:", script), f"{file} 存在明文签名参数")
    if apk:
        check(apk.stat().st_size == android["bytes"], "APK 大小与正式版不同")
        digest = hashlib.sha256()
        with apk.open("rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        check(digest.hexdigest() == android["sha256"], "APK 摘要与正式版不同")
        print("APK 字节数和 SHA-256 与正式清单一致。")
    return manifest


def check_tracked_files():
    if not (ROOT / ".git").exists():
        print("当前是无 Git 元数据的源码目录，跳过暂存文件检查。")
        return None
    files = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode("utf-8")
    paths = set(filter(None, files.split("\0")))
    blocked = re.compile(
        r"(^|/)(?:\.env(?:\..+)?|id_(?:rsa|ed25519).*|credentials\.json|\.npmrc)$"
        r"|(^|/)(?:target|dist|node_modules|secrets|backups|__pycache__)/"
        r"|\.(?:apk|aab|exe|keystore|jks|pfx|p12|key|pem|token|log|zip|db(?:-.*)?|sqlite3?(?:-.*)?)$",
        re.I,
    )
    bad = sorted(p for p in paths if blocked.search(p) and Path(p).name != ".env.example")
    check(not bad, f"以下文件可能包含本地数据或构建产物，请复核 {bad}")
    print(f"已核对 Git 中 {len(paths)} 个文件的路径。")
    return paths


def check_docs(paths):
    files = [ROOT / n for n in ("README.md", "CHANGELOG.md", "USER_GUIDE.md", "SECURITY.md")]
    for folder in ("docs", "deploy"):
        files.extend(sorted((ROOT / folder).rglob("*.md")))
    files.append(ROOT / f"docs/v{VERSION}/图文指南.html")
    count = 0
    for doc in files:
        text = doc.read_text("utf-8-sig")
        links = re.findall(r"\[[^\]\n]*\]\(([^)\s]+)\)", text)
        links.extend(re.findall(r'(?:src|href)="([^"]+)"', text))
        for link in links:
            url = urlsplit(link)
            if url.scheme or url.netloc or not url.path:
                continue
            target = (doc.parent / unquote(url.path)).resolve()
            check(target.is_relative_to(ROOT) and target.exists(),
                  f"{doc.relative_to(ROOT)} 的本地链接失效或超出项目范围 {link}")
            if paths is not None and target.is_file():
                check(target.relative_to(ROOT).as_posix() in paths, f"文档引用了未收录文件 {link}")
            count += 1
    print(f"已核对 {len(files)} 份文档中的 {count} 个本地文件或目录引用。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", type=Path, help="和本次归档正式清单比对的 APK 文件")
    args = parser.parse_args()
    release = verify_manifest(args.apk)
    check_docs(check_tracked_files())
    subprocess.run([sys.executable, "scripts/changelog.py", "--date", release["published"],
                    "--manifest", "docs/website/release-example.json", "--check"], cwd=ROOT, check=True)
    print(f"题刷刷 v{VERSION}，构建 {CODE}，发布资料检查完成。")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f"检查失败。{exc}") from exc
