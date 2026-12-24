import { readdirSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { basename, join } from 'node:path';

/**
 * AI 在服务器上跑的脚本如果持续占满 CPU，会拖慢所有人的对话。这里定期找出这样的进程，把优先级降到最低：
 * CPU 有空时照常跑，别的进程要用时让路。总量上限（SSH 始终登得上）由 systemd 的 CPUQuota 负责，见 install_gateway.py。
 *
 * 只看 AI 程序所在服务（CloudCLI、网关）名下的进程，不碰 AI 程序本身、它们的上级（CloudCLI、网关）和 ssh（远程控制用）。
 * 按服务而不是按父子关系找：脚本脱离父进程后（父进程被杀、setsid）仍在同一个服务里。
 */
const AI = new Set(['claude', 'codex', 'agy']);
const SPARE = new Set(['ssh', 'scp', 'sftp']);
/** /proc 里的时间单位：每秒 100 格（Linux 固定值） */
const HZ = 100;
/** 累计用满 10 秒 CPU，且最近一段时间平均占用超过一个核的 30% */
const MIN_TICKS = 10 * HZ;
const BUSY = 0.3;

export interface Proc {
  pid: number;
  ppid: number;
  nice: number;
  /** 已用 CPU（含已结束的子进程：不断重启的短命脚本算在它的上级头上） */
  ticks: number;
  start: string;
  cgroup: string;
  name: string;
}

function readProc(root: string, pid: number, uid: string): Proc | undefined {
  try {
    const dir = join(root, String(pid));
    if (/^Uid:\s+(\d+)/m.exec(readFileSync(join(dir, 'status'), 'utf8'))?.[1] !== uid) return undefined;
    const stat = readFileSync(join(dir, 'stat'), 'utf8');
    // 进程名可能含空格和括号，从最后一个右括号之后开始数
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const n = (i: number) => Number(f[i]);
    return {
      pid,
      ppid: n(1),
      ticks: n(11) + n(12) + n(13) + n(14),
      nice: n(16),
      start: f[19] ?? '',
      cgroup: readFileSync(join(dir, 'cgroup'), 'utf8').trim(),
      name: basename(readFileSync(join(dir, 'cmdline'), 'utf8').split('\0')[0] ?? ''),
    };
  } catch {
    return undefined; // 刚好退出
  }
}

export class CpuTamer {
  private seen = new Map<string, number>();
  private last = 0;
  /** 出现过 AI 程序的服务：AI 退出后，它留下的脚本仍要管 */
  private readonly groups = new Set<string>();

  constructor(
    private readonly log: (line: string) => void,
    private readonly root = '/proc',
    private readonly self = process.pid,
    private readonly uid = String(process.getuid?.() ?? ''),
    private readonly lower: (tid: number) => void = (tid) => setPriority(tid, 19),
    private readonly now: () => number = Date.now,
  ) {}

  /** 检查一遍；返回这次降了优先级的进程号。 */
  check(): number[] {
    let pids: number[];
    try {
      pids = readdirSync(this.root).filter((d) => /^\d+$/.test(d)).map(Number);
    } catch {
      return []; // 不是 Linux
    }
    const procs = new Map<number, Proc>();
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
    const at = this.now();
    const elapsed = ((at - this.last) / 1000) * HZ;
    const seen = new Map<string, number>();
    const lowered: number[] = [];
    for (const p of procs.values()) {
      const id = `${p.pid}:${p.start}`;
      seen.set(id, p.ticks);
      const before = this.seen.get(id);
      if (before === undefined || p.nice >= 19 || p.ticks < MIN_TICKS || (p.ticks - before) / elapsed < BUSY) continue;
      if (!this.groups.has(p.cgroup) || spared.has(p.pid) || SPARE.has(p.name) || this.isService(p)) continue;
      if (this.renice(p.pid)) {
        lowered.push(p.pid);
        this.log(`进程 ${p.pid}（${p.name}）持续占用 CPU，已降到最低优先级`);
      }
    }
    this.seen = seen;
    this.last = at;
    return lowered;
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

  /** Linux 的优先级按线程算：逐个线程降；之后新开的线程和子进程自动继承 */
  private renice(pid: number): boolean {
    let done = false;
    try {
      for (const tid of readdirSync(join(this.root, String(pid), 'task'))) {
        try {
          this.lower(Number(tid));
          done = true;
        } catch {
          // 线程刚好结束
        }
      }
    } catch {
      // 进程刚好结束
    }
    return done;
  }
}
