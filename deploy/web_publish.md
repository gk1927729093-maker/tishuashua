# 题刷刷发布中心

站主登录后台，在“系统”下打开 [发布中心](https://akun.uno/tishuashua/admin/#/publisher)，可以上传已签名的 Android 安装包和发布凭证、安排灰度、切换全量发布，以及修改当前正式版的更新要求。普通管理员没有发布权限。只想核对版本、下载安装包或查看 SHA-256 时，打开 [应用版本](https://akun.uno/tishuashua/admin/#/release) 即可。

**Android v2.5.2 已全量强制发布。** 当前正式编码与最低编码均为 24。用户可从更新弹窗或官网下载安装包，请提醒直接覆盖安装，保留原应用和错题本。v0.8.3 的旧通道仅识别双平台清单，仍使用 2.0.0 构建 17 作为迁移入口。从官网下载 2.5.2 可以省去这一步。Windows 客户端保持停用。

本次将本地体验版的界面调整与定时背题合并发布，跳过构建 23。正式构建使用 [2.5.2 说明](release-2.5.2.json)和[正式清单](../docs/v2.5.2/release.json)。[正式发布验收](../docs/v2.5.2/发布验收.md)记录升级和覆盖检查。发布凭证只在本机签发，不随公开包分发。下文中的 17 号文件用于保留旧版迁移配置，不能用它覆盖现行 Android 清单。

## 旧版强制升级

| 用途 | 文件与行为 |
| --- | --- |
| [Android 正式清单](https://akun.uno/tishuashua/api/cloud/update?platform=android) | `android.json` 正式版本为 v2.5.2，`code=24`、`min_code=24`。原构建 16 留档，后续版本由发布中心独立维护。 |
| [旧版兼容接口](https://akun.uno/tishuashua/api/cloud/update) | 旧客户端不带平台参数。使用独立的 `migration.json` 下发 v2.0.0，`code=17`、`min_code=16`。两条公开接口均可匿名读取。请求未携带 `X-TSS-Version` 时省略 `min_code`，验证强制策略时请传入旧版实际使用的 `X-TSS-Version: 15`。 |
| 原版存档 | `latest.json` 及编号 15 的文件仍对应 v0.8.3，保留原件供追溯，不覆盖成新版本。 |

旧协议需要 `windows` 字段才能识别更新清单。该字段仅用于兼容。`/tishuashua/releases/17/windows.exe` 只返回停更说明，不提供程序，不应上传同名可执行文件。Android 安装包路径为 `/tishuashua/releases/17/android.apk`。

此前的构建 17 修订保持版本名 v2.0.0。构建 17 可识别旧端本机缓存中的双平台更新记录，覆盖安装后无须等待联网即可解除旧拦截。保留编号 16 的 APK 和存档，不能用不同文件覆盖同一编号。当时构建 16 可选更新至 17。目前两者均须升级至 22。

先核实已签名 APK 可完整下载、停更说明可正常打开，再启用兼容清单。旧客户端需要联网接收更新要求，不能据此断言所有离线设备已经被拦截。新通道后续灰度和策略调整不替代旧协议兼容清单。

## 发布后续版本

1. 在已配置密钥的构建电脑上双击 [生成发布凭证.cmd](生成发布凭证.cmd)。选中本次构建的已签名 APK，保存对应的 `.tssproof`。这个步骤只在本机生成凭证。
2. 在“新建发布”里选择 APK 和凭证，也可以一起拖入。安装包上限为 300 MiB。版本号和版本编码都要高于正式版。不要上传 `private.pem`、Android 密钥库、密钥口令或构建目录。
3. 填写更新说明，每行一条，共 1 至 12 条，每条最多 180 字。选择全量后强制更新或推荐更新。点击“上传并预检”，等待服务端核验签名、包名、版本和文件摘要。**预检成功时，客户端仍使用原有发布策略。**
4. 在预检结果中复核版本编码、说明、更新策略和 APK 的 SHA-256。选择发布范围，点击“核对发布”，确认生效范围，输入站主密码。选“全量发布”会立即切换正式版。需要修改说明或更新策略时，先点“修改说明”再重新预检。
5. 刷新发布中心，核对顶部正式版或正在灰度的版本。全量发布后，到“应用版本”下载 APK，比对 SHA-256，再用已接入新通道的 Android 客户端手动检查更新。发布记录显示最近 12 次操作，站内“操作日志”可追溯操作账号。

上线前用同一份[版本说明](release-2.5.2.json)生成 App 和官网的更新记录。发布后按[官网维护说明](../docs/website/说明.md#同步更新记录)核对网页静态下载信息。下载正式 APK 后可用 `Get-FileHash -Algorithm SHA256 -LiteralPath .\android.apk` 比对原件。

## 灰度和强制更新

| 目的 | 操作与影响 |
| --- | --- |
| 先向部分设备推荐 | 选择 5%、10%、25%、50% 或 75%。服务按版本编码和网络出口分组，同一出口可能一起入选，换网后分组可能改变。比例指网络分组目标。低于正式版最低要求的客户端仍先收到正式版。 |
| 调整或暂停 | 调整范围或点“暂停”，再次验证站主密码。暂停后可恢复灰度。灰度期间沿用原有最低版本要求。 |
| 结束灰度 | 点击“结束灰度”会停止本次推荐，保留原正式版。已经安装的客户端不会自动回退，已拿到链接的用户仍能下载。相同编码只能复用字节完全一致的安装包。 |
| 转为正式版 | 在灰度卡片中选择“全量发布”并确认。强制更新把最低编码提高到新版编码，推荐更新保留原有最低编码。 |
| 修改当前正式版 | 没有草稿或灰度任务时，点击“修改更新策略”。可仅修订说明，也可以强制跟进当前版、保留原最低编码或解除全部强制要求。解除前需核对旧版与服务端的兼容性。 |

如果已全量发布的安装包有问题，先判断是否能安全放宽更新要求，再发布版本号和编码均更高的修复版。不要覆盖原包、回写旧清单或还原业务数据库。

## 中断与异常

- 上传按 1 MiB 分块。断网后刷新发布中心，在“继续上次上传”重选尚未传完的原文件，核对说明后继续。每次仅保留一份草稿。文件选错、文件内容有改动或线上清单已变化时，丢弃旧草稿后重新预检。
- 如果在最终确认时断网或超时，先刷新并查看当前版本、灰度任务和发布记录。操作日志中的“提交发布请求”只说明请求已经提交，请核对清单后再决定是否重试。
- 若提示签名不一致，确认 APK 和凭证来自同一构建、APK 签名证书与已发布版本一致、服务器公钥与构建电脑相匹配。重新构建后须重新生成凭证。
- 若提示发布助手暂不可用，站主仍可查看正式版。请检查助手进程、Unix socket 权限、Java、OpenSSL 和磁盘空间。无需开放新公网端口。

## 构建电脑

保留 `生成发布凭证.cmd`、[web_publish_sign.py](web_publish_sign.py) 和 [release.py](release.py) 在同一目录。在 Windows 构建电脑上使用带 tkinter 的 Python 3.10 或更新版，默认使用 Git for Windows 配套的 `%ProgramFiles%\Git\usr\bin\openssl.exe`。如使用其他 OpenSSL 3，可把 `TSS_PUBLISH_OPENSSL` 设置为可信可执行文件的绝对路径。

首次配置全新发布环境时，在构建电脑的 `mvp` 目录执行下面的命令。已配置的构建电脑可跳过此步。

```powershell
python -I -B -X utf8 .\deploy\web_publish_sign.py init
```

默认密钥目录为 `%LOCALAPPDATA%\Tishuashua\Publisher`。限制其访问权限，仅将 `public.pem` 部署到服务器。把 `private.pem` 留在受控构建电脑，单独离线加密备份，勿纳入项目、安装包、共享目录或聊天记录。更换构建电脑时先恢复同一套密钥。首次配置信任或更换密钥需要由服务器维护人员核对新公钥。

命令行生成凭证示例，默认保存到 APK 所在目录。若同名凭证已存在且内容不同，使用 `--out` 指向新的 `.tssproof` 文件名。

```powershell
python -I -B -X utf8 .\deploy\web_publish_sign.py sign ".\dist\题刷刷-v2.0.0.apk"
```

凭证使用独立的 Ed25519 签名，绑定版本号、版本编码、APK 的大小和 SHA-256。更新说明、发布范围和强制要求由站主在后台复核确认。凭证不包含发布私钥。

## 服务端维护

- [web_publish.py](web_publish.py) 使用独立低权限账号运行。建议将它和 `release.py`、`web_publish_sign.py`、`public.pem`、Android SDK Build Tools 提供的 `apksigner.jar` 放在 `/opt/tishuashua/publisher`，程序和公钥由 root 管理。安装 OpenSSL 3 和兼容的 Java 运行时。若 Java 不在 `/usr/bin/java`，在服务环境中指定 `TSS_PUBLISH_JAVA` 的绝对路径。
- 正式启动命令为 `python3 -I -B -X utf8 /opt/tishuashua/publisher/web_publish.py serve`。助手仅监听 `/run/tss-publisher/publish.sock`。运行目录权限为 `0750`，socket 为 `0660`。给启用 `web-admin` 的题刷刷服务授予发布助手组的访问权限。正式服务不设置 `TISHUA_ADMIN_LOCAL_PORT`、`TSS_PUBLISH_TEST_PORT` 或 `TSS_PUBLISH_TEST_KEY`。
- 助手需要写入 `/var/lib/tss-publisher` 和 `/opt/tishuashua/releases`。前者为私有状态目录，权限为 `0700`，保存草稿和近期记录。后者保存正式清单 `android.json`、可选的灰度清单 `android-rollout.json` 和按编码归档的安装包。另外保留 `migration.json` 和历史 `latest.json`。保留存量版本，限制其他服务对发布目录的写入。助手无需访问账号数据库。按草稿和最终安装包两份数据预留空间，单次写入还会检查至少 128 MiB 余量。
- 使用 [Caddy 片段](tishuashua.caddyfile) 限定公开下载路径，反向代理覆盖 `X-TSS-Peer` 为真实网络出口。不要公开整个发布目录、状态目录或 socket。
- 在助手账号及相同环境下执行 `python3 -I -B -X utf8 /opt/tishuashua/publisher/web_publish.py check`，可只读检查当前 Android 程序、APK 签名和公钥文件。需要从服务器本地发布时，用 `release.py prepare` 生成受限暂存目录，配合本次构建的 `.tssproof` 执行 `web_publish.py activate <暂存目录> <凭证文件>`。这条命令会切换正式清单，执行前先核对目标版本并处理现有草稿和灰度任务。

### 首次启用 Android 通道

当服务器还没有 `android.json` 时，先使用发布助手的 `activate` 命令初始化。已有清单时按上方后台流程发布后续版本。迁移前先保存原程序、发布助手、原清单、站点指向和数据库一致性快照，处理未完成的发布任务。

在项目根目录准备独立暂存目录。目录必须是新路径，`prepare` 会检查包内版本，按北京时间生成发布日，输出 `android.apk` 和 `release.json`。在构建电脑单独生成匹配该 APK 的发布凭证。

```powershell
python -B -X utf8 .\deploy\release.py prepare .\deploy\release-2.0.0.json .\dist .\stage-17 --notify
```

先在隔离目录演练，再由服务器维护人员在发布助手账号下启用正式清单。只把暂存目录和对应凭证交给发布助手，私钥留在构建电脑。核对两条通道均指向 v2.0.0 的构建 17，最低编码为 16，Android 的包大小、摘要和下载地址一致。旧 Windows 版入口只应显示停更说明。

## 隔离验收

在 `mvp` 下准备启用 `web-admin` 的测试程序、Java、`apksigner.jar` 和两份已签名的 Android 安装包。两份 APK 的编码都应不小于 16，后一版的版本号和编码均须更高。浏览器验收还需 Node.js 可加载 `playwright`。可用 `TSS_BROWSER` 指定 Edge 或 Chromium 的绝对路径。

```powershell
python -B -X utf8 .\scripts\admin_publish_test.py .\target\debug\tishuashua.exe --jar "$bt\lib\apksigner.jar" --java "$env:JAVA_HOME\bin\java.exe" --from-version $from --to-version $to --ui
```

先把 `$from` 和 `$to` 设为 `dist` 中实际存在的新通道版本号，`$bt` 设为 Android SDK 所选 Build Tools 的目录。只有一份安装包时无法演练跨版本发布。脚本为每轮测试生成临时密钥、站主账号、SQLite 库和发布目录，仅连接回环地址。它会检查权限、签名、续传、灰度分组、全量生效、强制策略和审计记录。加 `--ui` 还会在多种窗口宽度和明暗模式下验证网页流程。
