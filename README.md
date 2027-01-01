<p align="center">
  <img src="android/icon_512.png" alt="题刷刷应用图标" width="92">
</p>

<h1 align="center">题刷刷</h1>

<p align="center"><strong>把自己的题库变成每天能做完的复习计划。</strong></p>
<p align="center">Android 7.0+　·　ARM64　·　v3.6.0　·　构建 27</p>
<p align="center">
  <a href="https://akun.uno/tishuashua">访问官网</a>　·　
  <a href="https://github.com/gk1927729093-maker/tishuashua/releases/tag/v3.6.0">获取安装包</a>　·　
  <a href="docs/v3.6.0/使用说明.md">上手指南</a>　·　
  <a href="CHANGELOG.md">更新记录</a>　·　
  <a href="docs/DEVELOPMENT.md">开发与构建</a>
</p>

<p align="center">
  <img src="docs/v3.6.0/screenshots/覆盖安装后.png" alt="学习首页" width="23%">
  <img src="docs/v3.6.0/screenshots/考前推演.png" alt="考前推演" width="23%">
  <img src="docs/v3.6.0/screenshots/考点对照.png" alt="考点对照" width="23%">
  <img src="docs/v3.6.0/screenshots/原文与精听.png" alt="原文与精听" width="23%">
</p>

## 第一次使用

1. 从 [GitHub Release](https://github.com/gk1927729093-maker/tishuashua/releases/tag/v3.6.0) 或[官网](https://akun.uno/tishuashua#download)下载 Android 安装包。原用户请直接覆盖安装，保留应用数据和错题本。
2. 在题库页选择导入。可以先试一份 [CSV 模板](samples/导入模板.csv)、[Word 题库](samples/示例题库.docx)或[英语专项](samples/英语专项练习.csv)。核对题型、答案和重复项，再确认入库。
3. 从题库开始练习、定时背题或自由组卷。考前可以按剩余时间安排复习，回看错题与存疑题，再换一道同考点的题复测。

本机练习可离线使用。使用邀请码注册并登录后，可同步进度、错题、收藏和笔记，备份题库或访问题库广场。个人备份默认私有，公开分享需要主动发布。详见[完整使用手册](USER_GUIDE.md)与[图文导入教程](https://akun.uno/tishuashua/import-guide.html)。

## 可以做什么

| 环节 | 功能 |
| --- | --- |
| 导入与校对 | 解析 Word、Excel、CSV、文本和有文字层的 PDF。预检分章、重复项和缺失答案，可分批导入和撤销。 |
| 日常练习 | 同一题库保留多组进度。随机抽题后按题型分组，整篇阅读保留材料上下文，背题支持定时切换。 |
| 模拟考试 | 按章节、题型、数量和分值自由组卷，保存草稿并继续作答。未作答题单独补练。 |
| 复盘与备考 | 区分练习、背题、复测和考试用时。按休息日与剩余时间推演进度，比较易混考点，整理考前最后一页。 |
| 英语专项 | 阅读证据句、选词填空、生词、听写与逐句精听。朗读依赖设备可用的语音服务。 |
| 个人服务器 | 账号、邀请、设备名额、学习同步、题库版本、公告与 Android 更新。Web 后台提供内容管理和发布工具。 |

## 在电脑上预览

安装 Rust 稳定版、Cargo 和本机 C/C++ 编译工具。在仓库根目录打开 PowerShell，运行以下命令。首次运行会下载锁定的 Rust 依赖并创建独立的开发数据库。

```powershell
$env:TISHUA_HOST = '127.0.0.1'
$env:PORT = '3000'
$env:TISHUA_DB = Join-Path $PWD 'development.db'
cargo run --locked --features desktop-preview
```

打开 [本机预览](http://127.0.0.1:3000/)。用 `Ctrl+C` 停止。界面资源编译进 Rust 程序，修改后需重新构建。预览用于开发与验收，正式客户端只提供 Android。普通学习服务请始终绑定回环地址。

## 项目地图

| 目录 | 内容 | 入口 |
| --- | --- | --- |
| [src](src/) | Rust、Axum、SQLite，含导入、判题、复习、同步和后台接口 | [主程序](src/main.rs) · [数据库](src/db.rs) |
| [static](static/) | 客户端 HTML、CSS 与 JavaScript | [页面](static/index.html) · [版本记录](static/changes.js) |
| [android](android/) | Android 宿主、WebView、资源与打包脚本 | [Manifest](android/AndroidManifest.xml) · [Windows 构建](scripts/build_clients.ps1) |
| [web-admin](web-admin/) | 账号、题库、公告和发布管理 | [后台操作说明](docs/web-admin/使用说明.md) |
| [website](website/) | 介绍站、在线试做、导入教程与下载页面 | [网站维护](docs/website/说明.md) |
| [deploy](deploy/) | 服务器配置、发布校验、备份与运维 | [服务器指南](deploy/README.md) · [发布中心](deploy/web_publish.md) |
| [scripts](scripts/) | 构建、版本管理、性能与回归测试 | [测试方法](docs/DEVELOPMENT.md) |
| [samples](samples/) | 9 份示例和模板，含拆行、表格与颜色标记样本 | [导入模板](samples/导入模板.csv) |
| [docs](docs/) | 用户手册、验收截图、演示与历史清单 | [文档索引](docs/README.md) |

## 交付与维护

- [正式版验收](docs/v3.6.0/发布验收.md)记录了 Android 构建 27 的发布与升级策略。[版本清单](docs/v3.6.0/release.json)含原版 APK 的字节数和 SHA-256。
- 本仓库从现有工作区整理，保留客户端、服务器、管理后台、官网和测试工程。Git 历史从本次入库开始。官网包含发布后的收录优化，打包脚本使用外部签名凭证。
- GitHub Release 保存已经发布的签名原件。重新构建需要本地密钥，使用其他密钥生成的测试包不能覆盖正式版。上传仓库不会触发官网部署或更改线上强制更新策略。
- 请先阅读[安全与数据边界](SECURITY.md)。仓库未附生产数据库、管理员凭据、私有题库或签名私钥，也未授予公开分发许可。
