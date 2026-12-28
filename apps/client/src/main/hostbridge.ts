import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import installScript from './hostbridge-install.ps1?raw';

/** 官方 Win32-OpenSSH 10.4.0.0p1-Preview 完整包的 SHA-256（与 Safe Code 使用的同一版本）。 */
export const OPENSSH_SHA256 = 'b67ff8becd203502190ec42ac7787c24c2cd3325ed7700485fe7a1c83d2a7957';

export const HOSTBRIDGE_ROOT = join(process.env.ProgramData ?? 'C:\\ProgramData', 'claudefans', 'hostbridge');

// 系统程序用完整路径：个别电脑的 PATH 被改坏，按名字找不到 powershell、schtasks
const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
export const POWERSHELL = join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SCHTASKS = join(SYSTEM32, 'schtasks.exe');

export interface HostBridgeState {
  port: number;
  username: string;
  hostKey: string;
}

export type HostPlatform = 'win32' | 'linux';

export type HostBridgeStatus =
  | { state: 'ready'; port: number; username: string; hostname: string; hostKey: string; platform: HostPlatform; message?: string }
  | { state: 'missing' | 'stopped' | 'installing' | 'failed'; message: string };

/** Windows 常驻 sshd 与 Linux 临时工作区沙箱共用的接口。 */
export interface HostBridgeLike {
  status(folders?: string[]): Promise<HostBridgeStatus>;
  authorize(publicKey: string): void;
  install(): Promise<void>;
  close?(): Promise<void> | void;
}

const run = (file: string, args: string[], timeout = 30_000) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      resolve({ code: error ? (typeof code === 'number' ? code : 1) : 0, out: String(stdout) + String(stderr) || (error?.message ?? '') }); // 没有输出时带上原因（例如程序无法启动、超时）
    });
  });

const tcpOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = connect(port, '127.0.0.1');
    const done = (ok: boolean) => (s.destroy(), resolve(ok));
    s.setTimeout(2000, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryOnce = (n: number) => {
      const port = 49152 + Math.floor(Math.random() * 16000);
      const server = createServer();
      server.once('error', () => (n > 30 ? reject(new Error('找不到空闲端口')) : tryOnce(n + 1)));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
    };
    tryOnce(0);
  });
}

function readState(): HostBridgeState | undefined {
  try {
    const s = JSON.parse(readFileSync(join(HOSTBRIDGE_ROOT, 'state.json'), 'utf8').replace(/^\uFEFF/, '')) as { Port: number; Username: string; HostKey: string };
    if (Number.isInteger(s.Port) && typeof s.HostKey === 'string') return { port: s.Port, username: s.Username, hostKey: s.HostKey };
  } catch {
    /* 未安装 */
  }
  return undefined;
}

const SID = /S-1-\d+(?:-\d+)+/g;
/** 命令输出的第一行（报错时给用户看） */
const brief = (out: string) => out.trim().split(/\r?\n/)[0]?.trim().slice(0, 120) ?? '';

/**
 * 当前 Windows 账户的 SID 与用户名。
 * 用户名直接取自系统（Unicode，中文不会乱码）。SID 先用系统自带的 whoami 读：不依赖 PowerShell，
 * 安全软件拦截 PowerShell、公司电脑限制 PowerShell 或 PowerShell 启动超时都不影响；读不到再用 PowerShell。
 * whoami 按系统代码页输出，账户名部分可能是乱码，但只从中取 SID（纯 ASCII）。
 */
