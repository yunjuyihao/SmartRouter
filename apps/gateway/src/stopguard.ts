import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CloudCli } from './cloudcli.js';
type Frame = Record<string, unknown>;

interface RunningEntry {
  sessionId: string;
  background?: boolean;
  canInterrupt?: boolean;
  statusText?: string;
  tasks?: Array<{ taskId?: string }>;
}

export interface StopGuardContext {
  cloud: CloudCli;
  /** 经网关自有连接发给 CloudCLI */
  dispatch(frame: Frame): Promise<void>;
  /** 通知这把 Key 的在线客户端 */
  notify(keyId: string, frame: Frame): void;
  log(message: string): void;
  /** Claude Code 的会话登记目录，默认 ~/.claude/sessions */
  sessionsDir?: string;
  /** 各步骤的等待时间（毫秒），测试时缩短 */
  steps?: number[];
}

/**
 * 默认节奏：3 秒、8 秒复查并重发停止；14 秒向 Claude 进程发 SIGINT；20 秒 SIGTERM；
 * 26 秒连同它启动的子进程一起 SIGKILL；32 秒仍未停判定失败。
 * （高负载时 CloudCLI 的"停止"常常要等很久甚至不生效，实际多半靠 SIGINT 才停下，所以不再等半分钟才动手。）
 */
const DEFAULT_STEPS = [3_000, 8_000, 14_000, 20_000, 26_000, 32_000];
/** 每一步做什么（与默认的 steps 一一对应；steps 的最后一步总是判定失败） */
const ACTIONS = ['resend', 'resend', 'SIGINT', 'SIGTERM', 'SIGKILL', 'fail'] as const;

/**
 * 停止兜底：客户端点了停止（或网关因掉线停止任务）后，确认 CloudCLI 真的停了。
 *
 * 可能停不下来的情况：
 * - 这一轮已结束但后台任务还在跑，CloudCLI 认为"没有运行中的一轮"，chat.abort 被拒；
 * - interrupt() 失败，运行继续；
 * - 停止指令在网关与 CloudCLI 之间丢失。
 *
 * 做法：按节奏复查 CloudCLI 的运行列表，还在就重发停止、逐个停止后台任务；仍不停，
 * 按 Claude Code 自己的会话登记（~/.claude/sessions/<pid>.json）找到这个会话的进程，
 * 核对进程启动时间后依次 SIGINT、SIGTERM，最后连同子进程 SIGKILL。只会动这一个会话的进程；
 * 在用户终端里直接运行的 Claude（不归 CloudCLI 管）不杀，只报告。
 *
 * Codex 对话没有这样的登记：找打开着这段对话记录文件的 codex 进程（见 codexProcessOf）。
 *
 * 停止后 CloudCLI 已把这一轮记为结束、但 Claude 进程还没退出（还在执行工具）时，运行列表里它显示为
 * "不能中断"——这和终端里直接运行的 Claude 一样。两者靠进程的启动参数区分：CloudCLI 经 SDK 启动的进程
 * 带 --input-format stream-json，终端里交互运行的不带。
 */
export class StopGuard {
  private readonly guarding = new Map<string, NodeJS.Timeout>();
  /** 会话 → Claude 会话 ID（停止开始时就查好：CloudCLI 卡住时也能找到进程） */
  private readonly providerIds = new Map<string, string>();

  constructor(private readonly ctx: StopGuardContext) {}

