# 第三方声明

SmartRouter 本身以 GNU AGPL-3.0 发布（见 [LICENSE](LICENSE)）。下面列出的第三方代码和组件保留各自的许可。

## Safe Code

SmartRouter 基于 [Safe Code](https://github.com/Muchuaner/safe-code) 发展而来（参照的上游版本：提交 `ac046fb`，Safe Code 0.4.24）。
原项目源码已从本仓库移除，以下文件的全部或部分源自 Safe Code：

- `vps/agent/agent.py`、`vps/agent/network.py`（部署端与出入口 IP 策略；已删去不再使用的功能）
- `vps/probes/resource_stats.py`、`vps/probes/claude_usage.py`（额度探测；新增重置时间解析）
- `packages/core/src/probes/ipPurity.ts`（解析逻辑移植自 `IpIntelligenceService.cs`）
- `packages/core/src/ip.ts`（移植自 `IpPolicy.cs`）
- `apps/gateway/src/pricing.ts`（移植自 `pricing.py`）
- `apps/client/src/main/hostbridge-install.ps1`（改编自 `HostBridgeInstall.ps1`）

这些文件随 SmartRouter 整体以 AGPL-3.0 分发，其中源自 Safe Code 的部分同时保留 Safe Code 的 MIT 声明：

```
MIT License

Copyright (c) 2026 Safe Code contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## smarttree

客户端的消息渲染、复制为 Word、上下文圆环、翻页按钮、搜索、设置页等部分移植自作者本人的 smarttree 项目，
相关文件开头均有注明（`apps/client/src/renderer/src/rich/`、`components/UsageRing.tsx`、`components/SettingsModal.tsx` 等）。

## 随安装包分发的组件

| 组件 | 用途 | 许可 |
| --- | --- | --- |
| [Win32-OpenSSH](https://github.com/PowerShell/Win32-OpenSSH) 10.4.0.0p1-Preview（未修改的 `OpenSSH-Win64.zip`） | 客户端的本机远程控制（sshd） | 见压缩包内 LICENSE.txt；构建时校验固定的 SHA-256，安装时核验微软数字签名 |
| Electron / Chromium | 桌面应用运行时 | MIT；Chromium 各组件许可见安装目录 `LICENSES.chromium.html` |
| React、antd、@ant-design/icons、dayjs | 界面 | MIT |
| markdown-it、markdown-it-texmath、KaTeX、mathml2omml | 消息渲染、公式、复制公式到 Word | MIT |
| highlight.js | 代码高亮 | BSD-3-Clause |
| ssh2、ws | SSH 与 WebSocket | MIT |
| [OkHttp](https://github.com/square/okhttp)、Okio、Kotlin 标准库 | 安卓版的 HTTPS 与 WebSocket（证书固定） | Apache-2.0 |

## 服务器上的软件

Ubuntu、XFCE、xrdp、Fcitx5、Google Chrome、Node.js、nftables、[CloudCLI](https://github.com/siteboon/claudecodeui) 与 Claude Code 在部署时从各自官方渠道安装，
不随本项目分发，许可与条款由各自提供方给出。Claude Code 受 Anthropic 条款约束，用户以自己的账户授权。

## 数据来源

IP 纯净度数据来自 [Net.Coffee](https://ip.net.coffee)，查询只发送 IP 本身，评分不代表 Anthropic 的判断。
