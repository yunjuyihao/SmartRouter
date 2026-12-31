# SmartRouter 架构

SmartRouter 是一个远程 AI 工作软件：在 VPS 上一键部署 Claude 环境，经 CloudCLI 转接、由网关管控，电脑与手机双端协同。
它由四部分组成：Windows 上的**管理端**与**客户端**、安卓**手机客户端**，以及装在每台 VPS 上的**网关**。
服务器上的 CloudCLI 与 Claude Code 保持原样，网关只是它们前面的一层。

```
电脑 / 手机客户端 ──HTTPS/WSS :443（Key）──> 网关 ──HTTP/WebSocket──> CloudCLI ──> Claude Code
   ▲                                  │
   └── 本机远程控制（服务器上的 ssh 经网关、走客户端那条 WSS 主连接，回连到客户端电脑上的 sshd） ─┘
Let's Encrypt ──http-01 :80──> 网关（为公网 IP 签发 6 天证书，自动续期）
管理端 ──SSH──> 服务器（部署、维护、网关管理、监控）
```

## 技术栈

| 层 | 选择 |
| --- | --- |
| 桌面应用 | Electron 39 + TypeScript + React 19 + antd 6，electron-vite 构建，electron-builder 打 NSIS 安装包 |
| SSH | `ssh2`（纯 JS） |
| 网关 | Node 22 + TypeScript，esbuild 打成单个 `.mjs`，由管理端经 SSH 安装为 systemd 服务 |
| 服务器端脚本 | Python 3（Ubuntu 自带），部署端、探测脚本、插话钩子 |
| 工程 | pnpm workspace，vitest |

## 目录

```
apps/manager     管理端
apps/client      客户端（含本机远程控制安装脚本、smarttree 移植的渲染与复制组件 src/renderer/src/rich）
apps/mobile      手机客户端：web/ 复用 apps/client 的界面代码；android/ 是安卓原生外壳（Java + OkHttp）；webapp/ 是 iPhone 网页版入口（由网关提供）
apps/gateway     网关
packages/core    管理端共用逻辑：SSH 连接守护、网络探测、远端命令、监控、部署任务、IP 策略
vps/agent        部署端（agent.py、network.py）
vps/probes       只读探测脚本（资源、Claude 额度与重置时间、会话信息、工作账户）
vps/gateway      网关安装器、状态探测、运行/排队探测、插话钩子
tools/           图标生成
```

## 可靠性设计

### SSH 连接守护（`packages/core/src/ssh/supervisor.ts`）

- 每台服务器一条长期连接：`connecting → ready ⇄ reconnecting`；退避 1s 起翻倍、30s 封顶并加抖动；睡眠唤醒、解锁、网络恢复时立即重试。
- keepalive 10s × 3 识别半开连接；认证失败、指纹未知或变化进入 `blocked`，不自动重试。
- 每个命令有总时限；只读命令断线后在时限内重放，有副作用的不重放；同一连接最多 6 个通道。

### 部署与维护

部署步骤在 VPS 上以后台任务运行，管理端按偏移量轮询日志，断线重连后从原偏移继续；上传文件校验 SHA-256。
出入口 IP 变更是事务：先准备，再应用并在 120 秒内用新入口重新 SSH 验证，验证不过自动回滚。

### 网关

