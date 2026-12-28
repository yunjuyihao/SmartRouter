import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, open, readFile, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { HostBridgeLike, HostBridgeStatus } from './hostbridge';

const run = promisify(execFile);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** 系统目录只读挂载；项目目录之外的用户数据不进入沙箱。 */
const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/nix/store', '/run/current-system', '/run/systemd/resolve'];
const FORBIDDEN_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/dev', '/proc', '/sys', '/nix', '/run'];

async function executable(name: string): Promise<string> {
  const label = name === 'bwrap' ? 'bubblewrap（bwrap）' : name === 'sshd' ? 'OpenSSH 服务（sshd）' : 'OpenSSH（ssh-keygen）';
  let stdout: string;
  try {
    ({ stdout } = await run('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], {
      env: { PATH: process.env.PATH + ':/usr/sbin:/sbin' },
    }));
  } catch {
    throw new Error(`本机远程控制需要系统安装 ${label}`);
  }
  return realpath(stdout.trim());
}

/**
 * 校验 Linux 客户端绑定的目录：必须存在、是真实目录，并且不能是本机主目录、根目录或系统目录。
 * 返回解析后的绝对路径（符号链接会展开）。
 */
export async function normalizeLinuxFolder(value: string): Promise<string> {
  if (!isAbsolute(value) || /[\r\n\x00]/.test(value)) throw new Error('请选择本机的文件夹（Linux 绝对路径）');
  const input = value.replace(/\/+$/, '') || '/';
  let path: string;
  try {
    path = await realpath(input);
  } catch {
    throw new Error(`本机文件夹不存在：${input}`);
  }
  if (!(await stat(path)).isDirectory()) throw new Error(`本机文件夹不是目录：${input}`);
  const home = await realpath(homedir()).catch(() => homedir());
  if (path === '/' || path === home || home.startsWith(path + '/') || !/^\/[^/]+\/.+/.test(path) || FORBIDDEN_DIRS.some((dir) => path === dir || path.startsWith(dir + '/'))) {
    throw new Error('请选择项目自己的文件夹，不要选择系统目录或整个主目录');
  }
  return path;
}

interface LinuxHost {
  dir: string;
  port: number;
  username: string;
  hostname: string;
  hostKey: string;
  server: Server;
  children: Set<ChildProcess>;
  handles: FileHandle[];
  folderKey: string;
}

/**
 * Linux 本机远程控制：每次远程命令都在单独的 bubblewrap 命名空间里执行。
 * 只挂载本 Key 已绑定的项目文件夹和系统程序，不暴露用户主目录；sshd 和网关公钥都在临时目录里，
 * 不会修改系统的 ~/.ssh/authorized_keys，也不会常驻监听 22 端口。
 */
export class LinuxHostBridge implements HostBridgeLike {
  private host: LinuxHost | undefined;
  private publicKey = '';

  async status(folders: string[] = []): Promise<HostBridgeStatus> {
    if (process.getuid?.() === 0) return { state: 'failed', message: '请以普通 Linux 用户运行，不要用 root 启动客户端' };
    const wanted = await resolveFolders(folders);
    const work = [...new Set(wanted.paths)].sort();
    const key = work.join('\0');
    if (this.host && key === this.host.folderKey) {
      if (this.publicKey) this.writeAuthorizedKeys(this.host, this.publicKey);
      return this.ready(this.host, wanted.skipped);
    }
    await this.closeHost();
    try {
      this.host = await this.startHost(work, key);
      if (this.publicKey) this.writeAuthorizedKeys(this.host, this.publicKey);
      return this.ready(this.host, wanted.skipped);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { state: 'failed', message };
    }
  }

