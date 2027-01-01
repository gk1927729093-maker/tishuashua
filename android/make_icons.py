"""重新构建应用图标。使用 Node.js 的 sharp 打包各密度资源。"""
import subprocess
from pathlib import Path

if __name__ == "__main__":
    subprocess.run(["node", str(Path(__file__).with_name("build_icons.cjs"))], check=True)
