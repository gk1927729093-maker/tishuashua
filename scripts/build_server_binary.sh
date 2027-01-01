#!/usr/bin/env bash
# 构建可部署到 Linux 服务器（阿里云等）的静态二进制：x86_64，不依赖服务器上的 glibc / 动态库。
# 包含个人云服务的管理站。正式部署前请核对 deploy/README.md，另存为带版本号的文件。
# 产物：dist/tishuashua-server-x86_64-linux
#
# 做法：x86_64-unknown-linux-gnu 目标 + crt-static（glibc 静态链接），普通 Linux 上直接 cargo build 即可，无需交叉工具链。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MVP="$(cd "$HERE/.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/ts-target}"

cd "$MVP"
RUSTFLAGS="-C target-feature=+crt-static -C relocation-model=static" cargo build --locked --release --features web-admin --target x86_64-unknown-linux-gnu
mkdir -p "$MVP/dist"
cp -f "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/tishuashua" "$MVP/dist/tishuashua-server-x86_64-linux"
chmod +x "$MVP/dist/tishuashua-server-x86_64-linux"
ls -la "$MVP/dist/tishuashua-server-x86_64-linux"
file "$MVP/dist/tishuashua-server-x86_64-linux" || true
