#!/usr/bin/env bash
# 在 Linux 服务器（阿里云 ECS 等）上安装「题刷刷云题库」服务（systemd，开机自启、崩溃自动拉起）
#
# 用法（在服务器上，用 root）：
#   sudo bash deploy_cloud_server.sh [二进制路径] [端口] [访问令牌]
#
#   - 二进制默认：本脚本同目录下的 tishuashua-server-x86_64-linux
#   - 端口默认：3000（阿里云安全组 / 服务器防火墙需要放行这个 TCP 端口）
#   - 访问令牌默认：自动生成一个随机令牌并打印出来；App「我的 → 云题库」里要填同一个令牌
#
# 装好后的位置：
#   /opt/tishuashua/tishuashua                程序
#   /var/lib/tishuashua/tishuashua.db         数据库（题库数据；备份这个文件即可）
#   /etc/tishuashua/cloud.env                 环境变量（端口、访问令牌）
#   /etc/systemd/system/tishuashua-cloud.service
set -euo pipefail

# 此脚本仅供旧式共享令牌部署。避免覆盖私有版二进制并意外开放完整应用。
if [ -e /etc/systemd/system/tishuashua.service ] || [ -e /usr/local/bin/tishuashua-admin ]; then
  echo "此主机已配置设备配对版，请按 deploy/README.md 更新服务。"
  exit 1
fi

BIN_SRC="${1:-$(cd "$(dirname "$0")" && pwd)/tishuashua-server-x86_64-linux}"
PORT="${2:-3000}"
TOKEN="${3:-}"
APP_DIR=/opt/tishuashua
DATA_DIR=/var/lib/tishuashua
ENV_DIR=/etc/tishuashua
ENV_FILE=$ENV_DIR/cloud.env
SERVICE=/etc/systemd/system/tishuashua-cloud.service

if [ "$(id -u)" != "0" ]; then echo "请用 root 运行：sudo bash $0"; exit 1; fi
if [ ! -f "$BIN_SRC" ]; then echo "找不到二进制：$BIN_SRC"; exit 1; fi
if [ -z "$TOKEN" ]; then
  TOKEN="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
fi

id -u tishuashua >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin tishuashua
mkdir -p "$APP_DIR" "$DATA_DIR" "$ENV_DIR"
install -m 0755 "$BIN_SRC" "$APP_DIR/tishuashua"
chown -R tishuashua:tishuashua "$DATA_DIR"

cat > "$ENV_FILE" <<EOF
PORT=$PORT
TISHUA_HOST=0.0.0.0
TISHUA_DB=$DATA_DIR/tishuashua.db
TISHUA_CLOUD_TOKEN=$TOKEN
EOF
chmod 600 "$ENV_FILE"

cat > "$SERVICE" <<EOF
[Unit]
Description=Tishuashua Cloud Bank Server (题刷刷云题库)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=tishuashua
Group=tishuashua
EnvironmentFile=$ENV_FILE
ExecStart=$APP_DIR/tishuashua
WorkingDirectory=$DATA_DIR
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable tishuashua-cloud >/dev/null 2>&1 || true
systemctl restart tishuashua-cloud
sleep 1
systemctl --no-pager --lines=3 status tishuashua-cloud || true

IP="$(curl -s --max-time 3 ifconfig.me 2>/dev/null || true)"
if [ -z "$IP" ]; then IP="$(hostname -I 2>/dev/null | awk '{print $1}')"; fi
echo
echo "================ 部署完成 ================"
echo "服务器地址（App「我的 → 云题库」里填）： http://${IP:-<服务器公网IP>}:$PORT"
echo "访问令牌：                               $TOKEN"
echo "（阿里云安全组 / 服务器防火墙需要放行 TCP $PORT）"
echo "本机自检： curl -H 'X-Token: $TOKEN' http://127.0.0.1:$PORT/api/cloud/info"
