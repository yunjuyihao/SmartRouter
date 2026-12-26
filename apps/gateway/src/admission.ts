import type { Limits } from './state.js';

/** 并发名额按对话类型分开算：Claude、Codex、Antigravity 各有各的整机上限和单 Key 上限 */
export type Pool = 'claude' | 'codex' | 'agy';
export const poolOf = (provider: unknown): Pool => (provider === 'codex' ? 'codex' : provider === 'agy' ? 'agy' : 'claude');

export interface Job {
  keyId: string;
  sessionId: string;
  /** 对话类型，缺省按 Claude 算 */
  provider?: Pool;
  enqueuedAt: number;
  /** 获准运行时调用：把消息真正发给 CloudCLI */
  dispatch(): void;
  /** 排队期间保留的原消息：客户端切换对话、重连后恢复显示，取消排队时放回输入框 */
  message?: QueuedMessage;
  /** 排队位置或原因变化时通知客户端 */
  notify?(info: QueueInfo): void;
}

/** 为什么在排：key = 这把 Key 自己的名额用完；server = 整台服务器这一类满了；memory = 名额够，在等内存降下来 */
export type QueueReason = 'key' | 'server' | 'memory';

export interface QueueInfo {
  /** 在同类对话里排第几 */
  position: number;
  reason: QueueReason;
  provider: Pool;
  /** 占用的名额 / 上限：reason 为 key 时是这把 Key 的，其余是整台服务器的 */
  active: number;
  max: number;
}

export interface QueuedMessage {
  clientMessageId?: string;
  content: string;
  attachments: Array<Record<string, unknown>>;
}

export interface MemoryUse {
  usedBytes: number;
  totalBytes: number;
}

/** 对话刚启动时内存还没涨上来：启动后这段时间内，按每个对话 RESERVE_BYTES 预留，免得一下子放行太多 */
const SETTLE_MS = 10_000;
const RESERVE_BYTES = 250 * 1024 * 1024;

export type AdmitResult = { status: 'started' } | ({ status: 'queued' } & QueueInfo) | { status: 'rejected'; reason: string };

interface Active {
  keyId: string;
  provider: Pool;
  startedAt: number;
}

/**
 * 并发与排队：Claude 对话整机最多 total 个、每把 Key 最多 perKey 个同时运行；Codex 对话分开算，
 * 整机最多 codexTotal 个、每把 Key 最多 codexPerKey 个。两类共用一个等待队列（最多 queue 个）。
 * 队列先进先出；某类或某把 Key 已到上限时，它的排队项让给后面能跑的项先跑（Claude 满了不挡 Codex）。
 *
 * 内存保护：内存占用到 memoryPercent（0 = 关闭）后，有名额也先排队，降下来再按顺序放行；已在运行的不受影响。
 * 没有任何对话在运行时仍放行一个：占内存的若是别的程序，等下去也不会降，不能让大家一直排着。
 *
 * 运行中的会话以 CloudCLI 的"正在运行"列表为准定期校正（reconcile），
 * 即使客户端掉线、漏掉 complete 事件，名额也不会永久泄漏。
 */
export class Admission {
  private readonly active = new Map<string, Active>();
  private queue: Job[] = [];
  /** 上次告诉客户端的位置与原因，recheck 时只通知有变化的 */
  private readonly told = new WeakMap<Job, string>();

  /** memory：读取整机内存占用；读不到时返回 undefined，不做内存保护 */
  constructor(private limits: () => Limits, private memory: () => MemoryUse | undefined = () => undefined) {}

  snapshot() {
    const perKey: Record<string, { active: number; queued: number }> = {};
    const byProvider: Record<Pool, { active: number; queued: number }> = { claude: { active: 0, queued: 0 }, codex: { active: 0, queued: 0 }, agy: { active: 0, queued: 0 } };
    for (const a of this.active.values()) {
      (perKey[a.keyId] ??= { active: 0, queued: 0 }).active++;
      byProvider[a.provider].active++;
    }
    for (const j of this.queue) {
      (perKey[j.keyId] ??= { active: 0, queued: 0 }).queued++;
      byProvider[poolOf(j.provider)].queued++;
    }
    return { active: this.active.size, queued: this.queue.length, memoryWaiting: this.queue.filter((j) => this.infoOf(j).reason === 'memory').length, limits: this.limits(), byProvider, perKey };
  }