- **Key**（0.18.0 起 `cf2.` 开头）：`base64url(JSON {u: https://IP, k: 秘密, n: 名称})`，不再携带证书。秘密只在管理端本地生成，网关只存摘要，签发按摘要幂等。旧的 `cf1.` Key（带自签名证书）在网关升级后由管理端"复制 Key"自动转成 `cf2.`（秘密不变，项目与对话保留），客户端见到 `cf1.` 会提示重新复制。
- **证书**（`apps/gateway/src/acme.ts`、`cert.ts`，0.18.0 起）：网关自己实现了最小的 ACME 客户端（只用 Node 自带的库，CSR 直接按 DER 拼出），向 Let's Encrypt 为公网 IP 申请 `shortlived` 档的 6 天证书；验证用 http-01，由网关的 80 端口应答。证书在剩余有效期不到一半时续期（约每 3 天），失败每 20 分钟重试，新证书用 `setSecureContext` 热加载；首次启动先监听 80，申请到证书才监听 443。文件在状态目录的 `acme/` 下。不提供邮箱。电脑与安卓客户端只信任打包在应用里的四张 ISRG 根证书（X1、X2、YE、YR），由 TLS 库核对证书里的 IP；iPhone 上 Safari 按系统信任校验。网关以普通用户运行，systemd 用 `AmbientCapabilities=CAP_NET_BIND_SERVICE` 授予绑定 80/443 的权限。
- **对外表现**：没带 Key 的请求（包括 WebSocket 升级）一律得到普通的 404 页面，不暴露接口、错误代码或产品名称；带了格式正确但无效的 Key 才回 401（客户端据此提示"Key 无效或已撤销"）。80 端口除证书验证外一律 301 到 https。没有公开的健康检查接口，安装器经管理通道（本机 Unix 套接字）检查。
- **本机远程控制的数据流**（`tunnel.ts`，0.18.0 起）：服务器上的 ssh 连网关在回环地址为每把 Key 监听的端口，网关通知该 Key 的电脑客户端（`cf_tunnel_open`），客户端连本机 sshd 后回 `cf.tunnel.ready`；之后两端数据经客户端已有的那条 WSS 主连接以二进制帧传输（前 16 字节是数据流编号），关闭用 `cf_tunnel_close` / `cf.tunnel.close`；主连接积压超过 4 MB 时暂停读取。ssh 配置开启连接复用（ControlMaster），一次任务里的命令共用一条 SSH 连接。
- **隔离**：每把 Key 只看得到自己的项目与对话；附件只能引用本 Key 上传的文件；内容搜索交给 CloudCLI 的全文搜索后按 Key 过滤。
- **项目目录**：新项目放在 `<workRoot>/<keyId>/<名称里的英文数字>-<随机 6 位>`，显示名另存在 CloudCLI。同名项目各有各的目录；目录名只含字母数字，避免 Claude Code 把纯中文名都编码成一串 `-`、让不同项目共用同一份对话目录和记忆。这是逻辑隔离：所有 Key 的任务都以同一个 Linux 用户运行。
- **附件**：存在 CloudCLI 的 `~/.cloudcli/assets`，归属记录在网关的 `uploads.json`（重启不丢）。经网关上传的附件三天后自动删除。附件以原文件交给 Claude（CloudCLI 在消息里列出文件路径），由它自己读取或写脚本处理；网关不做格式转换。
- **并发与排队**：整机并发（默认 4）、每 Key 并发（默认 1）、排队上限（默认 12），每 4 秒按 CloudCLI 的运行列表校正，网页端或定时消息发起的运行也计入。
- **断线**：客户端发出的消息在网关确认前留在发件箱，重连后重发，网关按消息 ID 去重；重连后按每个会话的序号重新订阅，由 CloudCLI 补发错过的事件。
- **本机说明**：项目必须绑定本机文件夹；网关在需要时把"如何通过 SSH 操作这台电脑"的说明附在消息后面（斜杠命令不附；上下文压缩后重新附上）。

### 安卓客户端

界面在 WebView 里运行，与电脑客户端是同一套 React 代码（`platform: 'mobile'` 时侧栏变成抽屉、不显示本机远程控制、不要求绑定文件夹）。
网络不走 WebView：HTTPS 与 WebSocket 由原生层（OkHttp）发出，只信任打包在应用里的 Let's Encrypt 根证书（`res/raw/letsencrypt_roots.pem`）并核对 IP，
不依赖手机系统证书库收录了哪些根证书；Key 用 Android Keystore 的不可导出密钥加密保存。页面从应用内的 `https://app.smartrouter.local` 提供，是安全上下文。
手机连接带 `client=mobile`：网关不要求绑定文件夹、不附本机远程控制说明，掉线也不触发"离线停止"。

### iPhone 网页版（`apps/mobile/webapp`）

