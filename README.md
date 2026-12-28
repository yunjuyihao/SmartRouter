# SmartRouter

**一键在 VPS 上部署 Claude Code 与 Codex 环境，经 CloudCLI 转接、由网关管控，电脑与手机双端协同的远程 AI 工作软件。**

Claude Code（以及可选的 Codex）跑在你自己的海外 VPS 上，你在 Windows / Linux 电脑、安卓手机或 iPhone 上和它对话：
电脑上它能直接读写你本机的项目文件夹、运行命令；手机上随时查看进度、补充要求，甚至让它去操作你开着的电脑。

```
 ┌──────────────┐  Key + HTTPS/WSS  ┌────────────────────── VPS（Ubuntu）──────────────────────┐
 │ 电脑客户端    │◀────────────────▶│  SmartRouter 网关 ──▶ CloudCLI ──▶ Claude Code / Codex     │
 │ 手机客户端    │                   │  Key 鉴权 · 项目隔离 · 并发排队 · 插话 · 停止兜底 · 定时    │
 └──────┬───────┘                   └──────────────────────────┬──────────────────────────────┘
        │                                                      │
        └──────────── 本机远程控制（SSH 回连到你的电脑）◀────────┘
 ┌──────────────┐  SSH
 │ 管理端        │────────▶ 部署与维护多台 VPS、安装网关、签发 Key、查看额度与用量
 └──────────────┘
```

## 组成

| 组件 | 位置 | 作用 |
| --- | --- | --- |
| **SmartRouter Manager**（管理端） | `apps/manager`（Windows） | 添加并编号多台服务器；一键部署 Claude 环境；查看延迟、丢包、IP 纯净度、CPU、内存、网关运行/排队数、Claude 5 小时与本周额度（含重置时间）；维护（工作账户、远程桌面、打开 CloudCLI、出入口 IP）；在"全体网关管理"里安装网关、签发 Key、设置并发与排队、查看用量。签发过的 Key 加密保存在本机，随时可再复制。 |
| **网关** | `apps/gateway`（每台 VPS） | 介于客户端和 CloudCLI 之间：Key 鉴权，按 Key 隔离项目与会话，每把 Key 可单独开通 Claude / Codex，两者的并发与排队分开算，断线补发，插话，停止兜底，定时消息，附件管理，用量与额度。 |
| **SmartRouter Client**（电脑客户端） | `apps/client`（Windows、Linux） | 像 Claude Desktop 一样对话。每个项目绑定本机一个文件夹，服务器上的 Claude 通过"本机远程控制"在这个文件夹里干活。Linux 端把它放进只挂载项目文件夹的 bubblewrap 沙箱。 |
| **SmartRouter 安卓版** | `apps/mobile`（Android 8+） | 手机上对话：界面与电脑客户端相同，不需要绑定文件夹；可发文件、从相册选图、拍照。 |
| **iPhone 网页版** | `apps/mobile/webapp`（由网关提供） | 同一套界面的网页版：Safari 打开网关地址、添加到主屏幕后像 App 一样使用。不用装证书，也不需要苹果开发者账号。 |

服务器上的 CloudCLI 保持原样运行，SmartRouter 只是另一个前端：所有对话在 CloudCLI 网页里同样能看到、能续聊。

## 快速开始

**准备**：一台 Ubuntu VPS（root 或免密 sudo 账户），你自己的 Claude 订阅账户（Pro / Max；想用 Codex 还需要 ChatGPT 订阅），Windows 10/11 或 Linux 电脑。

Windows 安装包在本仓库的 Releases 页面下载。安装包没有代码签名证书，Windows 会提示"未知发布者"，点"更多信息 → 仍要运行"即可；下载后可以用 Release 里给出的 SHA-256 核对。Linux 暂时需要从源码构建 AppImage，见 [docs/LINUX.md](docs/LINUX.md)。

1. **部署服务器**：安装 SmartRouter Manager（管理端）→ 添加服务器 → 打开"部署模块"，依次完成：
   更新系统并设置工作用户 → 本土化设置 → 虚拟桌面 → Chrome → 中文输入法 → Claude Code → CloudCLI →（可选）Codex。
2. **登录 Claude**（只需一次，由你本人完成）：
   1. 让 VPS 上的 Claude Code 登录：在维护模块打开远程桌面，开一个终端运行 `claude`，输入 `/login`，按提示用 Claude 订阅账户登录。
   2. 在维护模块打开"CloudCLI 网页界面"，进入设置里的 Claude 登录，点它给出的登录链接，到 Anthropic 官网登录并授权，把页面上的授权码粘贴回去。完成后 CloudCLI 显示已连接。
   3. 用 Codex 的话：在服务器终端运行 `codex login --device-auth` 登录 ChatGPT 账户，再在维护模块运行"检查并更新 GPT 模型"。
