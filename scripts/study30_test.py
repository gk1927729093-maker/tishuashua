"""启动临时离线客户端，验证背题记录、无提示复测、朗读及练习设置。"""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

sys.dont_write_bytecode = True
from ui_smoke_test import instance


def verify(exe, source, shots):
    with tempfile.TemporaryDirectory(prefix="tss-study30-") as directory:
        root = Path(directory)
        client = shutil.copyfile(exe, root / "preview.exe")
        env = {k: v for k, v in os.environ.items() if not k.startswith("TISHUA_")}
        env.update(LOCALAPPDATA=directory, NO_PROXY="localhost,127.0.0.1",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   TSS_SOURCE="1" if source else "0")
        with patch.dict(os.environ, env, clear=True), instance(client, root, "", "client") as base:
            command = ["node", str(Path(__file__).with_suffix(".cjs")), base]
            if shots:
                command.append(str(shots.resolve()))
            subprocess.run(command, check=True, timeout=180)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--source", action="store_true", help="本机回环客户端直接加载工作区内的静态文件")
    parser.add_argument("--shots", type=Path)
    args = parser.parse_args()
    verify(args.exe.resolve(strict=True), args.source, args.shots)
