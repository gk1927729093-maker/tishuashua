# 本地开发与验证

[首页](../README.md)　·　[使用手册](../USER_GUIDE.md)　·　[数据边界](../SECURITY.md)　·　[部署指南](../deploy/README.md)

## 选好要启动的进程

| 场景 | 代码与数据 | 本机地址 |
| --- | --- | --- |
| Android | Java 宿主启动设备内的 Rust 服务，WebView 访问回环地址。学习库由应用管理。 | 应用内 |
| 调试学习界面 | `desktop-preview` 加载客户端，使用独立 SQLite 文件。 | `http://127.0.0.1:3000/` |
| 调试 Web 后台 | `web-admin` 编译管理资源，`TISHUA_CLOUD_ONLY=1` 选择专用云服务路由。 | `http://127.0.0.1:18769/admin/` |
| 预览介绍网站 | Python 预览服务器使用仓库内的示例清单。 | `http://127.0.0.1:18888/tishuashua` |

Rust 将界面资源编入可执行文件。修改 `static/` 或 `web-admin/` 后需要重新编译。站点的 `website/` 资源单独发布。调试时分开终端、端口与数据库，避免混用本地账号和学习记录。

## 准备环境

- 安装 Rust 稳定版、Cargo 和对应系统的 C/C++ 工具链。SQLite 随 Rust 依赖构建，通常无须单装数据库服务。
- 使用 Python 3.10 或更高版本。生成带颜色标记的 Word 样例时才需要 `python -m pip install -r requirements-dev.txt`，普通验收使用随库样例。
- 页面回归使用 Node.js 22.12+、Playwright 和 Chromium 内核浏览器。依赖锁定在 `package-lock.json`。图标处理另用同一文件中的 sharp。
- Windows 示例使用 PowerShell 7。Rust 命令在项目根目录运行。首次克隆后先确认 `git status --short` 为空。

```powershell
npm ci
# 两种浏览器配置任选其一。已有 Edge 时可直接指向本机文件。
$env:TSS_BROWSER = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
# 或在未设置 TSS_BROWSER 的终端中下载 Playwright 配套浏览器。
# npx playwright install chromium
```

## 本机学习界面

```powershell
$env:TISHUA_HOST = '127.0.0.1'
$env:PORT = '3000'
$env:TISHUA_DB = Join-Path $PWD 'development.db'
cargo run --locked --features desktop-preview
```

另一个终端可在 Linux 或 macOS 使用以下命令。

```sh
TISHUA_HOST=127.0.0.1 PORT=3000 TISHUA_DB=development.db cargo run --locked --features desktop-preview
```

打开浏览器后导入 [CSV 模板](../samples/导入模板.csv)。需要离线验收时使用下方回归脚本，避免在交互预览中访问线上账号、更新或公告。普通开发模式在部分平台默认监听所有网卡，务必显式限定回环地址。

## 后台与官网

另开 PowerShell 进程启动管理服务。`TISHUA_ADMIN_LOCAL_PORT` 仅用于本机预览，必须等于 `PORT`。新库没有生产账号。核对管理员权限可直接使用 `admin_web_test.py` 的临时环境。

```powershell
$env:TISHUA_CLOUD_ONLY = '1'
$env:PORT = '18769'
$env:TISHUA_ADMIN_LOCAL_PORT = $env:PORT
$env:TISHUA_DB = Join-Path $PWD 'cloud-development.db'
cargo run --locked --features web-admin
```