3. **安装网关、签发 Key**：先在服务商控制台的安全组（防火墙）里放行 TCP 80 和 443，再在"全体网关管理"里为这台服务器安装网关（网关会自动向 Let's Encrypt 免费申请证书），然后签发 Key（每把 Key 有自己独立的项目和对话，可以分别开通 Claude、Codex）。
4. **电脑**：安装 SmartRouter Client（电脑客户端），点左下角"Key"粘贴。Windows 第一次连接时按提示安装本机远程控制（会弹一次管理员确认）；Linux 需要先安装 `bubblewrap` 和 OpenSSH 的 `sshd`，不需要管理员权限，也不需要启用系统 SSH 服务（见 [docs/LINUX.md](docs/LINUX.md)）。新建项目、选一个本机文件夹，就可以开始对话。
5. **安卓手机**：安装 `SmartRouter-Android-x.y.z.apk`，粘贴同一把 Key 即可。
6. **iPhone**：用 Safari 打开网关地址（Key 里的地址，例如 `https://203.0.113.10`，签发 Key 时管理端会显示），添加到主屏幕，从主屏幕打开后粘贴 Key。详见 [docs/IPHONE.md](docs/IPHONE.md)。

> 一把 Key 同一时间只能连一台电脑（再连会把前一台挤下线），手机不受这个限制。电脑和手机都最多保存三把 Key，在侧栏顶部切换，同一时间只连其中一把。电脑开着时，手机在绑定了文件夹的项目里发的消息，同样可以让 Claude 去操作那台电脑。

## 功能

**对话**
- 流式输出、代码高亮、LaTeX 公式（会提示 Claude 放心使用 Markdown 和公式）、工具调用与思考过程、权限审批、计划确认、提问卡片、任务清单。
- 附件：图片与文件，原文件原样交给 Claude（它可以直接读取或写脚本处理）；附件在服务器上保留三天后自动清理。
- 右键复制为 Markdown 或 Word 可识别的富文本（含公式）；右侧上一条 / 下一条 / 到底部按钮；长对话分页加载。

**在 Claude 工作时**
- 插话：补充信息，它会在下一步看到；这一轮已经结束就作为下一条消息发出，不会丢。后台任务还在跑时发的消息也按插话处理。
- 立即发送：先停下当前这一轮（包括后台任务），确认停了再发。
- 停止兜底：点停止后网关会复查任务是否真的停了，没停就重发、停后台任务，最后结束这个对话的 Claude 进程。
- 后台任务状态与 CloudCLI 一致，完成后自动校正，不会一直转圈。
- 上下文用量圆环，点一下压缩对话（`/compact`）。

**断线与设备**
- 短暂断线自动重连并补上错过的内容。
- 电脑睡眠、关机或客户端被关闭时，服务器上的任务会被停止（客户端主动通知；来不及通知的，网关在 45 秒后兜底）；唤醒后自动重新连上。
- 手机锁屏、切后台导致断线时，任务照常进行，回来接着看。

**其他**
- 定时发送（对接 CloudCLI 的定时消息）；按名称搜索对话；收起侧栏；隐藏到托盘；完成通知；字号与快捷键设置；浅色 / 深色主题。
- 服务器 Claude 额度与重置时间（在管理端手动刷新，不自动查询，客户端显示最近一次的数值）；按官方 API 价格折算的人民币用量（汇率固定为 7）。

## 安全与隔离

- 客户端与网关之间是标准 443 端口上的 HTTPS / WSS。证书由 Let's Encrypt 为网关 IP 免费签发（6 天短期证书，网关自动续期）；电脑与安卓客户端只信任 Let's Encrypt 的根证书并核对 IP，iPhone 上 Safari 直接信任。网关只保存 Key 的摘要。
- 没带 Key 的访问只能看到 iPhone 网页版的页面和普通的 404，看不到接口、错误代码或产品信息；80 端口只用于证书验证，其余请求跳转到 https。
- 本机远程控制的数据经客户端已有的那条连接传输，不另开连接；服务器上的 ssh 复用同一条连接执行多条命令。
- Windows 上的 Key 用 DPAPI 加密保存；Linux 优先用系统密钥环，没有密钥环时退回 Electron 的 `basic_text`，只由 0600 文件权限保护；安卓上用 Android Keystore 加密保存，iPhone 网页版存在主屏幕网页 App 自己的存储里；管理端签发的 Key 同样用 DPAPI 加密保存。
- 每把 Key 只看得到自己的项目、对话和附件；每个项目在服务器上有独立目录。
  这是**逻辑隔离**：所有 Key 的任务都以同一个 Linux 工作用户运行，Key 之间不能当作安全边界；每把 Key 都等同于这台服务器的使用权，请妥善保管。