  /** alreadySent：停止指令已由客户端自己的连接发出，这里只负责复查。 */
  stop(sessionId: string, keyId: string, reason: string, alreadySent = false): void {
    if (!alreadySent) void this.ctx.dispatch({ type: 'chat.abort', sessionId }).catch(() => undefined);
    // 已在复查中：停止指令照发，复查流程不重复开
    if (this.guarding.has(sessionId)) return;
    const steps = this.ctx.steps ?? DEFAULT_STEPS;
    void this.providerId(sessionId).catch(() => undefined);
    this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'stopping' });
    const run = async (step: number) => {
      // 期间已被 cancel（新的一轮开始了）
      if (!this.guarding.has(sessionId)) return;
      this.guarding.delete(sessionId);
      const action = step >= steps.length - 1 ? 'fail' : ACTIONS[Math.min(step, ACTIONS.length - 2)]!;
      const next = () => {
        if (step < steps.length - 1) this.schedule(sessionId, run, step + 1, steps);
      };
      let entry: RunningEntry | undefined;
      try {
        entry = await this.runningEntry(sessionId);
      } catch (error) {
        // 读不到运行列表（CloudCLI 卡住或在重启）：到了该动手的时候，直接看这个会话的 Claude 进程还在不在忙
        this.ctx.log(`停止复查失败 ${sessionId}：${(error as Error).message}`);
        const proc = action === 'resend' || action === 'fail' ? undefined : await this.processOf(sessionId, true).catch(() => undefined);
        if (proc) entry = { sessionId, canInterrupt: true };
        else if (step < steps.length - 1) return next();
        else return this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'unknown', error: '无法确认是否已停止' });
      }
      if (!entry) {
        if (step > 0) this.ctx.log(`会话 ${sessionId} 已停止（${reason}，第 ${step + 1} 次复查）`);
        this.providerIds.delete(sessionId);
        return this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'stopped' });
      }
      if (entry.canInterrupt === false && !entry.background) {
        // 用户在终端里直接运行的 Claude：不归 CloudCLI 管，也不该由网关强行结束。
        // CloudCLI 自己启动、停止后还没退出的进程也显示成这样：那是我们要停的，继续往下走
        const proc = await this.processOf(sessionId).catch(() => undefined);
        if (!proc?.sdk) {
          return this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'failed', error: '这个对话正在服务器终端里直接运行，无法从这里停止' });
        }
      }
      if (action === 'resend') {
        this.ctx.log(`会话 ${sessionId} 在停止后仍在运行，重发停止（${reason}）`);
        if (!entry.background && entry.canInterrupt !== false) void this.ctx.dispatch({ type: 'chat.abort', sessionId }).catch(() => undefined);
        for (const task of entry.tasks ?? []) {
          if (typeof task.taskId === 'string') void this.ctx.dispatch({ type: 'chat.stop-task', sessionId, taskId: task.taskId }).catch(() => undefined);
        }
      } else if (action !== 'fail') {
        const proc = await this.processOf(sessionId).catch(() => undefined);
        if (proc) {
          this.ctx.log(`会话 ${sessionId} 仍未停止，向 Claude 进程 ${proc.pid} 发送 ${action}（${reason}）`);
          const targets = action === 'SIGKILL' ? [...descendantsOf(proc.pid), proc.pid] : [proc.pid];
          for (const pid of targets) {
            try {
              process.kill(pid, action);
            } catch {
              /* 进程刚好已退出 */
            }
          }
        }
        this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'forcing' });
      } else {
        this.ctx.log(`会话 ${sessionId} 无法停止（${reason}）`);
        return this.ctx.notify(keyId, { kind: 'cf_stop_status', sessionId, state: 'failed', error: '服务器上的任务没能停下来，请在管理端检查这台服务器' });
      }
      next();
    };
    this.schedule(sessionId, run, 0, steps);
  }

  private schedule(sessionId: string, run: (step: number) => Promise<void>, step: number, steps: number[]) {
    const delay = steps[step]! - (step > 0 ? steps[step - 1]! : 0);
    const timer = setTimeout(() => void run(step), Math.max(0, delay));
    timer.unref?.();
    this.guarding.set(sessionId, timer);
  }

  /** 这个会话开始了新的一轮：之前的停止已经过去，不能把新的一轮当成"没停下来"再去停。 */
  cancel(sessionId: string) {
    clearTimeout(this.guarding.get(sessionId));
    this.guarding.delete(sessionId);
  }

  close() {
    for (const t of this.guarding.values()) clearTimeout(t);
    this.guarding.clear();
  }

  private async runningEntry(sessionId: string): Promise<RunningEntry | undefined> {
    const data = await this.ctx.cloud.data<{ sessions?: RunningEntry[] }>('GET', '/api/providers/sessions/running');
    return (data?.sessions ?? []).find((s) => s.sessionId === sessionId);
  }

  private async providerId(sessionId: string): Promise<string | undefined> {
    const cached = this.providerIds.get(sessionId);
    if (cached) return cached;
    const id = (await this.ctx.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
    if (typeof id === 'string' && id) this.providerIds.set(sessionId, id);
    return id;
  }

  /**
   * 这个会话的 Claude Code 进程：按它自己的会话登记查找，并核对进程启动时间，防止进程号被复用。
   * sdk：是否由 CloudCLI 经 SDK 启动（不是用户在终端里直接运行的）。busyOnly：只要正在忙的（登记里 status 为 busy）。
   */
  private async processOf(sessionId: string, busyOnly = false): Promise<{ pid: number; sdk: boolean } | undefined> {
    const providerId = await this.providerId(sessionId);
    if (!providerId) return undefined;
    const dir = this.ctx.sessionsDir ?? join(homedir(), '.claude', 'sessions');
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)).slice(0, 256);
    } catch {
      /* 没有 Claude 的会话登记 */
    }
    for (const name of names) {
      let record: { pid?: unknown; sessionId?: unknown; procStart?: unknown; status?: unknown };
      try {
        record = JSON.parse(readFileSync(join(dir, name), 'utf8')) as typeof record;
      } catch {
        continue;
      }
      if (record.sessionId !== providerId || typeof record.pid !== 'number' || record.pid <= 1) continue;
      if (busyOnly && record.status !== 'busy') continue;
      if (process.platform === 'linux' && typeof record.procStart === 'string') {
        try {
          const stat = readFileSync(`/proc/${record.pid}/stat`, 'utf8');
          if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] !== record.procStart) continue;
        } catch {
          continue;
        }
      }
      return { pid: record.pid, sdk: launchedBySdk(record.pid) };
    }
    // Codex 对话：没有会话登记，找打开着这段对话记录文件（rollout-…-<Codex 对话 ID>.jsonl）的 codex 进程
    return codexProcessOf(providerId);
  }
}

