"""用编译后的本机客户端和合成题验证手机交互，不读取个人数据库。"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile
from ui_smoke_test import instance


def verify(exe, shots):
    with tempfile.TemporaryDirectory(prefix="tss-interface-") as folder:
        with instance(exe, Path(folder), "", "client") as base:
            command = ["node", str(Path(__file__).with_suffix(".cjs")), base]
            if shots:
                command.append(str(shots.resolve()))
            subprocess.run(command, check=True, timeout=175, env={
                **os.environ, "NO_PROXY": "localhost,127.0.0.1",
            })


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--shots", type=Path)
    args = parser.parse_args()
    verify(args.exe.resolve(strict=True), args.shots)
