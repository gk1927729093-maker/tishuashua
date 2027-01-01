"""在移动端 Edge 和临时题库上验证定时背题。可用 --shots 目录保存截图。"""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.dont_write_bytecode = True
from ui_smoke_test import instance


def verify(exe, shots, suite=__file__):
    command = ["node", str(Path(suite).with_suffix(".cjs"))]
    with tempfile.TemporaryDirectory(prefix="tss-memo-") as folder:
        env = {k: v for k, v in os.environ.items() if not k.startswith("TISHUA_")}
        env.update(LOCALAPPDATA=folder, NO_PROXY="localhost,127.0.0.1",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        with patch.dict(os.environ, env, clear=True), instance(exe, Path(folder), "", "client") as base:
            command.append(base)
            if shots:
                command.append(str(shots.resolve()))
            subprocess.run(command, check=True, timeout=145)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--shots", type=Path)
    args = parser.parse_args()
    verify(args.exe.resolve(strict=True), args.shots)