- 本机远程控制只开放给这把 Key 对应的网关，并且只在客户端连着时可用。
- Windows 版的本机 sshd 登录身份是当前 Windows 用户，项目文件夹是给 AI 的工作目录提示，并不是目录沙箱；它只接受当前网关的密钥。Linux 版用临时 sshd + bubblewrap，只读写本机用户选过的项目文件夹，不挂载真实主目录；这些选择保存在本机，服务器改动项目的文件夹路径不会让客户端自动挂载新目录。同一把 Key 的项目文件夹会一起进入沙箱，还不是按会话/项目分别授权。按会话/工作区授权需要网关和 host 协议继续改造，见 [issue #1](https://github.com/yunjuyihao/SmartRouter/issues/1)。
- Claude 账户由你本人在 VPS 上授权，SmartRouter 不经手你的 Claude 凭据。

## 已知限制

- 管理端只支持 Windows；电脑客户端支持 Windows 和 Linux（Linux 目前需要自行构建 AppImage）。手机端有安卓 App 和 iPhone 网页版（没有 iOS 原生应用和鸿蒙原生应用）。
- Linux 客户端的工作区沙箱是 Key 级目录范围，同一把 Key 下绑定的项目会一起进入；还没有做到按会话/项目分别授权。
- iPhone 网页版切到后台后连接会断开（回来自动重连，任务照常进行），没有推送通知。
- 服务器只支持 Ubuntu。
- 依赖 CloudCLI 的接口，CloudCLI 大版本升级后可能需要同步更新网关。
- 手机没有语音输入按钮，可以直接用输入法自带的语音输入。

## 从源码构建

需要 Node.js 22+ 和 pnpm 10；打包安卓版另需 Android SDK 与 JDK 17+。Windows 安装包在 Windows 上构建；Linux AppImage 在 Linux 上构建。运行和构建 Linux 客户端还需要 `bubblewrap` 与 OpenSSH（`sshd`、`ssh-keygen`），详见 [docs/LINUX.md](docs/LINUX.md)。

```sh
pnpm install
pnpm test              # 全部测试（含断线、丢包、插话、停止兜底、附件等场景）
pnpm typecheck         # 全部类型检查
pnpm dev:manager       # 启动管理端（开发模式）
pnpm dev:client        # 启动客户端（开发模式）
pnpm dist:manager      # 打包管理端安装包（会先打包 iPhone 网页版和网关，二者随管理端分发）
pnpm dist:client       # 打包客户端安装包
pnpm dist:client:linux # 打包 Linux AppImage（在 Linux 上执行）
pnpm dist:mobile       # 打包安卓安装包（首次会在 %USERPROFILE%\.smartrouter 生成发布签名，请妥善备份）
```

安装包输出在 `apps/manager/release`、`apps/client/release`、`apps/mobile/release`。
目录结构与可靠性设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，版本变化见 [CHANGELOG.md](CHANGELOG.md)，发布流程见 [docs/RELEASING.md](docs/RELEASING.md)。

## 使用须知

- SmartRouter 只是一个自托管工具，不提供任何 AI 服务或账户。Claude、Codex 都需要你用**自己的**订阅账户登录，费用和额度都算在你自己的账户上。
- Claude、ChatGPT 的个人订阅一般不允许与他人共用账户。请只在你自己的设备上、以你自己的身份使用，并遵守 Anthropic、OpenAI 以及 VPS 服务商的条款和当地法律。因违反这些条款造成的后果由使用者自行承担。
- 本软件按"原样"提供，不附带任何担保（见 [LICENSE](LICENSE)）。

## 安全问题

发现安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提 Issue。

## 许可

SmartRouter 以 [GNU AGPL-3.0](LICENSE) 发布，Copyright (C) 2026 云居一号。

- 可以自由使用、修改和分发。修改后再分发，或者用修改后的版本给别人提供服务（例如让别人连你改过的网关、用你改过的网页版），都必须按 AGPL-3.0 公开完整的修改后源码。
- SmartRouter 基于 [Safe Code](https://github.com/Muchuaner/safe-code)（MIT）发展而来，源自它的文件保留原有的 MIT 声明；第三方组件及其许可见 [NOTICE.md](NOTICE.md)。

Claude、Claude Code 是 Anthropic 的商标，ChatGPT、Codex 是 OpenAI 的商标；本项目与 Anthropic、OpenAI、CloudCLI 均无关联。