[管理后台入口](http://127.0.0.1:18769/admin/)可验证页面加载。线上地址前缀由反向代理处理。安装 Linux 服务前对照 [systemd 单元](../deploy/tishuashua.service)和 [Caddy 配置](../deploy/tishuashua.caddyfile)，生产环境不要设置 `TISHUA_ADMIN_LOCAL_PORT`。

```powershell
python -X utf8 scripts/website_preview.py --port 18888
```

打开[网站预览](http://127.0.0.1:18888/tishuashua)。下载、公告和后台链接可能指向正式站。预览服务器保持运行，在另一个终端执行下面的本地检查。

```powershell
npm run test:website
node scripts/website_motion_test.cjs http://127.0.0.1:18888/tishuashua
python -X utf8 deploy/website_publish.py
```

不带 `--apply` 的发布脚本只检查文件。执行正式发布前另行核准目标和版本。域名根目录的收录配置与账号验证文件由站主单独维护。

## Android 构建

项目通过 Rust 交叉编译、AAPT2、javac、D8、zipalign 和 apksigner 生成 APK。Android 包名为 `com.tishuashua.app`，目前面向 `arm64-v8a`，最低 API 24，目标 API 34。

准备 JDK 17 或更高版本、Android SDK Platform 34、Build Tools 34.0.0、NDK 和 Python。配置 `JAVA_HOME`、`ANDROID_HOME`、`ANDROID_NDK_HOME`，安装 Rust 目标。

```powershell
rustup target add aarch64-linux-android
```

### 开发签名

未持有正式签名的开发者可以在仓库之外创建独立的测试密钥。`keytool` 交互式询问口令，请勿把口令写入脚本。每个签名文件只保留一个签名条目，密钥和密钥库使用相同口令。

```powershell
$env:TSS_KEYSTORE = Join-Path $HOME 'tss-development.p12'
# 仅首次创建时执行。已有文件时使用自己的路径并跳过此命令。
keytool -genkeypair -keystore $env:TSS_KEYSTORE -storetype PKCS12 -alias local -keyalg RSA -keysize 2048 -validity 365 -dname 'CN=Local Development'
```

Windows 构建使用当前进程中的口令，完成后清除该环境变量。请在专用 PowerShell 窗口中操作。

```powershell
$env:TSS_SIGN_PASS = Read-Host '输入本地密钥库口令' -MaskInput
try {
    pwsh -NoProfile -File ./scripts/build_clients.ps1 -Platform Android -Destination (Join-Path $PWD 'dist/tishuashua-dev.apk')
    if ($LASTEXITCODE -ne 0) { throw 'Android 打包失败' }
} finally {
    Remove-Item Env:TSS_SIGN_PASS -ErrorAction SilentlyContinue
}
```

Linux 使用 `bash android/build_apk.sh`，同样从 `TSS_KEYSTORE` 和 `TSS_SIGN_PASS` 读取本机签名信息。构建前确保终端路径包含 JDK 工具。自签 APK 只能用于隔离设备或模拟器，不能覆盖官网原版。不要为调试卸载有学习记录的正式 App。

### 核对原版安装包

将同一版本的 APK 和 `SHA256SUMS.txt` 下载到独立目录。从该目录运行 `sha256sum -c SHA256SUMS.txt`，或在 PowerShell 下用 `Get-FileHash -Algorithm SHA256` 计算摘要。对照 [v3.6.0 清单](v3.6.0/release.json)，也可在仓库根目录运行 `python scripts/check_repository.py --apk <路径>`。要检查签名是否有效，可用 Android Build Tools 附带的 `apksigner verify --verbose`。更新原有设备时还需确认签名证书与已安装版本相符。

## 验收顺序

在没有设置 `TISHUA_CLOUD_ONLY` 的单独终端中执行。脚本使用合成数据和临时数据库。为避免 Windows 锁住同一个测试客户端文件，依赖临时客户端编译的脚本请顺序运行。

```powershell
python -X utf8 scripts/check_repository.py
npm test
cargo test --locked --all-features -- --include-ignored
cargo build --locked --features desktop-preview,web-admin
$exe = (Resolve-Path './target/debug/tishuashua.exe').Path
python -X utf8 scripts/revision36_test.py $exe
python -X utf8 scripts/ui_smoke_test.py $exe
python -X utf8 scripts/interface251_test.py $exe
python -X utf8 scripts/custom_exam_test.py $exe
python -X utf8 scripts/english_paper_test.py $exe
python -X utf8 scripts/import30_test.py $exe
python -X utf8 scripts/study_sync_test.py $exe
python -X utf8 scripts/account_cloud_test.py $exe
python -X utf8 scripts/admin_web_test.py $exe
python -X utf8 scripts/required_update_test.py $exe --ui
```

若自定义了 `CARGO_TARGET_DIR`，请用该目录中的 `debug/tishuashua.exe`。Linux 使用 `target/debug/tishuashua`。合成数据运行不需要真实账号、付费模型或生产密钥。部分历史迁移测试要另备旧二进制，详见各脚本开头的说明。

## 版本维护

1. 核对 `Cargo.toml`、`src/api/updates.rs`、Android 两套打包脚本与 `deploy/release-*.json` 中的版本和构建号。
2. 正式 APK 验签后再生成含字节数及 SHA-256 的清单。与原版不同的包不得复用正式清单。
3. 运行 `python -X utf8 scripts/changelog.py --date 2026-12-30 --manifest docs/website/release-example.json --check` 可只读核对本次基线。新版本换成相应日期和清单，再同步维护根目录更新记录、文档与截图。
4. [发布中心说明](../deploy/web_publish.md)与[运营指南](../deploy/web2-ops.md)涵盖灰度、暂停、强制更新、备份和恢复。GitHub 上的代码提交与安装包归档独立于线上更新通道。