  authorize(publicKey: string): void {
    const key = publicKey.trim();
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( \S+)?$/.test(key)) throw new Error('网关公钥格式无效');
    this.publicKey = key;
    if (this.host) this.writeAuthorizedKeys(this.host, this.publicKey);
  }

  /** Linux 不需要安装系统组件。 */
  async install(): Promise<void> {
    /* 系统 sshd 与 bubblewrap 由发行版提供，客户端只检查它们是否存在。 */
  }

  async close(): Promise<void> {
    await this.closeHost();
  }

  private ready(host: LinuxHost, skipped: string[]): HostBridgeStatus {
    let message: string | undefined;
    if (skipped.length) message = `以下文件夹不可用，未挂载：${skipped.join('、')}`;
    return { state: 'ready', port: host.port, username: host.username, hostname: host.hostname, hostKey: host.hostKey, platform: 'linux', message };
  }

  private async closeHost(): Promise<void> {
    const host = this.host;
    if (!host) return;
    this.host = undefined;
    host.server.close();
    for (const child of host.children) child.kill('SIGKILL');
    for (const handle of host.handles) await handle.close().catch(() => undefined);
    await rm(host.dir, { recursive: true, force: true });
  }

  private writeAuthorizedKeys(host: LinuxHost, publicKey: string): void {
    const path = host.dir + '/authorized_keys';
    const temp = path + '.tmp';
    writeFileSync(temp, 'restrict ' + publicKey + '\n', { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  }

  private async startHost(folders: string[], folderKey: string): Promise<LinuxHost> {
    if (process.platform !== 'linux') throw new Error('Linux 本机远程控制只能在 Linux 上使用');
    const [bwrap, sshd, keygen] = await Promise.all([executable('bwrap'), executable('sshd'), executable('ssh-keygen')] as const);
    const account = currentAccount();
    const dir = await mkdtemp(tmpdir() + '/smartrouter-host-');
    const handles: FileHandle[] = [];
    const children = new Set<ChildProcess>();
    const save = (name: string, text: string) => writeFile(dir + '/' + name, text, { mode: 0o600 });
    try {
      await chmod(dir, 0o700);
      for (const folder of folders) {
        const handle = await open(folder, 'r');
        handles.push(handle);
      }
      await run(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', dir + '/host']);
      const hostKey = (await readFile(dir + '/host.pub', 'utf8')).trim().split(/\s+/).slice(0, 2).join(' ');
      await save('authorized_keys', '');
      await save('passwd', `${account.username}:x:${account.uid}:${account.gid}::/tmp/home:/bin/sh\n`);
      await save('group', `${account.username}:x:${account.gid}:\n`);

      const base = [
        '--die-with-parent', '--unshare-all', '--share-net', '--new-session', '--clearenv',
        '--setenv', 'PATH', `/etc/profiles/per-user/${account.username}/bin:/run/current-system/sw/bin:/usr/local/bin:/usr/bin:/bin`,
        '--setenv', 'HOME', '/tmp/home', '--setenv', 'USER', account.username, '--setenv', 'LOGNAME', account.username,
        '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TMPDIR', '/tmp',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/home',
        ...SYSTEM_DIRS.filter((path) => existsSync(path)).flatMap((path) => ['--ro-bind', path, path]),
      ];
      const outer = [
        ...base,
        '--ro-bind', dir, '/control',
        ...folders.flatMap((path, index) => ['--bind', '/proc/self/fd/' + (3 + index), path]),
        '--ro-bind', dir + '/passwd', '/etc/passwd',
        '--ro-bind', dir + '/group', '/etc/group',
      ];
      const inner = [
        bwrap, ...base,
        ...folders.flatMap((path) => ['--bind', path, path]),
        '--chdir', '/tmp/home', '--', '/bin/sh', '-c',
      ];
      await save('command', 'exec ' + inner.map(quote).join(' ') + ' "$SSH_ORIGINAL_COMMAND"\n');
      await save('config', [
        'HostKey /control/host', 'AuthorizedKeysFile /control/authorized_keys',
        'AllowUsers ' + account.username, 'AuthenticationMethods publickey', 'PasswordAuthentication no',
        'KbdInteractiveAuthentication no', 'UsePAM no', 'PermitUserRC no', 'PermitTTY no',
        'DisableForwarding yes', 'LoginGraceTime 15', 'MaxSessions 8', 'UseDNS no',
        'ForceCommand /bin/sh /control/command',
        '',
      ].join('\n'));

      const fds = handles.map((handle) => handle.fd);
      const spawnBwrap = (args: string[], socket: Socket | 'ignore') => {
        const stdio = socket === 'ignore' ? ['ignore', 'ignore', 'pipe', ...fds] : [socket, socket, 'pipe', ...fds];
        const child = spawn(bwrap, [...outer, '--', ...args], { stdio: stdio as any, env: {} }) as ChildProcess;
        child.stderr?.on('data', () => undefined);
        if (socket !== 'ignore') {
          children.add(child);
          child.on('close', () => children.delete(child));
          child.on('error', () => socket.destroy());
        }
        return child;
      };
      // 先验证 sshd 配置和沙箱本身，再开始监听，避免登记出一个连不上的端口。
      for (const args of [[sshd, '-t', '-f', '/control/config'], [...inner, 'true']]) {
        await new Promise<void>((resolve, reject) => {
          const child = spawnBwrap(args, 'ignore');
          let stderr = '';
          child.stderr?.on('data', (data) => (stderr += data));
          child.on('error', reject);
          child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('本机远程控制隔离初始化失败：' + stderr.trim()))));
        });
      }
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        if (children.size >= 8) return socket.destroy();
        const child = spawnBwrap([sshd, '-i', '-e', '-f', '/control/config'], socket);
        child.on('error', () => socket.destroy());
        socket.destroy();
      });
      await new Promise<void>((resolve, reject) => {
        server.on('error', () => undefined);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return {
        dir, port: (server.address() as { port: number }).port, username: account.username,
        hostname: hostname().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 63) || 'PC', hostKey, server, children, handles, folderKey,
      };
    } catch (error) {
      for (const handle of handles) await handle.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
}

function currentAccount(): { username: string; uid: number; gid: number } {
  let username: string;
  let uid: number;
  let gid: number;
  try {
    const info = userInfo();
    username = info.username;
    uid = info.uid;
    gid = info.gid;
  } catch {
    username = process.env.USER ?? '';
    uid = process.getuid?.() ?? -1;
    gid = process.getgid?.() ?? -1;
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) throw new Error('当前 Linux 用户名无法用于本机远程控制');
  if (uid < 0 || gid < 0) throw new Error('无法读取当前 Linux 用户信息');
  return { username, uid, gid };
}

async function resolveFolders(folders: string[]): Promise<{ paths: string[]; skipped: string[] }> {
  const paths: string[] = [];
  const skipped: string[] = [];
  for (const folder of folders) {
    try {
      const resolved = await normalizeLinuxFolder(folder);
      if (!paths.includes(resolved)) paths.push(resolved);
    } catch {
      skipped.push(folder);
    }
  }
  return { paths, skipped };
}