  /** 每把 Key 按对话类型分的运行、排队数 */
  perKeyByProvider(): Record<string, Record<Pool, { active: number; queued: number }>> {
    const out: Record<string, Record<Pool, { active: number; queued: number }>> = {};
    const of = (keyId: string) => (out[keyId] ??= { claude: { active: 0, queued: 0 }, codex: { active: 0, queued: 0 }, agy: { active: 0, queued: 0 } });
    for (const a of this.active.values()) of(a.keyId)[a.provider].active++;
    for (const j of this.queue) of(j.keyId)[poolOf(j.provider)].queued++;
    return out;
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  private capOf(pool: Pool): { total: number; perKey: number } {
    const l = this.limits();
    if (pool === 'codex') return { total: l.codexTotal ?? l.total, perKey: l.codexPerKey ?? l.perKey };
    if (pool === 'agy') return { total: l.agyTotal ?? l.total, perKey: l.agyPerKey ?? l.perKey };
    return { total: l.total, perKey: l.perKey };
  }

  private countFor(pool: Pool, keyId?: string): number {
    let n = 0;
    for (const a of this.active.values()) if (a.provider === pool && (keyId === undefined || a.keyId === keyId)) n++;
    return n;
  }

  private hasSlot(job: Job): boolean {
    const pool = poolOf(job.provider);
    const cap = this.capOf(pool);
    return this.countFor(pool) < cap.total && this.countFor(pool, job.keyId) < cap.perKey;
  }

  /** 内存紧张，暂不放行新的对话 */
  private memoryTight(): boolean {
    const percent = this.limits().memoryPercent;
    if (!percent || this.active.size === 0) return false;
    const use = this.memory();
    if (!use || !(use.totalBytes > 0)) return false;
    const now = Date.now();
    let settling = 0;
    for (const a of this.active.values()) if (now - a.startedAt < SETTLE_MS) settling++;
    return (100 * (use.usedBytes + settling * RESERVE_BYTES)) / use.totalBytes >= percent;
  }

  private canStart(job: Job): boolean {
    return this.hasSlot(job) && !this.memoryTight();
  }

  private infoOf(job: Job): QueueInfo {
    const provider = poolOf(job.provider);
    const cap = this.capOf(provider);
    const mine = this.countFor(provider, job.keyId);
    const position = this.positionOf(job);
    if (mine >= cap.perKey) return { position, reason: 'key', provider, active: mine, max: cap.perKey };
    const active = this.countFor(provider);
    return { position, reason: active < cap.total && this.memoryTight() ? 'memory' : 'server', provider, active, max: cap.total };
  }

  /** 这个会话正在排队的消息和它的排队情况 */
  queuedOf(sessionId: string): { job: Job; info: QueueInfo } | undefined {
    const job = this.queue.find((j) => j.sessionId === sessionId);
    return job && { job, info: this.infoOf(job) };
  }

  /** 这把 Key 正在排队的会话 */
  queuedSessions(keyId: string): string[] {
    return this.queue.filter((j) => j.keyId === keyId).map((j) => j.sessionId);
  }

  admit(job: Job): AdmitResult {
    if (this.queue.some((j) => j.sessionId === job.sessionId)) return { status: 'rejected', reason: '该会话已有一条消息在排队' };
    // 同一会话已在运行：交给 CloudCLI 处理（它会回 RUN_IN_PROGRESS），不占新名额。
    if (this.active.has(job.sessionId)) {
      job.dispatch();
      return { status: 'started' };
    }
    // 前面有同类的在排，或有只差内存的在等：不能插队
    if (!this.queue.some((j) => poolOf(j.provider) === poolOf(job.provider) || this.hasSlot(j)) && this.canStart(job)) {
      this.start(job);
      return { status: 'started' };
    }
    if (this.queue.length >= this.limits().queue) return { status: 'rejected', reason: this.hasSlot(job) && this.memoryTight() ? '服务器内存紧张，排队也已满，请稍后再试' : '排队已满，请稍后再试' };
    this.queue.push(job);
    this.pump();
    if (!this.queue.includes(job)) return { status: 'started' };
    const info = this.infoOf(job);
    this.told.set(job, JSON.stringify(info));
    return { status: 'queued', ...info };
  }

  private start(job: Job) {
    this.active.set(job.sessionId, { keyId: job.keyId, provider: poolOf(job.provider), startedAt: Date.now() });
    job.dispatch();
  }

  /** 会话结束（complete/abort/错误）时释放名额并尝试启动排队项。 */
  release(sessionId: string): void {
    if (this.active.delete(sessionId)) this.pump();
  }

  /** 取消排队（例如用户点了停止）。 */
  cancelQueued(sessionId: string): Job | undefined {
    const job = this.queue.find((j) => j.sessionId === sessionId);
    if (!job) return undefined;
    this.queue = this.queue.filter((j) => j !== job);
    this.notifyPositions();
    return job;
  }

  /** 这把 Key 正在运行的会话。 */
  activeOf(keyId: string): string[] {
    return [...this.active].filter(([, a]) => a.keyId === keyId).map(([sessionId]) => sessionId);
  }

  /** 取消这把 Key 全部排队中的消息，返回被取消的消息。 */
  cancelQueuedOf(keyId: string): Job[] {
    const canceled = this.queue.filter((j) => j.keyId === keyId);
    if (canceled.length) {
      this.queue = this.queue.filter((j) => j.keyId !== keyId);
      this.notifyPositions();
    }
    return canceled;
  }

  /** 把 CloudCLI 之外启动的运行（例如网页端）也计入名额，保证上限真实有效。 */
  markRunning(sessionId: string, keyId: string, provider: Pool = 'claude'): void {
    if (!this.active.has(sessionId)) this.active.set(sessionId, { keyId, provider, startedAt: Date.now() });
  }

  /**
   * 用 CloudCLI 的运行列表校正：刚启动 graceMs 内的不动（CloudCLI 可能还没登记）。
   */
  reconcile(runningSessionIds: Set<string>, graceMs = 8_000): void {
    const now = Date.now();
    let changed = false;
    for (const [sessionId, a] of this.active) {
      if (!runningSessionIds.has(sessionId) && now - a.startedAt >= graceMs) {
        this.active.delete(sessionId);
        changed = true;
      }
    }
    if (changed) this.pump();
  }

  /** 定期调用：内存降下来（或限额调高）后放行排队的消息；排队原因变了告诉客户端。 */
  recheck(): void {
    if (!this.queue.length) return;
    this.pump();
    this.notifyPositions(true);
  }

  private pump() {
    let started = false;
    for (let i = 0; i < this.queue.length; ) {
      const job = this.queue[i]!;
      if (this.canStart(job)) {
        this.queue.splice(i, 1);
        this.start(job);
        started = true;
      } else i++;
    }
    if (started) this.notifyPositions();
  }

  /** 排队位置只数同一类对话：Codex 的消息不用等排在前面的 Claude 消息 */
  private positionOf(job: Job): number {
    const pool = poolOf(job.provider);
    let n = 0;
    for (const j of this.queue) {
      if (poolOf(j.provider) === pool) n++;
      if (j === job) break;
    }
    return n;
  }

  private notifyPositions(changedOnly = false) {
    for (const job of this.queue) {
      const info = this.infoOf(job);
      const text = JSON.stringify(info);
      if (changedOnly && this.told.get(job) === text) continue;
      this.told.set(job, text);
      job.notify?.(info);
    }
  }
}