与安卓版同一套界面，`vite build --mode webapp` 打包时把 `web/src` 里的 `./native` 换成 `native-browser.ts`：HTTPS 用 `fetch`（Key 放在 Authorization 头），
WebSocket 不能加请求头，Key 放在子协议里（`smartrouter`、`key.<秘密>`，网关选中 `smartrouter`），Key 存在 localStorage。
打包产物 `dist-webapp` 由 `apps/gateway/scripts/embed-web.mjs` gzip 后嵌入网关（KaTeX 只保留 woff2 字体），网关在 `/` 提供页面（严格的 CSP，只允许连回本站），不需要 Key。
网关证书由 Let's Encrypt 签发，iPhone 不用安装任何证书（0.18.0 以前要安装的描述文件和根证书下载已去掉）。
Safari 里打开时先显示安装指引（`webapp/src/Setup.tsx`）；从主屏幕打开（standalone）直接进入界面。主屏幕网页 App 与 Safari 的存储互相独立，所以 Key 要在主屏幕 App 里粘贴。

### 服务器硬盘提醒

无论电脑还是手机，网关都会在每个对话中提醒 Claude 不建议在 VPS 上长期存放大文件（电脑：成果建议保存到本机项目目录；手机：成果可以写进回复）。语气只是建议，并说明用户发来的附件三天后自动清理、不要手动删除。

同一段说明里还会告诉 Claude：回复是在图形客户端里渲染的，不是终端，可以放心用 Markdown 和 LaTeX 公式（`$...$`、`$$...$$`、`\(...\)`、`\[...\]`）。Claude Code 的系统提示说输出显示在命令行里，不说明的话它很少写公式。说明文字改动时提高 `chat.ts` 里的 `GUIDANCE_VERSION`，已有会话的下一条消息会重新附上一次。

### 客户端掉线时停止任务

- 客户端退出、电脑睡眠、Windows 关机前，主动请网关停止这把 Key 的全部任务，并丢弃未送出的消息；唤醒后只重新连上，不自动继续。
- 来不及通知的（断电、进程被杀、先断了网）：网关每 15 秒心跳，客户端全部掉线 45 秒仍未回来，网关停止这把 Key 的任务。短暂断线在 45 秒内回来不受影响。
- 只对电脑客户端生效：手机没有本机远程控制，断线后任务继续。

### 停止兜底（`apps/gateway/src/stopguard.ts`）

点了停止但 CloudCLI 没停（这一轮已结束而后台任务还在跑、`interrupt()` 失败、指令丢失）时：
5 秒、15 秒复查运行列表，还在就重发停止并逐个停止后台任务；30 秒按 Claude Code 自己的会话登记（`~/.claude/sessions/<pid>.json`，核对进程启动时间）找到这个会话的进程发 SIGINT，40 秒 SIGTERM；50 秒仍未停则告诉客户端失败。
只动这一个会话的进程；在服务器终端里直接运行的 Claude 不杀。这个会话开始新的一轮时复查作废。

### 插话（`apps/gateway/src/interject.ts`、`vps/gateway/interject_hook.py`）

CloudCLI 在运行中拒绝新消息，插话借助 Claude Code 的钩子送达：网关把每条插话写成收件箱里的一个文件，
`PostToolUse` 钩子在下一次工具调用后、`Stop` 钩子在 Claude 准备结束这一轮时认领它（改名后读取再删除，不会重复送达），
分别以 `additionalContext` 和 `block + reason` 交给 Claude。网关启动时把钩子登记到工作用户的 `~/.claude/settings.json`（幂等，保留用户原有设置；没有插话时钩子几十毫秒内返回）。
这一轮在送达前结束的，收回并由客户端用该会话上次的选项作为下一条消息发出；用户点了停止的作废。送达记录保存在网关状态目录，客户端据此在历史里显示。

### 定时消息

对接 CloudCLI 的定时消息（`/api/scheduled-messages`）：时间按绝对时刻保存，到点由服务器发出，本机关机也照常发送；
网关负责按 Key 过滤、要求项目已绑定本机文件夹、附上本机说明并去掉不允许的选项。CloudCLI 有变动时广播 `scheduled_messages_changed`，客户端据此刷新。

