# 题刷刷个人服务器管理

**当前正式版为 Android v3.6.0，构建 27，最低构建 27。** [发布记录](../docs/v3.6.0/发布验收.md)和[正式清单](../docs/v3.6.0/release.json)描述已生效的策略。构建 25、26 的本地体验内容已合并。历史迁移通道独立保留。

部署前请先阅读[服务边界和本地验证](../docs/DEVELOPMENT.md)以及[发布中心](web_publish.md)。仓库中使用 `tishuashua-server` 作为示例 SSH 别名，需在管理机自行配置。不要把命令中的示例地址当作测试环境。

## 过往版本

**v3.0.1 构建 26 已本地验收。** 新增随机练习分组，配套 [本地候选清单](../docs/v3.0.1/release.json) 未激活。此功能可离线使用。

**v3.0.0 本地验收已完成。** 参阅[候选版管理员说明](../docs/v3.0.0/管理员说明.md)。构建 25 的本地清单保留最低构建号 24，尚未提交至正式通道。

**当时正式版为 v2.5.2 构建 24，Android 通道最低编码为 24。** [正式发布验收](../docs/v2.5.2/发布验收.md)与[管理员说明](../docs/v2.5.2/管理员使用说明.txt)记录本次版本、更新策略与核验结果。保留编号 17 的独立迁移清单和停服说明，旧用户可从官网下载最新版一次覆盖安装。下方保留 v2.0.0 首次启用独立通道的历史情况。

## 历史基线 · Android v2.0.0

**v0.8.3 及更早版本须升级至 v2.0.0。当时构建编码 17，最低编码 16。已安装 v2.0.0 的用户可照常使用，也可从官网覆盖安装修订版。** 旧客户端联网收到强制要求后会拦截使用。Android 用户从更新弹窗或官网下载 APK，在原手机直接覆盖安装。不要卸载、清除应用数据或清空错题本。Windows 旧版同时停止使用，请保留本机数据。2.0 仅发行 Android 客户端。

