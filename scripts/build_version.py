"""回归测试跟随当前构建版本。造旧库时仍显式指定归档版本。"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if (ROOT / "Cargo.toml").is_file():
    VERSION = re.search(r'(?m)^version = "([\d.]+)"', (ROOT / "Cargo.toml").read_text("utf-8"))[1]
    CODE = int(re.search(r"(?m)^build_info!\((\d+)\);", (ROOT / "src/api/updates.rs").read_text("utf-8"))[1])
else:
    # 个人服务器分发包不含 Rust 源码，仅附本次正式清单。
    manifest, = (ROOT / "docs").glob("v*/release.json")
    release = json.loads(manifest.read_bytes())
    VERSION, CODE = release["version"], release["code"]
    if manifest.parent.name != f"v{VERSION}" or type(CODE) is not int or CODE <= 0:
        raise ValueError("分发包中的版本目录与清单不一致")


def future_version(offset=1):
    prefix, patch = VERSION.rsplit(".", 1)
    return f"{prefix}.{int(patch) + offset}"
