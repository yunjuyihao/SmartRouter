# 发布流程

每次在 GitHub 上发布新版本时照此执行。

## 1. 改版本号

**约定**：
- 管理端、电脑客户端、安卓版**三端共用一个版本号**，从 1.0 开始，**每次更新小数点后第一位加一**：1.0 → 1.1 → 1.2……
  package.json 里写成三段式（`1.1.0`），安装包名随之变成 `Setup 1.1.0.exe`、`SmartRouter-1.1.0.apk`。
- **网关单独计数，每次网关代码有改动都必须往前加一**：0.13.0 → 0.14.0……
  管理端只按版本号判断服务器要不要更新；网关代码改了版本号不变，服务器就不会升级。

| 位置 | 改什么 |
| --- | --- |
| `package.json`、`apps/manager/package.json`、`apps/client/package.json`、`apps/mobile/package.json`、`packages/core/package.json` | `version` 改成新的三端版本号，例如 `1.1.0` |
| `apps/mobile/android/app/build.gradle.kts` | `versionName` 改成同一版本（例如 `"1.1"`）；`versionCode` 加一（否则手机无法覆盖安装） |
| `apps/gateway/src/version.ts` 与 `apps/gateway/package.json` | 网关有改动时：`GATEWAY_VERSION` 和 `version` 一起往前加一 |
| `apps/gateway/src/chat.ts` | `GUIDANCE_VERSION`（给 Claude 的说明文字有改动时） |

在 `CHANGELOG.md` 里写下这一版的变化。

## 2. 检查与打包（Windows 本机）

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm dist:manager
pnpm dist:client
pnpm dist:mobile
```

产物：

- `apps/manager/release/SmartRouter管理端 Setup <版本>.exe`
- `apps/client/release/SmartRouter客户端 Setup <版本>.exe`
- `apps/mobile/release/SmartRouter-<版本>.apk`

安卓版用 `%USERPROFILE%\.smartrouter\android-release.jks` 签名。**一定要用同一个签名**，换签名后已安装的手机只能卸载重装。签名文件和口令只保存在本机，请另外备份，绝不能进仓库。

## 3. 发布前检查

- [ ] `git status` 里没有个人文件和签名密钥：`keystore.properties`、`*.jks`、`.env`、`.cf-*` 都已被 `.gitignore` 排除。
- [ ] 仓库与历史里没有服务器地址、密码、Key（`cf1…`）、Claude 令牌（`sk-ant-…`）。`apps/gateway/test/fixtures` 里的证书和私钥只用于测试，可以公开。
- [ ] 在一台全新的 VPS 上走一遍 README 的"快速开始"。
- [ ] 用新管理端升级已有服务器的网关，确认旧客户端仍能连上。

## 4. 在 GitHub 上发布

1. 提交并推送，打标签 `v<版本>`。
2. 新建 Release，标题 `SmartRouter <版本>`，正文用 `CHANGELOG.md` 里这一版的内容。
3. 上传三个安装包，并附上 SHA-256 校验值：

```powershell
Get-FileHash apps\manager\release\*.exe, apps\client\release\*.exe, apps\mobile\release\*.apk -Algorithm SHA256 | Format-List
```

安装包没有代码签名证书，Windows SmartScreen 会提示"未知发布者"，需要点"更多信息 → 仍要运行"。可以在 Release 说明里写明这一点。