管理后台沿用 Web 2.0。支持 6 至 128 个字符的密码，允许 6 位纯数字。[题刷刷介绍网站](https://akun.uno/tishuashua) 与应用使用同一地址前缀。访问首页可体验示例题、预览界面和下载应用。账号、题库和学习记录请在应用中操作。

## 公开介绍网站

[本机源码](../website/index.html)　[预览和验证](../docs/website/说明.md)　[网站发布脚本](website_publish.py)

官网的规范地址为 `https://akun.uno/tishuashua`。Caddy 将 `/tishuashua/` 和 `/tishuashua/index.html` 用 308 重定向至规范地址，保留查询参数。首页、[导入教程](https://akun.uno/tishuashua/import-guide.html)及 `/tishuashua/assets/*` 从 `/opt/tishuashua/website/current` 读取。静态文件每次使用前重新验证缓存，云端接口沿用原访问规则。下载信息来自不带客户端版本头的 [Android 正式清单](https://akun.uno/tishuashua/api/cloud/update?platform=android)。介绍站不读取账号、学习数据或题库广场。

在 mvp 目录运行 `python -B -X utf8 deploy/website_publish.py` 可检查本地静态文件。完整工作区内使用 `python -B -X utf8 deploy/website_publish.py --apply` 才会经配置好的 SSH 发布。服务器按文件摘要保存独立版本，核对主页、资源、后台、公告和更新清单。切换失败时恢复发布前的链接和配置。路由未变化时无需重载 Caddy，也不重启应用服务。

v2.0.0 构建 17 的网站版本为 `f085cd4af9d6f73add64`，主页面和 25 个资源已从公网回读核验。`/tishuashua/releases/17/windows.exe` 须返回 302 并跳转到 `https://akun.uno/tishuashua#windows`。发布脚本同时检查该地址、状态码和跳转目标。变更强制策略前请阅读[兼容通道说明](web_publish.md#旧版强制升级)和[本次验证记录](../docs/v2.0.0/验证记录.md)。

v0.8.3 对应的网站版本为 `b6599523a40f018c5e44`，静态资源共 26 个。上一版 `fd0df7fd3c626317e2f7` 的指向记录在 `/var/backups/tishuashua/pre-intro-20261229T170227Z-iwytz9af/previous.txt`。网关的首次部署备份位于 `/var/backups/tishuashua/pre-intro-20261229T134954Z-8yvhplh9`。回滚时仅切换网站版本链接，保留其他站点和客户端更新策略，并核对无脚本下载链接是否仍然有效。历史版本中的整份主配置仅供对照。

## Web 管理后台 2.0

[服务器配置与恢复](web2-ops.md)　[发布中心操作说明](web_publish.md)　[公开公告页](https://akun.uno/tishuashua/notices/)

[管理入口](https://akun.uno/tishuashua/admin/)　[使用说明与截图](../docs/web-admin/使用说明.md)　[成员重置密码](https://akun.uno/tishuashua/admin/#/recover)　[Web 管理后台早期验收](../docs/web-admin/上线验证.md)

站主可以管理成员、指定管理员、暂停账号、让指定设备退出、发放一次性重置码、追踪邀请、置顶或下架公开题库。管理员可管理自己的邀请和审核纠错。授权、停用、强制退出、重置码的签发与撤销、下架需要再次验证站主密码。系统沿用原有账号，不另建默认管理员。

网页后台嵌入启用 `web-admin` 的云服务。正式环境保留 `TISHUA_CLOUD_ONLY=1`，不设置 `TISHUA_ADMIN_LOCAL_PORT`。Caddy 去掉 `/tishuashua` 前缀，转发 `/admin` 和 `/admin/*`、公开公告页 `/notices/` 与 `/api/cloud/notices`、App 允许的接口和安装包下载。管理页面没有外部脚本或第三方统计，使用本机系统字体。

- **登录与名额。** 浏览器使用独立的 `__Secure-tss_admin` Cookie，设有 `Secure`、`HttpOnly`、`SameSite=Strict`，路径为 `/tishuashua/admin/`。用随机值的摘要关联登录设备。网页 Cookie 不能作为 App 的 `X-Token` 使用。网页登录计入原有 3 台设备、其中 2 台手机的限制。业务请求空闲 30 分钟或登录满 8 小时失效。参考 [OWASP 会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。
- **请求来源。** 管理接口使用 POST 和 JSON，验证 `Origin: https://akun.uno` 与自定义请求头，并检查浏览器提供的 `Sec-Fetch-Site`。除登录、重置和只读会话检查外还需会话绑定的 CSRF 令牌。更换域名或入口路径时同步修改来源、Cookie 路径、跳转、网关、链接和验收测试。同一域名下的其他站点也要维护脚本安全。参考 [OWASP CSRF 防护](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)。
- **账号恢复。** 站主只可为正常的普通成员生成单次重置码。服务器仅保存摘要。重发使旧码失效，20 分钟后过期。成功使用时在同一个事务内作废该码、修改密码、退出旧设备并记入日志。站主与管理员不能使用普通成员的重置流程。参考 [OWASP 密码恢复](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)。
- **数据。** 新增 `web_sessions`、`web_blocked`、`web_recovery`、`web_audit`、`web_featured`，使用触发器处理账号变更、题库下架，并为学习汇总增加索引。操作日志与变更同时提交，不写入密码、可兑换码、会话凭据、个人笔记或题目正文。趋势图以已同步的作答日期统计刷题人数和次数。
- **客户端发布。** “应用版本”显示当前清单。站主可在“发布中心”上传 APK 和独立凭证、分批发布及调整新通道的更新策略。网页不提供任意服务器命令。

## App 内的账号权限

个人服务器已经有一个站主。站主和管理员都能正常学习，也能在“我的”打开“邀请与管理”。站主可以输入已注册的用户名并验证自己的密码，指定或移除管理员。管理员不能更改其他用户权限。移除权限后，原登录立即失去发码能力，该管理员尚未使用的 App 邀请同时失效。站主不能在 App 内注销或降级。

仅首次部署空站时，管理员可通过服务器本地命令 `tishuashua-admin provision-owner` 从标准输入读取带 `username`、`password` 的 JSON。它只允许新建一个唯一站主，不能覆盖已有用户名、改密或接管已经注册的账号。不得把密码放入命令行、脚本、日志和安装包。此命令没有 HTTP 入口。

## 邀请新用户

可以在 Web 后台批量生成或在 App 内生成。每个码只在生成时显示一次。页面显示该账号自己发出且仍然有效的邀请数量，最多同时保留 100 个。App 内“全部撤销”只影响该账号自己发出的未用邀请。

也可以在配置好 `tishuashua-server` 的管理员电脑上双击 [生成邀请码.cmd](生成邀请码.cmd)。工具使用本机的 OpenSSH 配置，通过 SSH 向服务器请求一次性邀请码。工具中没有私钥和固定邀请码。

- 每名用户单独领取一个 **12 位邀请码**，24 小时内可用。注册成功会消耗邀请码。多次生成的码彼此独立。只把应用安装包和对应的码私下交给受邀者。
- SSH 命令 `cancel-invites` 会取消全站所有未用邀请，包括各管理员的 App 邀请。仅在确实需要全站撤销时使用。已经注册的账号保留。
- [设备配对.cmd](设备配对.cmd) 仅用于管理者自己的旧式配对空间。**10 位配对码**有效期 10 分钟，生成新码会替换旧码，连续失败 8 次失效。同一空间内的配对设备能操作同一批题库，不能在广场发布。请勿用此码邀请他人。
- 工具报错时，先运行下方只读的 `devices` 命令确认 SSH 连接、主机指纹和授权。确认连接无误后再生成邀请码。不要关闭主机指纹检查。

## 管理操作

在管理员电脑上运行。尖括号内的编号须替换为实际数字。命令行生成的有效码应当私下保存。

| 目的 | PowerShell 命令 |
| --- | --- |
| 查看设备编号、平台和授权时间 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin devices` |
| 生成一个账号邀请码 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin invite-code` |
| 取消所有未使用的邀请码 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin cancel-invites` |
| 撤销指定设备的登录或配对权限 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin revoke <设备编号>` |
| 从广场撤下一份题库并保留其私有版本 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin unpublish <题库编号>` |
| 生成旧式设备配对码 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin pair-code` |
| 取消未兑换的配对码 | `ssh tishuashua-server /usr/local/bin/tishuashua-admin cancel-code` |

用户可以在“云题库”的“账号管理”里核对本机设备编号。广场列表的 `id` 为公开题库编号。撤销设备不删除文件，撤下题库不能收回他人已下载的副本。SSH 管理脚本仅供持有服务器授权的人使用，App 内的管理员身份可审核广场题目的纠错，不会授予 SSH 或管理他人设备的权限。

## 当前部署与访问边界

| 位置 | 配置 |
| --- | --- |
| 程序 | `/opt/tishuashua/tishuashua`，使用启用了 `web-admin` 的 Linux x86_64 构建。 |
| 服务 | [tishuashua.service](tishuashua.service) 安装到 `/etc/systemd/system/`。使用非登录用户 `tishuashua`，内存上限 384 MiB，已启用开机启动。 |
| 服务扩展 | [web2.conf](web2.conf) 安装到 `/etc/systemd/system/tishuashua.service.d/`，指定运维脚本和发布服务访问组。 |
| 发布服务 | [tss-publisher.service](tss-publisher.service) 由主服务启动，使用独立用户和 Unix socket。 |
| 数据库 | `/var/lib/tishuashua/cloud.db`，目录权限 0700，文件权限 0600。每个账号限 100 个题库、合计 100 MiB，每库 20,000 题。 |
| 入口 | Caddy 主站块引入 [tishuashua.caddyfile](tishuashua.caddyfile)，单独提供介绍页和静态资源，仅转发 `/tishuashua/` 下允许的接口。后端只监听 `127.0.0.1:18769`。 |
| 管理工具 | [tishuashua-admin](tishuashua-admin) 安装到 `/usr/local/bin/`，权限 0750。以服务用户访问数据库。 |

专用服务设置 `TISHUA_CLOUD_ONLY=1`，不接受共享令牌。检查更新和下载应用安装包无需登录。题库广场的列表、搜索、下载及 HEAD 请求均需有效账号，游客收到 401，旧配对收到 403。个人题库、修改密码、发布、退出和注销需要有效身份。普通答题、导入、AI、设备设置、重置和本机静态界面都不由这台公网服务提供。

| 账号接口 | 权限和作用 |
| --- | --- |
| `GET /api/cloud/profile` | 限本人登录，返回当前登录数 `sessions` 和上限 `session_limits`，其中 `phones` 已包含在 `total` 中。只有站主可以收到管理员名单。 |
| `POST /api/cloud/admin/invite` | 站主或管理员生成邀请码，或撤销自己发出的未用邀请。 |
| `POST /api/cloud/admin/role` | 仅站主可调用，操作前验证站主当前密码。 |
| `POST /api/cloud/admin/members` | 仅站主可以查看成员数据汇总、登录数量及邀请记录，不返回个人笔记、单题答案、密码和可兑换的明文邀请码。 |
| `GET /api/cloud/notices` | 公开读取有效公告，不收集登录信息或个人阅读状态。 |
| `GET /api/cloud/update?platform=android` | Android v2.0.0 起使用。正式清单为 `android.json`，可选的灰度清单为 `android-rollout.json`。 |
| `GET /api/cloud/update` | 兼容通道。通过 `migration.json` 向旧客户端下发 v2.0.0 强制更新要求，匿名查询也返回构建编码 17、最低编码 16。 |
| `POST /api/cloud/study` | 限本人登录会话，读写账号自己的增量记录。旧配对设备没有权限。 |
| `POST /api/cloud/account/devices` | 个人账号可以列出本人的设备、改名、撤销其他登录。不能操作其他账号的设备。 |
| `POST /api/cloud/corrections` | 有效登录可以反馈已发布题目、查看本人提交。只有站主和管理员可以审核、修订和发布。 |
| `POST /api/cloud/bank-updates` | 限登录账号，校验可见的题库版本与来源，提供个人云端和广场题目的版本信息。 |

### 题库纠错、版本与备份

- 在“我的”打开“邀请与管理”，点“题库纠错审核”。核对问题、依据和修改前后的内容，再点“批准并发布”。未采纳时需要给出理由。提交者在“我的纠错”中看结果。
- 审核会重新检查账号权限、发布状态和题库版本。修订保留阅读材料、题目身份和选项编号。提交成功后同一道题的其他待审反馈失效，同卷其他题的反馈继续保留。
- 服务端记录题库版本以及题目最初对应的学习编号。既有副本需匹配已知版本，用户确认关联后可查看改动。用户确认更新后，在本机事务中应用修订。已被新版移除的题仍可在旧设备上练习。遇到本机编辑冲突或未交卷考试时暂停更新。
- 备份仅上传已在当前设备明确开启的题库。客户端在前台空闲、联网时执行。已发布的原库、他人广场副本、存在版本冲突或含旧版保留题的副本不能自动覆盖。关闭自动备份会保留已有云端副本。
- 换机恢复按账号取回本人存储的题库，跳过已有副本。其他用户发布的题库需在广场重新下载。个人笔记和作答通过单独的学习同步接口匹配，不进入题库文件。

### 学习同步与存储

考试计划、分段清单、存疑标记、复习卡、题目配图、照片来源页、录音以及未交卷的考试和报告留在本机。整站数据库备份不能恢复这些内容。

学习记录单独存放在 `cloud_study`，按账号与事件编号去重。每个账号的学习记录有独立的 256 MiB 限额，按每条数据字节数和固定开销计，不占题库文件限额。单次最多 256 条改动，按游标分批读写。同步使用题库内容摘要和题目位置，不能用客户端传入的账号编号选择他人空间。

作答和手动错题操作保留历史。收藏、笔记及断点保留最新状态，清空时也同步。客户端先写本机数据库，等待确认后再移出待同步队列。发生断网、接口失败或中途退出时，未确认的记录可重新发送。个人记录不进入广场和共享题库载荷。数据库中包含个人笔记和作答内容，服务器管理者应限制系统权限和备份访问。

Caddy 通过 [handle_path](https://caddyserver.com/docs/caddyfile/directives/handle_path) 去除前缀，通过 [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) 转发请求并覆盖 `X-TSS-Peer`。当前环境直接使用对端地址。若未来增加 CDN 或上游代理，须重新核对地址来源与限流，避免多名用户共用一个限额。请求体上限为 40 MiB，响应带 `Cache-Control: no-store`。

服务端用带独立盐的 Argon2id 保存密码校验值，采用 19 MiB、2 次迭代和并行度 1。邀请码和设备令牌只在服务器存储摘要。客户端数据库持有本机登录令牌，请保护设备与本地备份。App 登录凭据的有效期为 90 天，每个账号同时最多 3 台设备，其中最多 2 台手机，修改密码会撤销其他设备登录。普通退出不清除本机题库。当前无短信或邮箱找回。相关设计参考 [OWASP 密码存储建议](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) 和 [OWASP 身份验证建议](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)。

## 登录设备

在“云题库”打开“账号管理”，选择“管理登录设备”。列表只列出当前账号的有效登录，可查看本机标记、设备类型、编号、登录时间和名称。设备名最多 24 个字符，按账号和安装标识分别保存，改名不会影响登录次序。远程退出需要确认设备，旧列表不会误退重新登录后的新会话。当前设备从账号页正常退出。

站主、管理员和普通用户采用同一规则。登录和注册在同一写事务内清理已过期及同安装的旧登录，再按自增签发编号保留最近两部手机，最后保留最近三台设备。先清理超出的手机可避免误退更早登录的电脑。启动时会对存量记录执行相同规则。`account_id=0` 的旧配对空间独立管理。修改密码、注销和撤销登录仍按原规则执行。

Android 客户端按系统最小屏幕宽度是否达到 600 dp 上报平板或手机。Windows、Linux 和平板只计入总数，缺失或无法识别的类型按手机计。旧版 Android 登录最初按手机处理，仍有效的会话可在升级后首次刷新时补录为平板。判定依赖客户端上报，折叠屏或显示缩放可能影响分类。这套机制用于管理正常客户端的登录名额，不能证明硬件身份。

客户端用本地随机数据生成按账号隔离的安装编号，服务器保存摘要。客户端只在确认令牌失效后切回访客，网络超时及二次验证输错密码会保留登录。学习同步暂停时，前台仍会定期核对账号状态。退出不会删除题库、待同步记录或账号的本机草稿。

## 检查运行状态

以下命令只读取服务状态和 HTTP 状态码。依次应看到三项 `active`、新旧两份更新清单各 `200`、未登录访问广场、私有列表和个人资料均为 `401`、本机题库接口 `404`。

```powershell
ssh tishuashua-server systemctl is-active tishuashua tss-publisher caddy
$base = 'https://akun.uno/tishuashua'
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/cloud/update?platform=android"
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/cloud/update"
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/cloud/public"
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/cloud/banks"
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/cloud/profile"
curl.exe -sS -o NUL -w "%{http_code}\n" "$base/api/banks"
```

## 升级与恢复

新通道在 `/api/cloud/update` 请求中带 `platform=android`，客户端使用 `X-TSS-Version` 报告编码。新 Android 正式清单、旧协议兼容清单和历史存档分开维护。请保留 `latest.json` 和原安装包，不要将其作为本次旧版更新接口的预期响应。过渡策略及核验方式见[发布中心说明](web_publish.md#旧版强制升级)。

### 历史上线记录

2026 年 12 月 30 日北京时间 01:02 已全量发布 v0.8.3 并同步网站。主服务采用同版 Linux 构建，站主的成员汇总和 Web 分析会排除可确认的考试空答，原同步事件保留。备份、发布目录、服务与恢复流程见[维护手册](web2-ops.md)。

2026 年 12 月 28 日部署 Web 后台前，使用 SQLite 在线备份接口将一致性快照保存到服务器 `/var/backups/tishuashua/pre-web1-20261228T124042Z.w3XpLjf4/`，目录仅 root 可访问。同目录保留旧服务程序、Caddy 配置和片段、服务单元、管理工具、版本清单与 `SHA256SUMS`。请在服务器上核对，禁止把真实库或私钥放入分发包。

仅需临时关闭网页时，先备份当前配置，恢复上线前的 Caddy 片段并运行 Caddy 配置校验，校验通过后重新加载 Caddy。保留带有 `web-admin` 的服务程序，使已停用账号仍无法登录 App。后续更换服务程序也须包含该功能。旧程序无法识别停用清单或清理网页会话，切回前应先隔离服务并完成兼容性检查。若数据库受损，先保存最新状态，在隔离目录验证恢复结果，核对快照以后的注册、撤销、学习同步和题库更新。不要直接用历史快照覆盖当前数据。

v0.8.0 的升级前快照保存在服务器 `/var/backups/tishuashua/pre-v080-20261228T103606Z.x9OSjHDh/`。使用 SQLite 备份接口保存在线数据库，并保存原程序、版本清单、管理工具、Caddy 配置和服务单元。快照目录内的 `SHA256SUMS` 可用于核对文件。升级后已核对账号、邀请、邀请历史、题库、学习事件和设备会话，原有记录未见缺失。

v0.8.0 增加 `cloud_device_names`、`cloud_corrections` 和 `bank_releases` 等表。升级前需一起核对服务程序和网关片段。先验证新配置，再确认三个新接口均拒绝匿名访问，最后激活更新清单。出现故障时请先保存当前数据库。不能用升级前快照直接覆盖已产生新学习记录的数据库。需调整强制更新时，应按发布工具的同版规则明确调整 `min_code`，保留已发布客户端的字节和版本编码。

v0.7.2 上线前的程序、更新清单、系统配置及 SQLite 快照保存在服务器 `/var/backups/tishuashua/pre-v072-20261228T023208Z.4hvFpkWJ/`。在该目录运行 `sha256sum -c SHA256SUMS` 可核验快照。升级增加了 `cloud_devices.installation_hash` 和按账号隔离的唯一索引，没有变更题库和学习记录。需要回退时，优先保留当前数据库，先验证程序兼容性并处理最低版本策略，避免旧备份覆盖新记录或恢复已撤销的令牌。

### 发布前检查

本次构建使用[Android 2.5.2 版本说明](release-2.5.2.json)和[独立签发流程](web_publish.md)。同一版本编码不允许替换成不同内容。正式发布前应测试 [设备策略](../scripts/session_policy_test.py)、[登录恢复](../scripts/session_ui_test.py)、[设备管理](../scripts/device_center_test.py)、[纠错审核](../scripts/corrections_test.py)、[题库更新与恢复](../scripts/bank_updates_test.py)、[旧库升级](../scripts/bank_upgrade_test.py)和[强制更新](../scripts/required_update_test.py)。

1. 先在隔离环境使用临时数据库运行 [配对测试](../scripts/private_cloud_test.py) 、[账号测试](../scripts/account_cloud_test.py)和[学习同步及权限测试](../scripts/study_cloud_test.py)。在带有 musl 工具链的 Linux 构建环境可执行 `cargo build --locked --release --features web-admin --target x86_64-unknown-linux-musl`。请保留版本化文件名，记录校验值。运行[网页后台测试](../scripts/admin_web_test.py)，上线后用[公网验证脚本](../scripts/admin_web_public_test.py)核对响应和资源。
2. 维护前保存运行中的二进制、服务单元、管理脚本、Caddy 主配置及片段。使用 SQLite 备份接口创建一致的数据库副本，在副本上运行 `PRAGMA quick_check`，并严格限制备份目录访问权限。不要只复制正在写入的数据库主文件。
3. 核对 `TISHUA_CLOUD_ONLY=1` 与数据库路径。更新时保留现有主站的其他配置。更换单元后执行 `systemctl daemon-reload`，重启题刷刷服务。Caddy 变更先按[命令行文档](https://caddyserver.com/docs/command-line)运行 `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`，成功后再重新加载。复查上表以及原站点、课件入口。

### 早期备份记录

- v0.5.0 更新前，已将 v0.4.1 程序、管理脚本、Caddy 片段和 SQLite 一致性快照保存到 `/var/backups/tishuashua/pre-v050-20261227T050143Z.LQ9IRWfZ/`。本次新增账号角色、邀请签发者和学习记录表。备份创建后才初始化站主。恢复旧库将丢失后来创建的账号与学习记录，不能直接用旧库覆盖当前数据库。
- v0.4.1 更新前已将 v0.4.0 程序和 SQLite 一致性快照保存在服务器 `/var/backups/tishuashua/pre-v041-20261227T041642Z.6V3YwXpc/`。此次只更新程序，无表结构变更。v0.4.0 客户端存在旧的密码长度限制，恢复时请保留升级后的数据。
- v0.4.0 升级前的快照位于服务器 `/var/backups/tishuashua/pre-v040-20261226T195646Z/`，包含旧程序、管理脚本、Caddy 配置及旧数据库。回退前先停止写入，另存最新数据库并核对新增数据。旧设备配对版没有账号隔离，**不能让旧程序读取已有新账号的数据库**。如已产生新数据，应优先修复当前版本，或在独立环境完成数据兼容验证后再恢复。

仓库中未带版本号的旧二进制以及 `scripts/deploy_cloud_server.sh` 属于早期共享令牌部署。请勿用其覆盖当前服务。不要把服务器备份、SSH 密钥、设备数据库、签名密钥或管理员工作目录打包给其他人。