### 额度

Claude 5 小时与本周额度由服务器上的 Claude Code `/usage` 读取（含重置时间）。`/usage` 会先显示上次缓存的数值并在后台刷新，所以查询脚本等刷新结束后再打开一次读取新数值；5 小时额度的重置时间若在 5 小时以后，说明是旧窗口，丢弃。1.6（网关 0.20.0）起**不再定时查询**：每次查询都要在服务器上启动一次 Claude Code，而且它会留下一条对话记录，CloudCLI 会把它当成一个项目（以前定时查询留下了几百个空项目）。现在只在管理端点"刷新 Claude 额度"时查一次：管理端经管理通道请网关查（`vps/gateway/gateway_quota.py`），网关在固定目录 `<状态目录>/usage-probe` 里运行查询脚本，查完约 3 秒后经 CloudCLI 的 `DELETE /api/projects/:id?force=true` 删掉这个项目（数据库记录与对话记录一并删除）。网关缓存最近一次结果，推送给所有在线客户端，客户端连上时也先推一次；客户端只读缓存，不会触发查询。管理端每 10 秒读网关状态时一并带回缓存，别处刷新过的数值会自动同步过来。没有网关的服务器，管理端直接运行查询脚本（临时目录）。查询失败时保留上次的数值但标记为过期；越过重置时间而还没拿到新数值时先按满额显示。管理通道另有 `quota.cleanupLegacy`，清理以前定时查询留下的 `/tmp/safe-code-usage-*` 项目。

### 用量统计（`apps/gateway/src/tailindex.ts`、`usage.ts`）

逐行读 `~/.claude/projects` 和 `~/.codex/sessions` 里的对话记录，按消息 ID 去重。每个文件读到哪里、读出了哪些用量，都追加写进状态目录的 `usage/claude.jsonl`、`usage/codex.jsonl`（位置和记录在同一行，偶尔整理），所以网关重启后接着读，不用重读全部记录；对话记录被裁剪或删除后用量仍然在。
读取全部是异步的，在后台进行：正在写的文件每 5 秒看一次，整个目录每 15 秒过一遍；第一次统计最多占半个核，最近用过的对话先读，期间用量接口带 `indexing`（百分比）。查询用量时先把新内容读进来，最多等 4 秒。
最近 15 分钟写过的文件一直保持打开：Claude Code 裁剪时是写好新文件再换名，旧文件里还没读到的部分靠打开着的句柄读完，再从头读新文件。用量记录保留 100 天。

### Claude 的默认设置

- 上下文到 300k 自动压缩、提示缓存 5 分钟：网关启动时补进工作用户的 `~/.claude/settings.json`（`claudedefaults.ts`），只补没有的项。
- 压缩后裁剪对话记录：Claude Code 官方功能，只认启动时的环境变量 `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC=1`，所以由网关安装器设在 CloudCLI 服务的 `service.d/claudefans-transcript-trim.conf` 里。安装器只登记一个等待服务 `claudefans-transcript-trim`：等网关第一次统计完用量（否则没统计到的会丢），再等到没有对话在运行、排队，CloudCLI 名下也没有别的程序（连续三次，每次隔 20 秒），才重启一次 CloudCLI，然后把自己删掉。AI 在后台长期开着程序时会一直等，等到 CloudCLI 下次因别的原因重启时生效。想关掉就把那个文件里的 `=1` 改成 `=0`，再 `systemctl daemon-reload` 并重启 CloudCLI。

### 服务器资源保护（`procs.ts`、`cputame.ts`、`memguard.ts`、`install_gateway.py` 的 `limit_cpu`）

AI 的脚本 = CloudCLI、网关两个服务名下的进程，除去 AI 程序、它们的上级和 ssh。