export async function currentAccount(): Promise<{ sid: string; username: string }> {
  let username = '';
  try {
    username = userInfo().username;
  } catch {
    /* 退回环境变量 */
  }
  username ||= process.env.USERNAME ?? '';
  const tried: string[] = [];
  const lastSid = (out: string) => [...out.matchAll(SID)].pop()?.[0];
  const whoami = await run(join(SYSTEM32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  let sid = whoami.code === 0 ? lastSid(whoami.out) : undefined;
  if (!sid) {
    tried.push(`whoami：${brief(whoami.out) || `退出码 ${whoami.code}`}`);
    const ps = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value']);
    sid = ps.code === 0 ? lastSid(ps.out) : undefined;
    if (!sid) tried.push(`PowerShell：${brief(ps.out) || `退出码 ${ps.code}`}`);
  }
  if (!username) throw new Error('无法识别当前 Windows 账户：读不到用户名');
  if (!sid) throw new Error(`无法识别当前 Windows 账户（${tried.join('；')}）`);
  return { sid, username };
}

/** 安装脚本没有写出结果时，根据提权进程的输出和进度记录说明原因 */
export function explainNoResult(r: { code: number; out: string }, log: string[]): string {
  const detail = brief(r.out);
  if (r.code === 1223 || /CF_UAC_CANCELED|canceled|cancelled|取消|1223/i.test(r.out)) return '你取消了管理员授权';
  if (/ENOENT|ETIMEDOUT|spawn /i.test(r.out)) return `无法启动 PowerShell（${detail}）。请确认系统的 Windows PowerShell 没有被删除或禁用`;
  if (log.length === 0)
    return '安装脚本没有运行：多半是安全软件（如 360、火绒、电脑管家）拦截了以管理员身份运行的 PowerShell。请在安全软件里允许 SmartRouter Client 后重试'
      + `（退出码 ${r.code}${detail ? '，' + detail : ''}）`;
  const last = (log.at(-1) ?? '').replace(/^\d\d:\d\d:\d\d /, '');
  return `安装中途停止了（最后一步：${last}；退出码 ${r.code}）。可能被安全软件结束了，请在安全软件里允许后重试`;
}

/**
 * 本机远程控制：电脑上常驻一个只监听 127.0.0.1 的 sshd（SYSTEM 计划任务，开机自启），
 * 只接受当前网关的那把公钥、只允许当前 Windows 用户。首次安装需要管理员确认一次。
 */
export class HostBridge implements HostBridgeLike {
  constructor(
    private readonly payload: string,
    private readonly workDir: string,
  ) {}

  async status(_folders: string[] = []): Promise<HostBridgeStatus> {
    if (process.platform !== 'win32') return { state: 'failed', message: '本机远程控制仅支持 Windows' };
    const s = readState();
    if (!s) return { state: 'missing', message: '尚未安装本机远程控制组件' };
    if (!(await tcpOpen(s.port))) {
      // 计划任务可能被意外停止：普通权限可以尝试重新启动它
      await run(SCHTASKS, ['/Run', '/TN', 'claudefans-HostBridge']);
      for (let i = 0; i < 10 && !(await tcpOpen(s.port)); i++) await new Promise((r) => setTimeout(r, 500));
      if (!(await tcpOpen(s.port))) return { state: 'stopped', message: '本机 sshd 没有运行，需要重新安装（管理员确认一次）' };
    }
    return { state: 'ready', port: s.port, username: s.username, hostname: hostname().replace(/[^A-Za-z0-9-]/g, '').slice(0, 63) || 'PC', hostKey: s.hostKey, platform: 'win32' };
  }

  /** 写入网关的登录公钥（只保留这一把）。authorized_keys 已授权当前用户修改，不需要管理员。 */
  authorize(publicKey: string) {
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( \S+)?$/.test(publicKey)) throw new Error('网关公钥格式无效');
    const path = join(HOSTBRIDGE_ROOT, 'authorized_keys');
    const line = publicKey.trim() + '\n';
    if (existsSync(path) && readFileSync(path, 'utf8') === line) return;
    writeFileSync(path, line, { encoding: 'ascii' });
  }

  /** 以管理员身份运行安装脚本（弹出一次 UAC）。 */
  async install(): Promise<void> {
    if (!existsSync(this.payload)) throw new Error('缺少 OpenSSH 安装包，请重新安装 SmartRouter Client');
    const digest = createHash('sha256').update(readFileSync(this.payload)).digest('hex');
    if (digest !== OPENSSH_SHA256) throw new Error('OpenSSH 安装包校验失败，已停止安装');
    const { sid, username } = await currentAccount();
    // 中文、空格、#、@ 等都支持（sshd 配置里加了引号并做了转义）；Windows 用户名本身不允许引号和反斜杠
    if (!/^[^"\\\x00-\x1f\x7f\uFFFD]{1,64}$/.test(username) || username !== username.trim()) throw new Error(`当前 Windows 用户名「${username}」无法用于本机远程控制`);
    const port = readState()?.port ?? (await freePort());
    const nonce = randomBytes(16).toString('hex');
    mkdirSync(this.workDir, { recursive: true });
    const requestPath = join(this.workDir, 'request.json');
    // 安装脚本的进度记录（保留到下次安装，方便排查）
    const logPath = requestPath + '.log';
    rmSync(logPath, { force: true });
    writeFileSync(requestPath, JSON.stringify({ Nonce: nonce, Sid: sid, Username: username, Port: port, Zip: this.payload, ZipSha256: OPENSSH_SHA256 }));
    // 提升权限后的进程不继承环境变量：把请求文件路径和本次的随机数写进脚本开头
    const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const script = `$env:CF_HOSTBRIDGE_REQUEST = ${quote(requestPath)}\n$env:CF_HOSTBRIDGE_NONCE = '${nonce}'\n` + installScript;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // 取消 UAC 时 Start-Process 抛出 Win32 错误 1223；输出改成 UTF-8，中文系统的报错也能读懂
    const elevate = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
      `try { $p = Start-Process -FilePath ${quote(POWERSHELL)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode }`,
      "catch { $e = $_.Exception; while ($e) { if ($e.NativeErrorCode -eq 1223) { 'CF_UAC_CANCELED'; exit 1223 }; $e = $e.InnerException }; $_.Exception.Message; exit 2 }",
    ].join(' ');
    const readResult = (): { Nonce?: string; Ready?: boolean; Error?: string } => {
      try {
        return JSON.parse(readFileSync(join(HOSTBRIDGE_ROOT, 'result.json'), 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        return {}; // 用户取消了 UAC、脚本没运行时没有结果文件
      }
    };
    const readLog = () => {
      try {
        return readFileSync(logPath, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean);
      } catch {
        return [];
      }
    };
    try {
      // 等待时间含用户看 UAC 弹窗的时间，给足 15 分钟
      const r = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', elevate], 15 * 60_000);
      let result = readResult();
      // 安全软件扫描时结果文件可能晚一点才落盘
      for (let i = 0; i < 6 && result.Nonce !== nonce && readLog().length > 0; i++) {
        await new Promise((ok) => setTimeout(ok, 500));
        result = readResult();
      }
      if (result.Nonce !== nonce) throw new Error(explainNoResult(r, readLog()));
      if (!result.Ready) throw new Error(result.Error || '安装失败');
    } finally {
      try {
        unlinkSync(requestPath);
      } catch {
        /* 已删除 */
      }
    }
  }
}
