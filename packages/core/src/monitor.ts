import { EventEmitter } from 'node:events';
import { lookupPurity, type IpPurity } from './probes/ipPurity.js';
import { ProbeWindow, icmpPing, tcpPing } from './probes/network.js';
import {
  adminPrefix,
  readEgressIp,
  readGatewayQuota,
  readGatewayRuntime,
  readQuota,
  readResources,
  readSessionFacts,
  readWorkAccount,
  type AgyQuotaGroup,
  type GatewayQuota,
  type GatewayRuntime,
  type ResourceStats,
  type SessionFacts,
} from './remote.js';
import type { SshSupervisor } from './ssh/supervisor.js';

/** 带时间戳的观测值：值保留到下次成功，失败只更新 error，界面据此显示"数据可能过期"。 */
export interface Observed<T> {
  value?: T;
  at?: number;
  error?: string;
  loading?: boolean;
}

export interface NetworkView {
  latencyMs: number | null;
  lossPercent: number | null;
  samples: number;
  method: 'icmp' | 'tcp';
}

export interface QuotaView {
  fiveHourUsed?: number;
  sevenDayUsed?: number;
  /** 重置时间（毫秒时间戳） */
  fiveHourResetsAt?: number;
  sevenDayResetsAt?: number;
}

/** Codex 订阅额度（已用百分比 0–100，时间为毫秒时间戳，窗口长度为分钟） */
export interface CodexQuotaView {
  primaryUsed?: number;
  primaryWindowMins?: number;
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  plan?: string;
}

/** Antigravity 额度：按模型分组 */
export interface AgyQuotaView {
  groups: AgyQuotaGroup[];
}

export interface MonitorView {
  network: NetworkView;
  facts: Observed<SessionFacts>;
  resources: Observed<ResourceStats>;
  egress: Observed<IpPurity>;
  quota: Observed<QuotaView>;
  /** Codex 额度：和 Claude 额度一起由网关查询（刷新额度时），平时沿用网关缓存的数值 */
  codexQuota: Observed<CodexQuotaView>;
  /** Antigravity 额度：同样由网关一起查询（网关 0.35.0 起） */
  agyQuota: Observed<AgyQuotaView>;
  gateway: Observed<GatewayRuntime>;
}

export interface MonitorIntervals {
  networkMs: number;
  resourcesMs: number;
  egressMs: number;
  gatewayMs: number;
}

const DEFAULT_INTERVALS: MonitorIntervals = {
  networkMs: 3_000,
  resourcesMs: 10_000,
  egressMs: 30 * 60_000,
  gatewayMs: 10_000,
};

type Task = 'network' | 'resources' | 'egress' | 'quota' | 'gateway';

/**
 * 单台服务器的周期观测。每类任务互不阻塞、不重叠；SSH 不可用时跳过远端任务，网络探测照常进行，
 * 这样断联期间仍能看到延迟与丢包的变化。
 */
export class ServerMonitor extends EventEmitter {
  private readonly window = new ProbeWindow(20);
  private method: 'icmp' | 'tcp' = 'icmp';
  private icmpFailuresWhileSshUp = 0;
  private readonly timers = new Map<Task, NodeJS.Timeout>();
  private readonly busy = new Set<Task>();
  private view: MonitorView = {
    network: { latencyMs: null, lossPercent: null, samples: 0, method: 'icmp' },
    facts: {},
    resources: {},
    egress: {},
    quota: {},
    codexQuota: {},
    agyQuota: {},
    gateway: {},
  };
  private stopped = true;
  private readonly intervals: MonitorIntervals;
  private readonly onReady = () => {
    // 重连后立即刷新一次远端数据；会话事实可能因重装系统而变化。
    this.view.facts = {};
    void this.run('resources');
    void this.run('gateway');
    if (!this.view.egress.value || Date.now() - (this.view.egress.at ?? 0) > this.intervals.egressMs) void this.run('egress');
  };

  constructor(
    private readonly ssh: SshSupervisor,
    intervals: Partial<MonitorIntervals> = {},
  ) {
    super();
    this.intervals = { ...DEFAULT_INTERVALS, ...intervals };
  }

  snapshot(): MonitorView {
    return structuredClone(this.view);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.ssh.on('ready', this.onReady);
    this.schedule('network', 0);
    this.schedule('resources', this.intervals.resourcesMs);
    this.schedule('egress', this.intervals.egressMs);
    // 额度不定时查询（每次查询都要在服务器上启动一次 Claude Code）：只在手动刷新时查，平时沿用网关缓存的数值
    this.schedule('gateway', this.intervals.gatewayMs);
    if (this.ssh.state === 'ready') this.onReady();
  }

