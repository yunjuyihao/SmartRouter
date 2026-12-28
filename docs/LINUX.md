# Linux 电脑客户端

SmartRouter Client 现在可以在 Linux 上运行。管理端仍只支持 Windows；你可以在 Windows 管理端或网关签发 Key，然后在 Linux 客户端粘贴使用。

## 运行要求

- 普通用户（不要用 root 启动客户端）。
- `bubblewrap`（命令 `bwrap`）：本机远程控制的工作区沙箱。
- OpenSSH 的 `sshd` 和 `ssh-keygen`：客户端会在临时目录启动自己的 sshd，不依赖、也不修改系统的 SSH 服务或 `~/.ssh/authorized_keys`。
- 系统密钥环（`gnome-keyring` / `libsecret` 或 KWallet）可选。没有可用密钥环时，Electron 会退回 `basic_text`，Key 只由文件权限保护，不等同于 Windows DPAPI 的安全级别。

常见发行版的包名：

```sh
# Debian / Ubuntu
sudo apt install bubblewrap openssh-server

# Fedora
sudo dnf install bubblewrap openssh-server

# Arch
sudo pacman -S bubblewrap openssh
```

安装 OpenSSH 只是为了得到 `sshd` 和 `ssh-keygen` 可执行文件；不需要启用系统 sshd 服务。NixOS 可以把 `pkgs.bubblewrap` 和 `pkgs.openssh` 加入 `environment.systemPackages`。

## 构建和启动

```sh
pnpm install
pnpm dev:client                 # 开发模式
pnpm --filter @claudefans/client build
pnpm dist:client:linux          # AppImage
```

Linux AppImage 输出在 `apps/client/release/SmartRouter-Client-Linux-<版本>.AppImage`。发布脚本目前仍以 Windows 安装包为主，Linux AppImage 需要单独构建。

## 本机工作区沙箱

打开会话前先在项目设置里选择本机文件夹。Linux 客户端会为当前 Key 的**所有已绑定项目文件夹**启动一个临时 sshd：

- sshd 只监听 `127.0.0.1` 的随机端口，网关公钥和主机密钥都在临时目录里；客户端退出或重新配置后清理。
- 每条远程命令都在独立的 bubblewrap 命名空间里执行。沙箱只读挂载系统程序和 `/etc`，读写挂载已绑定的项目文件夹；不会挂载真实用户主目录、`~/.ssh`、浏览器数据、其他磁盘目录。
- 本机文件夹的授权来自本机文件 `~/.config/SmartRouter Client/linux-folders.json`（0600）；只有服务器上的同一个项目仍指向同一个路径时才会挂载。服务器单方面把项目的 `localFolder` 改成另一个目录，不会让客户端挂载它。
- 项目在服务器上被删除后，本机授权也会被清理；服务器把项目文件夹改成与这里不同的路径时，界面会显示未绑定，重新选择即可。
- 系统 SSH 的端口 22 和 `authorized_keys` 不会被动用；项目文件夹里的符号链接也不能绕过挂载边界。
- 沙箱隔离的是文件系统，不是网络：进程仍可访问网络。
- 沙箱里的 `HOME` 是临时的 `/tmp/home`，不包含本机用户配置和凭据。需要项目本机工具链时请使用系统级安装或项目自己的依赖。

这是 Key 级的目录范围：同一把 Key 下绑定的项目文件夹都进入沙箱，还没有做到按会话或按项目分别授权。真正的按会话/工作区隔离仍需要网关侧改造，见 [SmartRouter issue #1](https://github.com/yunjuyihao/SmartRouter/issues/1)。

如果缺少 `bwrap`、`sshd` 或 `ssh-keygen`，侧栏会显示本机远程控制不可用及具体原因。

## 测试

需要当前环境能执行 `bwrap`、`sshd`、`ssh` 和 `ssh-keygen`：

```sh
pnpm --filter @claudefans/client exec vitest run test/linuxbridge.test.ts
```

测试会验证：项目目录可读写；真实主目录、工作区外的文件和指向工作区外的符号链接不可读；未授权密钥不能登录；系统 `~/.ssh/authorized_keys` 不被修改。
