import { spawn } from 'node:child_process';
import { CodexRpcError, withCodexAppServer } from './codex-rpc.js';
import { CLAUDE_USAGE_PY } from './embedded.js';
import type { AgyQuotaView } from './agy.js';

export type { AgyQuotaView };

/** 服务器上 Codex（ChatGPT 订阅）的额度：主窗口通常是 5 小时，次窗口通常是 1 周，窗口长度以 Codex 返回的为准。 */
export interface CodexQuotaView {
  state: 'available' | 'unavailable';
  /** 已用百分比 0–100 */
  primaryUsed?: number;
  /** 窗口长度（分钟） */
  primaryWindowMins?: number;
  /** 重置时间（毫秒时间戳） */
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  /** 订阅类型（plus、pro 等） */
  plan?: string;
  reason?: string;
  at: number;
  stale?: boolean;
  /** 没登录、或不是订阅登录：不再沿用上次的额度 */
  signedOut?: boolean;
}

export interface QuotaView {
  state: 'available' | 'unavailable';
  /** 已用百分比 0–100 */
  fiveHourUsed?: number;
  sevenDayUsed?: number;
  /** 重置时间（毫秒时间戳）；Claude Code 没显示时缺省 */
  fiveHourResetsAt?: number;
  sevenDayResetsAt?: number;
  reason?: string;
  /** 数值的采样时间。查询失败时沿用上次成功的数值，at 不变，stale=true */
  at: number;
  stale?: boolean;
  /** 没登录、或不是订阅登录：不再沿用上次的额度 */
  signedOut?: boolean;
  /** Codex 的额度；服务器上没有 Codex 时缺省（0.25.0 起） */
  codex?: CodexQuotaView;
  /** Antigravity 的额度；服务器上没有 agy 时缺省（0.35.0 起） */
  agy?: AgyQuotaView;
}

/**
 * 服务器上 Claude 订阅的 5 小时与本周额度。网关以工作用户身份运行 Claude Code 的 /usage（与管理端相同的脚本）。
 *
 * 只在有人手动刷新时查询（1.6 起不再定时查询）：每次查询都要启动一次 Claude Code，而且它会留下一条对话记录，
 * CloudCLI 会把它当成一个项目。查询固定在 workdir 里进行，查完由 after 经 CloudCLI 删掉这个项目。
 * 客户端只读缓存；每次查到新数值都通知 onUpdate（网关据此推送给所有在线客户端）。
 * Codex 的额度在同一次刷新里经 Codex app-server 查询（不产生对话记录），与 Claude 的并行。
 */
const ms = (seconds: unknown) => (typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : undefined);

export interface QuotaProbeOptions {
  onUpdate?: (view: QuotaView) => void;
  /** 替代真实查询（测试用） */
  runner?: () => Promise<QuotaView>;
  /** 查询 Codex 额度；不提供或返回 undefined 表示服务器上没有 Codex */
  codex?: () => Promise<CodexQuotaView | undefined>;
  /** 查询 Antigravity 额度；不提供或返回 undefined 表示服务器上没有 agy */
  agy?: () => Promise<AgyQuotaView | undefined>;
  /** 固定的查询目录；路径过长时不用（终端一行显示不下，脚本认不出信任提示） */
  workdir?: string;
  /** 每次查询结束后调用（清理 CloudCLI 里留下的项目），失败不影响结果 */
  after?: () => Promise<unknown>;
}

export class QuotaProbe {
  private cache: QuotaView | undefined;
  /** 上次查询（无论成败）的时间：手动刷新至少间隔 20 秒 */
  private checkedAt = 0;
  private pending: Promise<QuotaView> | undefined;

  constructor(private readonly opts: QuotaProbeOptions = {}) {}

  /** 当前缓存的数值（没有查过时为空），不触发查询。 */
  peek(): QuotaView | undefined {
    return this.cache;
  }

  /** 手动查询一次。20 秒内重复刷新直接返回上次结果；同时到来的多个请求只查询一次。 */
  refresh(): Promise<QuotaView> {
    if (this.cache && Date.now() - this.checkedAt < 20_000) return Promise.resolve(this.cache);
    if (!this.pending) {
      const codex = this.opts.codex ? this.opts.codex().catch((): CodexQuotaView => ({ state: 'unavailable', reason: 'Codex 额度查询失败', at: Date.now() })) : Promise.resolve(undefined);
      const agy = this.opts.agy ? this.opts.agy().catch((): AgyQuotaView => ({ state: 'unavailable', reason: 'Antigravity 额度查询失败', at: Date.now() })) : Promise.resolve(undefined);
      this.pending = Promise.all([(this.opts.runner ?? (() => this.run()))(), codex, agy])
        .then(([claude, c, g]) => {
          this.checkedAt = Date.now();
          let v: QuotaView = { ...claude };
          delete v.codex;
          delete v.agy;
          // 查询失败：保留上一次成功的数值，但采样时间不变并标记为过期。退出登录不是一时失败，不沿用
          if (v.state !== 'available' && !v.signedOut && this.cache?.state === 'available') v = { ...this.cache, reason: v.reason, stale: true };
          const lastCodex = this.cache?.codex;
          if (c && c.state !== 'available' && !c.signedOut && lastCodex?.state === 'available') c = { ...lastCodex, reason: c.reason, stale: true };
          if (c) v.codex = c;
          else delete v.codex;
          const lastAgy = this.cache?.agy;
          if (g && g.state !== 'available' && !g.signedOut && lastAgy?.state === 'available') g = { ...lastAgy, reason: g.reason, stale: true };
          if (g) v.agy = g;
          else delete v.agy;
          this.cache = v;
          try {
            this.opts.onUpdate?.(v);
          } catch {
            /* 推送失败不影响查询结果 */
          }
          void this.opts.after?.().catch(() => undefined);
          return v;
        })
        .finally(() => (this.pending = undefined));
    }
    return this.pending;
  }

