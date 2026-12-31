import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** AI 程序本身 */
const AI = new Set(['claude', 'codex', 'agy']);
/** 远程控制用的程序，不当作 AI 的脚本 */
export const SPARE = new Set(['ssh', 'scp', 'sftp']);

export interface Proc {
  pid: number;
  ppid: number;
  nice: number;
  /** 已用 CPU（含已结束的子进程：不断重启的短命脚本算在它的上级头上） */
  ticks: number;
  start: string;
  cgroup: string;
  name: string;
  /** 自己占用的内存，字节（含被换到硬盘上的；不含程序文件的缓存） */
  memory: number;
}

export interface Scan {
  /** 本用户的全部进程 */
  procs: Map<number, Proc>;
  /** 是不是 AI 跑的脚本 */
  isScript: (p: Proc) => boolean;
}

function readProc(root: string, pid: number, uid: string): Proc | undefined {
  try {
    const dir = join(root, String(pid));
    const status = readFileSync(join(dir, 'status'), 'utf8');
    if (/^Uid:\s+(\d+)/m.exec(status)?.[1] !== uid) return undefined;
    const stat = readFileSync(join(dir, 'stat'), 'utf8');
    // 进程名可能含空格和括号，从最后一个右括号之后开始数
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const n = (i: number) => Number(f[i]);
    const command = readFileSync(join(dir, 'cmdline'), 'utf8').split('\0')[0] ?? '';
    let kb = 0;
    for (const m of status.matchAll(/^(?:RssAnon|RssShmem|VmSwap):\s+(\d+)/gm)) kb += Number(m[1]);
    return {
      pid,
      ppid: n(1),
      ticks: n(11) + n(12) + n(13) + n(14),
      nice: n(16),
      start: f[19] ?? '',
      cgroup: readFileSync(join(dir, 'cgroup'), 'utf8').trim(),
      // 复用的 ssh 连接把自己的命令改成 “ssh: <路径> [mux]”
      name: command.startsWith('ssh: ') ? 'ssh' : basename(command),
      memory: kb * 1024,
    };
  } catch {
    return undefined; // 刚好退出
  }
}

/**
 * 找出 AI 在服务器上跑的脚本：AI 程序所在服务（CloudCLI、网关）名下的进程，
 * 除去 AI 程序本身、它们的上级（CloudCLI、网关）和 ssh。
 * 按服务而不是按父子关系找：脚本脱离父进程后（父进程被杀、setsid）仍在同一个服务里。
 */
export class ScriptFinder {
  /** 出现过 AI 程序的服务：AI 退出后，它留下的脚本仍要管 */
  private readonly groups = new Set<string>();

  constructor(
    readonly root = '/proc',
    private readonly self = process.pid,
    private readonly uid = String(process.getuid?.() ?? ''),
  ) {}

  /** 不是 Linux 时返回空的 */
  scan(): Scan {
    const procs = new Map<number, Proc>();
    let pids: number[] = [];
    try {
      pids = readdirSync(this.root).filter((d) => /^\d+$/.test(d)).map(Number);
    } catch {
      // 不是 Linux
    }
    for (const pid of pids) {
      const p = readProc(this.root, pid, this.uid);
      if (p) procs.set(pid, p);
    }
    const spared = new Set<number>([this.self]);
    for (const p of procs.values()) {
      if (!AI.has(p.name)) continue;
      this.groups.add(p.cgroup);
      for (let up: Proc | undefined = p; up && !spared.has(up.pid); up = procs.get(up.ppid)) spared.add(up.pid);
    }
    return { procs, isScript: (p) => this.groups.has(p.cgroup) && !spared.has(p.pid) && !SPARE.has(p.name) && !this.isService(p) };
  }

  /** 服务的主进程（CloudCLI）：没有 AI 在跑时它不是任何 AI 的上级，单独认出来 */
  private isService(p: Proc): boolean {
    if (p.ppid !== 1) return false;
    try {
      return readFileSync(join(this.root, String(p.pid), 'cmdline'), 'utf8').includes('/node_modules/@cloudcli-ai/cloudcli/');
    } catch {
      return true;
    }
  }
}