  stop(): void {
    this.stopped = true;
    this.ssh.off('ready', this.onReady);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** 手动刷新（例如用户点击额度血条）。 */
  refresh(task: Exclude<Task, 'network'>): void {
    void this.run(task);
  }

  /** 定时任务（额度不在其中：只手动刷新） */
  private schedule(task: Exclude<Task, 'quota'>, delay: number) {
    if (this.stopped) return;
    clearTimeout(this.timers.get(task));
    const timer = setTimeout(async () => {
      await this.run(task);
      const next = { network: this.intervals.networkMs, resources: this.intervals.resourcesMs, egress: this.intervals.egressMs, gateway: this.intervals.gatewayMs }[task];
      this.schedule(task, next);
    }, delay);
    timer.unref?.();
    this.timers.set(task, timer);
  }

  private emitUpdate() {
    this.emit('update', this.snapshot());
  }

  private async run(task: Task): Promise<void> {
    if (this.stopped || this.busy.has(task)) return;
    if (task !== 'network' && this.ssh.state !== 'ready') return;
    this.busy.add(task);
    try {
      if (task === 'network') await this.probeNetwork();
      else if (task === 'resources') await this.observe('resources', () => readResources(this.ssh));
      else if (task === 'egress') await this.observe('egress', async () => lookupPurityOrIp(await readEgressIp(this.ssh)));
      else if (task === 'quota') await this.observe('quota', () => this.readQuota());
      else await this.observe('gateway', () => this.readGateway(), true);
    } finally {
      this.busy.delete(task);
    }
  }

  private async probeNetwork() {
    const { host, port } = this.ssh;
    let latency = this.method === 'icmp' ? await icmpPing(host) : await tcpPing(host, port);
    if (this.method === 'icmp') {
      // ICMP 连续失败而 SSH 正常 ⇒ 服务商屏蔽了 ping，改用 TCP 建连测延迟，并清空 ICMP 时代的"丢包"样本。
      this.icmpFailuresWhileSshUp = latency === null && this.ssh.state === 'ready' ? this.icmpFailuresWhileSshUp + 1 : 0;
      if (this.icmpFailuresWhileSshUp >= 5 && this.window.successes === 0) {
        this.method = 'tcp';
        this.window.clear();
        latency = await tcpPing(host, port);
      }
    }
    this.window.push(latency);
    this.view.network = {
      latencyMs: latency ?? null,
      lossPercent: this.window.lossPercent,
      samples: this.window.count,
      method: this.method,
    };
    this.emitUpdate();
  }

  private async facts(): Promise<SessionFacts> {
    if (this.view.facts.value) return this.view.facts.value;
    const facts = await readSessionFacts(this.ssh);
    this.view.facts = { value: facts, at: Date.now() };
    return facts;
  }

  private async readQuota(): Promise<QuotaView> {
    const facts = await this.facts();
    const prefix = adminPrefix(facts);
    if (prefix === null) throw new Error('登录账户既不是 root 也没有免密 sudo，无法读取工作账户的 Claude 额度');
    // 有网关（0.20.0 起）就请网关查：它查完会删掉 Claude Code 留下的对话记录，CloudCLI 里不会多出空项目
    const viaGateway = await readGatewayQuota(this.ssh, prefix);
    if (viaGateway.error) throw new Error(viaGateway.error);
    if (!viaGateway.fallback) {
      const q = viaGateway.quota;
      this.takeCodex(q, true);
      this.takeAgy(q, true);
      if (!q || q.state !== 'available' || q.stale) throw new Error(q?.reason || 'Claude 额度暂不可用');
      return { fiveHourUsed: q.fiveHourUsed, sevenDayUsed: q.sevenDayUsed, fiveHourResetsAt: q.fiveHourResetsAt, sevenDayResetsAt: q.sevenDayResetsAt };
    }
    this.view.codexQuota = { error: '查询 Codex 额度需要 SmartRouter 网关 0.25.0 或更新版本' };
    this.view.agyQuota = {};
    const account = await readWorkAccount(this.ssh, prefix);
    if (!account.username || !account.home) throw new Error('尚未部署工作账户');
    const result = await readQuota(this.ssh, prefix, { username: account.username, home: account.home });
    if (result.state !== 'available') throw new Error(result.reason || 'Claude 额度暂不可用');
    const ms = (s?: number) => (typeof s === 'number' && Number.isFinite(s) ? s * 1000 : undefined);
    return {
      fiveHourUsed: result.windows.five_hour?.used,
      sevenDayUsed: result.windows.seven_day?.used,
      fiveHourResetsAt: ms(result.windows.five_hour?.resets_at),
      sevenDayResetsAt: ms(result.windows.seven_day?.resets_at),
    };
  }

  private async readGateway(): Promise<GatewayRuntime> {
    const prefix = adminPrefix(await this.facts());
    if (prefix === null) throw new Error('登录账户既不是 root 也没有免密 sudo，无法读取网关状态');
    const runtime = await readGatewayRuntime(this.ssh, prefix);
    // 网关缓存的额度比这里的新（例如别处刚刷新过）就直接沿用，不必再查
    const q = runtime.quota;
    if (q && q.state === 'available' && !q.stale && q.at > (this.view.quota.at ?? 0) && !this.view.quota.loading) {
      this.view.quota = { value: { fiveHourUsed: q.fiveHourUsed, sevenDayUsed: q.sevenDayUsed, fiveHourResetsAt: q.fiveHourResetsAt, sevenDayResetsAt: q.sevenDayResetsAt }, at: q.at };
    }
    this.takeCodex(q, false);
    this.takeAgy(q, false);
    return runtime;
  }

  /**
   * 从网关的额度结果里取出 Codex 部分。refreshed=true 表示刚查询过（以它为准）；
   * 否则是网关缓存，只在比现有的新时采用。查询失败时网关仍带着之前的数值（stale），照常显示并附上原因。
   */
  private takeCodex(q: GatewayQuota | null | undefined, refreshed: boolean) {
    if (!q) return;
    const c = q.codex;
    const current = this.view.codexQuota;
    if (!c) {
      if (refreshed) this.view.codexQuota = { error: '服务器上没有可用的 Codex，或网关早于 0.25.0' };
      return;
    }
    if (!refreshed && c.at <= (current.at ?? 0)) return;
    if (c.state === 'available') {
      const { primaryUsed, primaryWindowMins, primaryResetsAt, secondaryUsed, secondaryWindowMins, secondaryResetsAt, plan } = c;
      this.view.codexQuota = {
        value: { primaryUsed, primaryWindowMins, primaryResetsAt, secondaryUsed, secondaryWindowMins, secondaryResetsAt, plan },
        at: c.at,
        error: c.stale ? c.reason || '最近一次查询失败，显示的是之前的数值' : undefined,
      };
    } else {
      this.view.codexQuota = { ...current, error: c.reason || 'Codex 额度暂不可用' };
    }
  }

  /** 从网关的额度结果里取出 Antigravity 部分（规则同 takeCodex）。服务器上没有 agy 时不显示，不当成错误。 */
  private takeAgy(q: GatewayQuota | null | undefined, refreshed: boolean) {
    if (!q) return;
    const g = q.agy;
    const current = this.view.agyQuota;
    if (!g) {
      if (refreshed) this.view.agyQuota = {};
      return;
    }
    if (!refreshed && g.at <= (current.at ?? 0)) return;
    if (g.state === 'available') {
      this.view.agyQuota = {
        value: { groups: (g.groups ?? []).map(({ name, fiveHourUsed, fiveHourResetsAt, weeklyUsed, weeklyResetsAt }) => ({ name, fiveHourUsed, fiveHourResetsAt, weeklyUsed, weeklyResetsAt })) },
        at: g.at,
        error: g.stale ? g.reason || '最近一次查询失败，显示的是之前的数值' : undefined,
      };
    } else {
      this.view.agyQuota = { ...current, error: g.reason || 'Antigravity 额度暂不可用' };
    }
  }

  /** quiet：频繁轮询的任务不发"加载中"更新，避免界面每 10 秒多刷新一次。 */
  private async observe<K extends 'resources' | 'egress' | 'quota' | 'gateway'>(key: K, read: () => Promise<NonNullable<MonitorView[K]['value']>>, quiet = false) {
    const slot = this.view[key] as Observed<unknown>;
    if (!quiet) {
      slot.loading = true;
      this.emitUpdate();
    }
    try {
      const value = await read();
      this.view[key] = { value, at: Date.now() } as MonitorView[K];
    } catch (error) {
      this.view[key] = { ...(this.view[key] as Observed<unknown>), loading: false, error: (error as Error).message } as MonitorView[K];
    }
    this.emitUpdate();
  }
}

/** 纯净度服务不可用时仍保留出口 IP，避免整块显示为空。 */
async function lookupPurityOrIp(ip: string): Promise<IpPurity> {
  try {
    return await lookupPurity(ip);
  } catch {
    return { ip, score: null, location: '', subnetScore: false, geoConflict: false };
  }
}