  private run(): Promise<QuotaView> {
    return new Promise((resolve) => {
      const dir = this.opts.workdir && this.opts.workdir.length <= 90 ? [this.opts.workdir] : [];
      const child = spawn('python3', ['-I', '-', ...dir], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 70_000);
      child.stdout.on('data', (d) => (out += d));
      child.on('error', () => resolve({ state: 'unavailable', reason: '服务器上无法运行额度查询', at: Date.now() }));
      child.on('close', () => {
        clearTimeout(timer);
        try {
          const r = JSON.parse(out.trim().split('\n').pop() ?? '') as { state: string; windows?: Record<'five_hour' | 'seven_day', { used: number; resets_at?: number } | undefined>; reason?: string };
          if (r.state === 'available') resolve({
              state: 'available',
              fiveHourUsed: r.windows?.five_hour?.used,
              sevenDayUsed: r.windows?.seven_day?.used,
              fiveHourResetsAt: ms(r.windows?.five_hour?.resets_at),
              sevenDayResetsAt: ms(r.windows?.seven_day?.resets_at),
              at: Date.now(),
            });
          else resolve({ state: 'unavailable', reason: r.reason ?? '额度暂不可用', ...(CLAUDE_SIGNED_OUT.test(r.reason ?? '') ? { signedOut: true } : {}), at: Date.now() });
        } catch {
          resolve({ state: 'unavailable', reason: '额度查询超时或没有结果', at: Date.now() });
        }
      });
      child.stdin.end(CLAUDE_USAGE_PY);
    });
  }
}

const AUTH_HINT = /auth|log ?in|sign ?in|credential/i;
/** 额度脚本报的原因里，属于"没登录 / 不是订阅登录 / 没装"的几种（"订阅已登录，但……"是一时失败，不算） */
const CLAUDE_SIGNED_OUT = /请先.*登录|未使用 Claude 订阅登录|API 或第三方认证|尚未安装 Claude Code/;

/**
 * 经 Codex app-server 的 account/rateLimits/read 读 Codex 额度。没登录、用 API Key 登录（没有订阅额度）时给出原因。
 */
export async function readCodexQuota(launcher: string[], home: string, setHome: boolean, timeoutMs = 20_000): Promise<CodexQuotaView> {
  const at = Date.now();
  type Window = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null } | null | undefined;
  type Snapshot = { primary?: Window; secondary?: Window; planType?: string | null } | null | undefined;
  try {
    const result = await withCodexAppServer(
      launcher,
      home,
      setHome,
      async (call) => {
        try {
          return { limits: (await call('account/rateLimits/read', { excludeResetCreditDetails: true })) as { rateLimits?: Snapshot; rateLimitsByLimitId?: Record<string, Snapshot> | null } };
        } catch (error) {
          if (!(error instanceof CodexRpcError)) throw error;
          // 读不到额度时看看账户状态，给出能照着做的原因
          const account = (await call('account/read', {}).catch(() => undefined)) as { account?: { type?: string } | null } | undefined;
          return { error, account: account?.account };
        }
      },
      timeoutMs,
    );
    if (result.error) {
      const { error, account } = result;
      if (account?.type === 'apiKey') return { state: 'unavailable', reason: '服务器上的 Codex 用的是 API Key 登录，没有订阅额度', signedOut: true, at };
      if (account === null || AUTH_HINT.test(error.rpcMessage)) return { state: 'unavailable', reason: '服务器上的 Codex 还没登录：在服务器终端运行 codex login', signedOut: true, at };
      return { state: 'unavailable', reason: 'Codex 额度暂不可用：' + error.rpcMessage, at };
    }
    if (!result.limits) return { state: 'unavailable', reason: 'Codex 没有返回额度数据', at };
    const snap = result.limits.rateLimitsByLimitId?.codex ?? result.limits.rateLimits;
    if (!snap || (!snap.primary && !snap.secondary)) return { state: 'unavailable', reason: 'Codex 没有返回额度数据', at };
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
    return {
      state: 'available',
      primaryUsed: num(snap.primary?.usedPercent),
      primaryWindowMins: num(snap.primary?.windowDurationMins),
      primaryResetsAt: ms(snap.primary?.resetsAt),
      secondaryUsed: num(snap.secondary?.usedPercent),
      secondaryWindowMins: num(snap.secondary?.windowDurationMins),
      secondaryResetsAt: ms(snap.secondary?.resetsAt),
      plan: typeof snap.planType === 'string' && snap.planType !== 'unknown' ? snap.planType : undefined,
      at,
    };
  } catch (error) {
    return { state: 'unavailable', reason: 'Codex 额度查询失败：' + (error as Error).message, at };
  }
}
