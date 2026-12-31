import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryUse } from './admission.js';
import { systemMemory } from './memory.js';
import { ScriptFinder, SPARE, type Proc, type Scan } from './procs.js';

/**
 * AI 在服务器上跑的脚本如果吃光内存，整台机器会卡死，连 SSH 都登不上。这里盯着内存，只结束惹事的那个脚本：
 * - 一个脚本（连同它启动的所有进程）占用超过整机内存的一半；
 * - 或者整机可用内存不到 10%，这时结束占用最多的脚本（占用不到 15% 的不算它的责任，不动）。
 * AI 程序本身、CloudCLI 和网关都不会被结束，对话照常进行，AI 会看到命令被强制结束（退出码 137）。
 *
 * 内存涨得太快、来不及检查时由系统自己选一个进程结束：事先把脚本标成优先，不让它选中 CloudCLI。
 * 不用 systemd 的 MemoryMax：它按整个服务算，分不清脚本和对话，会误伤别人（网关 0.33.0 去掉的就是它）。
 */
const LOW = 0.1;
const BLAME = 0.15;
export const SCRIPT_MEMORY_PERCENT = 50;
/** 大进程退出、内存还回来要一点时间：刚结束过一个，先等等再判断 */
const SETTLE_MS = 3000;
/** Codex 自带的命令执行程序，结束它对话就坏了 */
const HELPERS = new Set(['codex-code-mode-host']);

const gb = (n: number) => (n / 2 ** 30).toFixed(1) + ' GB';

export class MemoryGuard {
  private quietUntil = 0;
  private marked = new Set<string>();

  constructor(
    private readonly log: (line: string) => void,
    /** 单个脚本最多用整机内存的百分之几；0 为不限制 */
    private readonly percent = SCRIPT_MEMORY_PERCENT,
    private readonly finder = new ScriptFinder(),
    private readonly memory: () => MemoryUse | undefined = systemMemory,
    private readonly kill: (pid: number) => void = (pid) => void process.kill(pid, 'SIGKILL'),
    private readonly now: () => number = Date.now,
  ) {}

  /** 每秒调用一次，内存宽裕时不看进程；带着现成的扫描结果来时总会看一遍。返回这次结束的进程号。 */
  check(found?: Scan): number[] {
    if (!(this.percent > 0)) return [];
    const mem = this.memory();
    if (!mem) return [];
    const cap = (mem.totalBytes * this.percent) / 100;
    const free = mem.totalBytes - mem.usedBytes;
    const low = free < mem.totalBytes * LOW;
    // 脚本要超过上限，整机占用至少也得有这么多
    if (!found && !low && mem.usedBytes < cap) return [];

    const { procs, isScript } = found ?? this.finder.scan();
    const mine = (p: Proc) => isScript(p) && !HELPERS.has(p.name);
    this.preferOomKill([...procs.values()].filter(mine));
    if (this.now() < this.quietUntil) return [];

    // 同一条命令启动的所有进程算一个脚本，归到最上面那个
    const scripts = new Map<number, Proc[]>();
    for (const p of procs.values()) {
      if (!mine(p) && !SPARE.has(p.name)) continue;
      let top = p;
      for (let up = procs.get(p.ppid); up && mine(up); up = procs.get(up.ppid)) top = up;
      if (!mine(top)) continue; // 单独运行的 ssh
      const list = scripts.get(top.pid);
      if (list) list.push(p);
      else scripts.set(top.pid, [p]);
    }
    const floor = low ? Math.min(cap, mem.totalBytes * BLAME) : cap;
    let worst: { list: Proc[]; bytes: number } | undefined;
    for (const list of scripts.values()) {
      // 粗算会把共用的内存重复计入，超了再细算
      if (list.reduce((n, p) => n + p.memory, 0) <= floor) continue;
      const bytes = list.reduce((n, p) => n + this.exact(p), 0);
      if (bytes > floor && bytes > (worst?.bytes ?? 0)) worst = { list, bytes };
    }
    if (!worst) return [];

    const killed: number[] = [];
    // 先结束上级，免得它把下级重新启动
    const inTree = new Set(worst.list.map((p) => p.pid));
    const depth = (p: Proc) => {
      let d = 0;
      for (let up = p; inTree.has(up.ppid); up = procs.get(up.ppid)!) d++;
      return d;
    };
    for (const p of worst.list.sort((a, b) => depth(a) - depth(b))) {
      try {
        this.kill(p.pid);
        killed.push(p.pid);
      } catch {
        // 刚好退出
      }
    }
    const main = worst.list.reduce((a, b) => (b.memory > a.memory ? b : a));
    this.log(`${worst.bytes > cap ? '脚本占用内存超过上限' : '服务器内存快用完了'}，已结束占用 ${gb(worst.bytes)} 的脚本（${main.name}，共 ${worst.list.length} 个进程；整机 ${gb(mem.totalBytes)}，当时可用 ${gb(free)}）`);
    this.quietUntil = this.now() + SETTLE_MS;
    return killed;
  }

  /** 几个进程共用的内存按份分摊；读不到时用粗算的数 */
  private exact(p: Proc): number {
    try {
      const text = readFileSync(join(this.finder.root, String(p.pid), 'smaps_rollup'), 'utf8');
      const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN);
      const sum = (kb('Pss_Anon') + kb('Pss_Shmem') + kb('SwapPss')) * 1024;
      return Number.isNaN(sum) ? p.memory : sum;
    } catch {
      return p.memory;
    }
  }

  /** 调高自己名下进程的 oom_score_adj 不需要特权，子进程会继承。和 agy 用同一个值（见 agy.ts），谁占得多先结束谁 */
  private preferOomKill(list: Proc[]) {
    const marked = new Set<string>();
    for (const p of list) {
      const id = `${p.pid}:${p.start}`;
      marked.add(id);
      if (this.marked.has(id)) continue;
      const file = join(this.finder.root, String(p.pid), 'oom_score_adj');
      try {
        if (Number(readFileSync(file, 'utf8')) < 500) writeFileSync(file, '500');
      } catch {
        // 刚好退出，或系统不允许
      }
    }
    this.marked = marked;
  }
}
