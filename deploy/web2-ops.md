# 题刷刷 Web 后台 2.0 维护手册

本手册适用于 v2.0.0 服务与 Android 客户端。Web 管理后台沿用 2.0，注册仍需邀请码。v0.8.3 及更早版本须升级至 v2.0.0。当前构建编码 17，最低编码 16。已安装 v2.0.0 的用户可照常使用，也可从官网覆盖安装修订版。旧客户端联网收到要求后停止使用，Android 可覆盖升级，Windows 版停更并保留本机数据。

[管理后台](https://akun.uno/tishuashua/admin/)　[站主使用说明](../docs/web-admin/使用说明.md)　[独立签发和发布](web_publish.md)　[验收记录](../docs/web-admin/上线验证.md)

## 运行位置

| 组件 | 线上位置与配置 |
| --- | --- |
| 主服务 | Linux x86_64 程序 安装在 `/opt/tishuashua/tishuashua`。使用 `web-admin` 功能编译。`tishuashua.service` 以同名用户运行，只监听 `127.0.0.1:18769`。 |
| 服务配置 | 保留原[服务单元](tishuashua.service)，把 [web2.conf](web2.conf) 放到 `/etc/systemd/system/tishuashua.service.d/`。主服务依赖发布服务，附加 `tss-publisher` 组以访问本机 socket。 |
| 账号和题库 | `/var/lib/tishuashua/cloud.db` 以及同目录的 SQLite 辅助文件。`TISHUA_CLOUD_ONLY=1`。目录权限 0700。 |
| 运维 | [web_ops.py](web_ops.py) 由 root 安装到 `/opt/tishuashua/web_ops.py`，权限 0644。后台按固定参数调用，不开放任意命令或数据库下载。 |
| 发布助手 | [tss-publisher.service](tss-publisher.service) 以独立用户运行。`/run/tss-publisher/publish.sock` 权限 0660。`/var/lib/tss-publisher` 权限 0700。发布助手不能读取账号数据库。 |
| 安装包 | `/opt/tishuashua/releases/` 顶层由发布助手管理。新通道使用 `android.json` 和可选的 `android-rollout.json`，编号 16 起只发布 `android.apk`。旧通道读取兼容清单 `migration.json`，原有 `latest.json`、安装包和编号只作历史留档。 |
| 介绍网站 | 网站资源来自 `/opt/tishuashua/website/current`，见[网站运维说明](README.md#公开介绍网站)。更新客户端与更新网站分别发布。 |
| 网关 | [题刷刷 Caddy 片段](tishuashua.caddyfile) 放在 `/etc/caddy/tishuashua.caddyfile`。现有主站配置引用此片段。不要用片段替换整份主站配置。 |
| 构建端 | 本机 `%LOCALAPPDATA%\Tishuashua\Publisher` 保存独立发布密钥。私钥仅留在受控构建电脑，另做离线加密备份。公钥的文件 SHA-256 为 `d1082877cd1c419f751d6c6f961a8608901753c19edd2ea6ad6e2bbf7b8427af`。 |

## 首次在新环境恢复时

1. 先备份现有文件、服务配置、发布目录和数据库，再恢复到隔离环境。保留现有域名 `akun.uno` 和路径前缀 `/tishuashua/`。如迁移域名，要同步调整 App 内置地址、来源校验和 Cookie 配置。正式服务不设置 `TISHUA_ADMIN_LOCAL_PORT` 或测试发布参数。
2. 主程序和配置应由 root 管理，主程序权限 0755，脚本和配置权限 0644。保留 `tishuashua`、`tss-publisher` 两个独立非登录用户。运维脚本路径固定，必须与 `TISHUA_OPS_TOOL` 一致。
3. 把 [web_publish.py](web_publish.py)、[web_publish_sign.py](web_publish_sign.py)、[release.py](release.py) 和构建电脑的 `public.pem` 放在 `/opt/tishuashua/publisher/`。此目录由 root 管理。还需要 Python 3.10 以上、OpenSSL 3、Android SDK Build Tools 的 `apksigner.jar` 和 Java 17。当前服务器使用该目录内单独放置的 `jre/bin/java`，不改系统默认 Java。服务器留档未附工具链与密钥。可参见 [Android 签名验证](https://developer.android.com/tools/apksigner)。
4. 恢复既有的正式安装包目录与清单。保留现有编号对应的原文件。安装服务单元和扩展配置，再运行 `systemctl daemon-reload`。检查两个服务在回环地址和 Unix socket 上能否协作。在更换网关片段后运行 `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`，通过后才重新加载 Caddy。
5. 首次启用新通道时，按[发布中心流程](web_publish.md)用发布助手校验并启用 Android 清单。核对 APK 下载地址、签名和独立凭证，确认 Android 下载可用、电脑版入口显示停更说明，再按[旧版强制升级](web_publish.md#旧版强制升级)核对兼容清单。已有正式清单时直接核对，无需重新发布。

## 只读检查

以下命令在服务器上执行。它们不会生成邀请码、写入学习记录或启用新版本。

```bash
systemctl is-active tishuashua tss-publisher caddy
systemctl show tishuashua tss-publisher -p NRestarts -p MemoryCurrent
cd /opt/tishuashua/publisher
runuser -u tss-publisher -- env TSS_PUBLISH_JAVA=/opt/tishuashua/publisher/jre/bin/java /usr/bin/python3 -I -B web_publish.py check
curl --fail --silent --show-error -H 'X-TSS-Version: 16' 'https://akun.uno/tishuashua/api/cloud/update?platform=android'
curl --fail --silent --show-error https://akun.uno/tishuashua/api/cloud/update
curl --fail --silent --show-error -H 'X-TSS-Version: 15' https://akun.uno/tishuashua/api/cloud/update
```

此次迁移时，核对三个响应均为 `code=17` 和 `min_code=16`。编码 16 的请求应可获取修订版，原有应用仍可正常使用。后续 Android 通道可独立升级。旧协议响应保留 `windows` 字段，不提供 Windows 2.0 安装程序。

在完整项目或服务端留档根目录运行 `python -B scripts/admin_web_public_test.py` 可检查线上资源与本地是否相同，以及匿名管理访问是否受到限制。资源比对针对当前部署，服务器日后升级时请用对应版本的文件。

## 备份和恢复

### 历史快照

- 2026 年 12 月 30 日 01:02（北京时间）已启用双端 v0.8.3，编码和最低编码均为 15。切换前的 SQLite 在线备份、原服务、原清单、新清单和构建凭证位于服务器 `/var/backups/tishuashua/pre-v083-20261229-wfn0cliv/`，目录名称采用 UTC 日期。校验文件为 `SHA256SUMS`。已检查数据库完整性和外键。官网原指向另存于 `/var/backups/tishuashua/pre-intro-20261229T170227Z-iwytz9af/`。服务端使用临时视图统计有效作答，不批量删除或重写原始学习事件。若需修正客户端，使用更高版本编码发版，保留旧目录。
- 2026 年 12 月 29 日 23:56（北京时间）发布 v0.8.2 客户端。发布助手全量启用版本 14，最低版本 14，提醒已开启。旧清单、新清单和构建凭证的备份保存在服务器 `/var/backups/tishuashua/pre-v082-20261229T155656Z-z8_hadzq/` 内。校验文件为 `SHA256SUMS`。此次未更换主服务、网关配置或业务数据库。若需调整强制策略，应在发布中心修改当前版本的策略，保留已发布的文件和编码。
- Web 后台 2.0 切换前的根用户备份为 `/var/backups/tishuashua/pre-web2-20261229T053947Z.CBpmrQcI/`，包括原 SQLite 一致性快照、服务端程序、网关配置、主服务单元、管理工具和发布清单。以该目录中的 `SHA256SUMS` 核对。已保留 v0.8.0 下载文件。

### 日常备份

- 日常快照在 `/var/lib/tishuashua/web-backups/`。北京时间每日 03:15 后检查当天任务，服务启动也会检查。自动备份保留最近 7 份，手动备份保留最近 3 份。两组分别轮换。站主可通过“服务器运维”再次校验。数据库快照不包含安装包、服务器配置或构建私钥。
- 备份使用 [SQLite 在线备份接口](https://www.sqlite.org/backup.html)。同机快照不能应对整机或磁盘损坏。若要异地保存，请先确定私有的加密存储目的地。没有将任何备份传到第三方。
- 出现异常时先保存当前程序、配置和新快照。核对哈希、`PRAGMA quick_check` 及 `PRAGMA foreign_key_check`。隔离验证恢复后的账号与邀请、停用和重置状态、作答事件、题库、公告以及新旧记录差异。恢复数据库之前先停写，再决定如何合并快照之后的变更。不要用旧库直接覆盖运行库。
- 网页故障可暂时从网关单独停用管理入口，保留原 App 在线接口、公告与下载地址。版本包故障时，优先用更高版本和编码发布修复。需要调整强制策略时先验证旧客户端兼容性，保留当前程序和已有数据。
