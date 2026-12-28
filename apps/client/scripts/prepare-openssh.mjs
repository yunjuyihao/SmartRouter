// 准备本机远程控制用的官方 Win32-OpenSSH 安装包（不提交到仓库）。
// 优先复用本机已安装的 Safe Code 里的同一份官方包，否则从 GitHub 官方发布页下载；两者都按 SHA-256 校验。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA256 = 'b67ff8becd203502190ec42ac7787c24c2cd3325ed7700485fe7a1c83d2a7957';
const URL_ = 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip';
const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'openssh', 'OpenSSH-Win64.zip');
const ok = (path) => existsSync(path) && createHash('sha256').update(readFileSync(path)).digest('hex') === SHA256;

// Linux 使用系统 sshd，不需要 Windows 的 OpenSSH 安装包。
if (process.platform !== 'win32') process.exit(0);

if (ok(target)) process.exit(0);
mkdirSync(dirname(target), { recursive: true });
const local = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Safe Code', 'Payloads', 'openssh', 'OpenSSH-Win64.zip');
if (ok(local)) {
  copyFileSync(local, target);
  console.log('已从本机 Safe Code 复制官方 OpenSSH 安装包');
} else {
  console.log('正在下载官方 OpenSSH 安装包…');
  const res = await fetch(URL_, { redirect: 'follow' });
  if (!res.ok) throw new Error('下载失败：' + res.status);
  writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  if (!ok(target)) throw new Error('OpenSSH 安装包校验失败');
}
