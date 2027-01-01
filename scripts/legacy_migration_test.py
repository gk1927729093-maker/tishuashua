"""使用合成清单和本机回环服务，核对 v0.8.3 强制迁移及撤回。

python -B scripts/legacy_migration_test.py <服务端程序>
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import tempfile
import time

from required_update_test import HOST, fetch
from study_sync_test import provision, running


def verify(exe, work):
    legacy = work / "latest.json"
    android = work / "android.json"
    migration = work / "migration.json"
    old = {
        "version": "0.8.3", "code": 15, "min_code": 15, "published": "2026-12-30",
        "notify": True, "notes": ["旧版更新通道"],
        "android": {"bytes": 4500000, "sha256": "a" * 64},
        "windows": {"bytes": 8700000, "sha256": "b" * 64},
    }
    current = {
        "version": "2.0.0", "code": 17, "min_code": 16, "published": "2026-12-30",
        "notify": True, "notes": ["请直接覆盖安装。无需卸载或清空错题本。"],
        "android": {"bytes": 4600000, "sha256": "c" * 64},
    }
    bridge = dict(current, windows=old["windows"])
    legacy.write_text(json.dumps(old), encoding="utf-8")
    android.write_text(json.dumps(current), encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith("TISHUA_")}
    env.update(TISHUA_HOST=HOST, TISHUA_CLOUD_ONLY="1", TISHUA_CLOUD_TOKEN="",
               TISHUA_DB=str(work / "cloud.db"), TISHUA_RELEASE_FILE=str(legacy))
    owner = {"username": "本地迁移验收", "password": secrets.token_hex(12)}
    provision(exe, env, owner)
    with running(exe, work, env) as port:
        url = f"http://{HOST}:{port}"
        assert fetch(url, "cloud/update", 200, version=15) == old
        token = fetch(url, "cloud/login", 200, owner, version=15)["token"]
        assert fetch(url, "cloud/banks", 200, version=15, token=token)["banks"] == []

        migration.write_text(json.dumps(bridge), encoding="utf-8")
        assert fetch(url, "cloud/update", 200, version=15) == bridge
        started = time.monotonic()
        assert fetch(url, "cloud/update?after=15", 200, version=15) == bridge
        assert time.monotonic() - started < 4, "应立即告知更新，无需进入长轮询等待"
        anonymous = fetch(url, "cloud/update", 200)
        assert "min_code" not in anonymous and anonymous["windows"] == old["windows"]
        # 首个 2.0.0 构建能收到同版本补包，同时仍满足最低版本。
        assert fetch(url, "cloud/update?platform=android&after=16", 200, version=16) == current
        assert fetch(url, "cloud/update?platform=android", 200, version=17) == current
        assert "windows" not in fetch(url, "cloud/update?platform=android", 200)
        print("旧端收到兼容的双字段升级清单，长轮询即时返回，新端仅收到 Android 包。")

        fetch(url, "cloud/login", 426, owner, version=15)
        fetch(url, "cloud/banks", 426, token=token, version=15)
        fetch(url, "cloud/public", 426, token=token, version=15)
        fetch(url, "cloud/study", 426, {"after": 0, "events": []}, token=token, version=15)
        for code in (16, 17):
            assert fetch(url, "cloud/banks", 200, token=token, version=code)["banks"] == []
            assert fetch(url, "cloud/public", 200, token=token, version=code)["total"] == 0
        print("旧版受限，2.0.0 构建 16 和 17 都可沿用原登录访问题库与广场。")

        migration.unlink()
        assert fetch(url, "cloud/update", 200, version=15) == old
        assert fetch(url, "cloud/banks", 200, token=token, version=15)["banks"] == []
        assert fetch(url, "cloud/update?platform=android", 200, version=16) == current
        assert json.loads(legacy.read_bytes()) == old and json.loads(android.read_bytes()) == current
        print("撤回临时迁移清单后，旧通道恢复至 v0.8.3，独立 Android 通道保持 v2.0.0。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("请启用 Python 断言。")
    with tempfile.TemporaryDirectory(prefix="tss-legacy-migration-") as folder:
        verify(str(args.exe.resolve(strict=True)), Path(folder))
