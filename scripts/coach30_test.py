"""验证今日备考、无提示复测与作答分析。"""
import argparse
from pathlib import Path
from memo_timer_test import verify

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("--shots", type=Path)
    args = parser.parse_args()
    verify(args.exe.resolve(strict=True), args.shots, __file__)
