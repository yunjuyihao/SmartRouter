# 发布流程

发布用 `scripts/release.mjs` 一步步完成，都在 Windows 本机的仓库根目录执行（`pnpm release <步骤>` 同样可以）。

```sh
node scripts/release.mjs status            # 看当前状态：版本、上次发布、网关要不要升、令牌和安装包是否就绪
node scripts/release.mjs bump              # 升版本号，并在 CHANGELOG.md 顶部加这一版的表格
#   → 补写 CHANGELOG.md 里的"待写"，提交
node scripts/release.mjs check             # 安装依赖、类型检查、测试
node scripts/release.mjs build             # 打三个安装包，收进 release/v<版本>/
node scripts/release.mjs publish --dry-run # 只做发布前检查
node scripts/release.mjs publish           # 打标签、推送、建 GitHub Release、上传安装包
```

## 版本号

- 管理端、电脑客户端、安卓版**三端共用一个版本号**，每次发布小数点后第一位加一：1.23 → 1.24。package.json 里写三段式（`1.24.0`）。
- **网关单独计数，网关代码每次改动都必须加一**：0.34.0 → 0.35.0。管理端只按版本号判断服务器要不要更新，网关改了版本号不变，服务器就不会升级。
  iPhone 网页版嵌在网关里，所以手机网页版和电脑客户端界面代码（`apps/client/src/renderer`、`apps/client/src/shared`）有改动也算网关改动。

`bump` 会改这些地方：

| 位置 | 改什么 |
| --- | --- |
| `package.json`、`apps/manager`、`apps/client`、`apps/mobile` 的 `package.json` | `version` |
| `apps/mobile/android/app/build.gradle.kts` | `versionName`，`versionCode` 加一（否则手机无法覆盖安装） |
| `apps/gateway/src/version.ts` 与 `apps/gateway/package.json` | 自上次发布的标签以来网关相关代码有改动时加一；`--gateway` / `--no-gateway` 可强制 |
| `CHANGELOG.md` | 顶部加这一版的表格和"待写"占位 |

给 Claude 的说明文字有改动时，记得手动改 `apps/gateway/src/chat.ts` 里的 `GUIDANCE_VERSION`。

## 安装包

`build` 先清掉三个 `release` 目录里的旧安装包，再打包，最后把安装包收进仓库根目录的 `release/v<版本>/`（不进 git，更早版本的目录会删掉）：

- `SmartRouter-Manager-Setup-<版本>.exe`（管理端）
- `SmartRouter-Client-Setup-<版本>.exe`（电脑客户端）
- `SmartRouter-Android-<版本>.apk`（安卓版）
- `SHA256SUMS.txt`、`发布说明.md`（GitHub Release 的正文：CHANGELOG 这一版的内容 + 下载说明 + 校验值）

Linux 客户端目前不在这个发布脚本里：在 Linux 机器上用 `pnpm dist:client:linux` 单独构建 AppImage，构建要求见 [docs/LINUX.md](LINUX.md)。Windows 安装包和安卓包仍在 Windows 上构建。

需要 Android SDK（`ANDROID_HOME`）和 JDK 17+（`JAVA_HOME`）。安卓版用 `%USERPROFILE%\.smartrouter\android-release.jks` 签名，**一定要用同一个签名**，换签名后已安装的手机只能卸载重装。签名文件和口令只保存在本机，请另外备份，绝不能进仓库。

安装包没有代码签名证书，Windows SmartScreen 会提示"未知发布者"，发布说明里已写明处理办法。

## 发布

`publish` 先检查，任何一项不通过都不会发布：

- 工作区干净，当前分支跟踪 `origin/main`；
- 各处版本号一致，版本号比上次发布的新，网关代码改了网关版本也升了；
- `CHANGELOG.md` 有这一版且没有"待写"；
- `release/v<版本>/` 里的安装包齐全、校验值对得上、比版本号改动新；
- 自上次发布以来新增的内容里没有 Claude / GitHub 令牌、私钥、Key、签名口令、`keystore.properties`、`*.jks`、`.env` 等。

通过后：给当前提交打标签 `v<版本>`，推送 `main` 和这个标签（不会强推），在 GitHub 上建草稿 Release、上传三个安装包，全部传完才正式发布。中途失败可以直接重跑，已经传好的文件不会重传。

需要一个 GitHub 细粒度令牌（Fine-grained token），只选本仓库，权限只给 **Contents: Read and write**。放在环境变量 `GITHUB_TOKEN`，或保存到 `%USERPROFILE%\.smartrouter\github-token`（不在仓库里）。

发布前再手动确认：

- [ ] 在一台全新的 VPS 上走一遍 README 的"快速开始"。
- [ ] 用新管理端升级已有服务器的网关，确认旧客户端仍能连上。
