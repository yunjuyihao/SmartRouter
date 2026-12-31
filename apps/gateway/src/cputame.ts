import { readdirSync } from 'node:fs';
import { setPriority } from 'node:os';
import { join } from 'node:path';
import { ScriptFinder, type Scan } from './procs.js';

/**
 * AI 在服务器上跑的脚本如果持续占满 CPU，会拖慢所有人的对话。这里定期找出这样的进程，把优先级降到最低：
 * CPU 有空时照常跑，别的进程要用时让路。总量上限（SSH 始终登得上）由 systemd 的 CPUQuota 负责，见 install_gateway.py。
 */
/** /proc 里的时间单位：每秒 100 格（Linux 固定值） */
const HZ = 100;
/** 累计用满 10 秒 CPU，且最近一段时间平均占用超过一个核的 30% */
const MIN_TICKS = 10 * HZ;
const BUSY = 0.3;

export class CpuTamer {
  private seen = new Map<string, number>();
  private last = 0;

  constructor(
    private readonly log: (line: string) => void,
    private readonly finder = new ScriptFinder(),
    private readonly lower: (tid: number) => void = (tid) => setPriority(tid, 19),
    private readonly now: () => number = Date.now,
  ) {}

  /** 检查一遍；返回这次降了优先级的进程号。 */
  check({ procs, isScript }: Scan = this.finder.scan()): number[] {
    const at = this.now();
    const elapsed = ((at - this.last) / 1000) * HZ;
    const seen = new Map<string, number>();
    const lowered: number[] = [];
    for (const p of procs.values()) {
      const id = `${p.pid}:${p.start}`;
      seen.set(id, p.ticks);
      const before = this.seen.get(id);
      if (before === undefined || p.nice >= 19 || p.ticks < MIN_TICKS || (p.ticks - before) / elapsed < BUSY || !isScript(p)) continue;
      if (this.renice(p.pid)) {
        lowered.push(p.pid);
        this.log(`进程 ${p.pid}（${p.name}）持续占用 CPU，已降到最低优先级`);
      }
    }
    this.seen = seen;
    this.last = at;
    return lowered;
  }

  /** Linux 的优先级按线程算：逐个线程降；之后新开的线程和子进程自动继承 */
  private renice(pid: number): boolean {
    let done = false;
    try {
      for (const tid of readdirSync(join(this.finder.root, String(pid), 'task'))) {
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