- CPU 总量：两个服务同属 `claudefans.slice`，合计最多用全部核的 90%；CPU 不够分时这一组只占别人（ssh 等）的一半。换组要重启服务：CloudCLI 由上面的等待服务在空闲重启的那一刻才登记（`service.d/claudefans-cpu.conf`），因为提前登记会让 systemd 马上撤掉它原来的上限；在那之前两个服务仍是各自 75%。
- CPU 优先级：每 4 秒看一遍，持续占 CPU 的脚本降到最低优先级。
- 内存：每秒看一次整机内存。一个脚本（连同它启动的所有进程）超过整机内存的 50%，或者整机可用不到 10% 且它占 15% 以上时，结束占用最多的那个脚本。比例可在网关配置里用 `scriptMemoryPercent` 改，0 为关闭。同时把脚本的 `oom_score_adj` 设为 500，涨得太快来不及检查时，系统也先选脚本。AI 程序本身不设限制。

### Codex 旧对话清理（`apps/gateway/src/codexcleanup.ts`）

Codex 没有自动清理。网关每 6 小时检查一次，主对话和它的全部子代理都超过 30 天没写过时，用 `codex delete --force <ID>` 删除（会连历史数据库里的内容一起删），CloudCLI 刷新列表时自动去掉。用量没统计完时不删。天数可在网关配置里用 `codexKeepDays` 改，0 为不删。

### 已归档的项目和对话（`apps/gateway/src/archivecleanup.ts`）

客户端的"删除"在 CloudCLI 里只是归档。网关每小时看一次归档列表，满 3 天的彻底删除：Claude 删主记录、子代理记录、工具输出和 `file-history`，Codex 用 `codex delete`，agy 用 `agy conversations clean`，最后用 CloudCLI 的 `force=true` 接口去掉列表里的项。CloudCLI 不记归档时间，由网关把第一次看到归档的时刻记在状态目录的 `archived.json`；归档后又用过的从最后一次使用算起，恢复了的重新计。项目文件夹里的文件不动；用量没统计完时不删。天数可在网关配置里用 `archiveKeepDays` 改，0 为不删。

## 数据位置

- 管理端：`%APPDATA%\SmartRouter Manager`（服务器登录信息用 Windows DPAPI 加密）；客户端：`%APPDATA%\SmartRouter Client`（Key 同样加密）。1.23 及以前软件名是中文，装过的电脑继续用原来的 `%APPDATA%\SmartRouter管理端`、`%APPDATA%\SmartRouter客户端`。改名前的 `claudefans` 目录在首次启动时自动复制过来，旧目录保留。
- 本机远程控制：`C:\ProgramData\claudefans\hostbridge`（只监听 127.0.0.1、只允许公钥登录、只允许当前用户的 sshd）。
- 服务器上的本机远程控制配置：`~/.ssh/claudefans-hosts/<keyId>/`（登录密钥、固定指纹的 known_hosts、ssh 配置）。配置开启连接复用（控制套接字 `cm`，空闲 10 分钟断开），一次任务里的命令共用一条回连通道。
- 网关证书：状态目录下的 `acme/`（Let's Encrypt 账户私钥 `account.pem`、服务器私钥 `key.pem`、证书链 `cert.pem`）。0.18.0 以前的 `ca.pem`、`anchor.pem` 等不再使用。
- 网关：程序 `/opt/claudefans/gateway`，清单 `/etc/claudefans/gateway.json`，配置 `~/.config/claudefans-gateway`，状态 `~/.local/state/claudefans-gateway`，systemd 单元 `claudefans-gateway`。
- 网关状态目录里的 `uploads.json` 记录附件归属与上传时间（附件本身在 CloudCLI 的 `~/.cloudcli/assets`，三天后删除）；`interject/` 是插话收件箱。
- 服务器上的项目目录：`~/claudefans-projects/<keyId>/<名称>-<随机 6 位>`。
- 手机：Key 在 Android Keystore 加密后存在应用私有目录；界面设置在 WebView 本地存储。
- 安卓发布签名：`%USERPROFILE%\.smartrouter\android-release.jks`（及口令文件），不进仓库。**换签名会导致已安装的手机无法覆盖升级**，请备份。

这些内部名称保留了改名前的 `claudefans`，这样已经装好的服务器和电脑不需要迁移。