/**
 * 正在写这段 Codex 对话记录的进程（只在 Linux 上可用）。CloudCLI 经 SDK 用 codex exec 运行，
 * 用户在终端里直接运行的交互式 codex 不带 exec（sdk 为 false，不会被强行结束）。
 */
function codexProcessOf(threadId: string): { pid: number; sdk: boolean } | undefined {
  if (process.platform !== 'linux' || !/^[\w-]{8,80}$/.test(threadId)) return undefined;
  const suffix = `-${threadId}.jsonl`;
  let pids: string[];
  try {
    pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return undefined;
  }
  for (const pid of pids) {
    let args: string[];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (!args[0] || !/(^|\/)codex$/.test(args[0])) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.endsWith(suffix) && target.includes('/rollout-')) return { pid: Number(pid), sdk: args.includes('exec') };
      } catch {
        /* 刚关闭 */
      }
    }
  }
  return undefined;
}

/** CloudCLI 经 SDK 启动的 Claude Code 进程带 --input-format stream-json；终端里交互运行的不带。读不到时按不是处理。 */
function launchedBySdk(pid: number): boolean {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const i = args.indexOf('--input-format');
    return (i >= 0 && args[i + 1] === 'stream-json') || args.includes('--input-format=stream-json');
  } catch {
    return false;
  }
}

/** 一个进程启动的全部子孙进程（只在 Linux 上可用；SIGKILL 时一起结束，免得留下没人管的命令） */
function descendantsOf(root: number): number[] {
  if (process.platform !== 'linux') return [];
  const children = new Map<number, number[]>();
  try {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        const list = children.get(ppid) ?? [];
        list.push(Number(name));
        children.set(ppid, list);
      } catch {
        /* 进程刚退出 */
      }
    }
  } catch {
    return [];
  }
  const out: number[] = [];
  const walk = (pid: number) => {
    for (const c of children.get(pid) ?? []) {
      if (out.includes(c)) continue;
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}
