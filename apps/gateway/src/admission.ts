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
  /** 排队位置变化时通知客户端 */
  notify?(position: number): void;
}

export type AdmitResult = { status: 'started' } | { status: 'queued'; position: number } | { status: 'rejected'; reason: string };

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
 * 运行中的会话以 CloudCLI 的"正在运行"列表为准定期校正（reconcile），
 * 即使客户端掉线、漏掉 complete 事件，名额也不会永久泄漏。
 */
export class Admission {
  private readonly active = new Map<string, Active>();
  private queue: Job[] = [];

  constructor(private limits: () => Limits) {}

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
    return { active: this.active.size, queued: this.queue.length, limits: this.limits(), byProvider, perKey };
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

  private canStart(job: Job): boolean {
    const pool = poolOf(job.provider);
    const cap = this.capOf(pool);
    return this.countFor(pool) < cap.total && this.countFor(pool, job.keyId) < cap.perKey;
  }

  admit(job: Job): AdmitResult {
    if (this.queue.some((j) => j.sessionId === job.sessionId)) return { status: 'rejected', reason: '该会话已有一条消息在排队' };
    // 同一会话已在运行：交给 CloudCLI 处理（它会回 RUN_IN_PROGRESS），不占新名额。
    if (this.active.has(job.sessionId)) {
      job.dispatch();
      return { status: 'started' };
    }
    if (!this.queue.some((j) => poolOf(j.provider) === poolOf(job.provider)) && this.canStart(job)) {
      this.start(job);
      return { status: 'started' };
    }
    if (this.queue.length >= this.limits().queue) return { status: 'rejected', reason: '排队已满，请稍后再试' };
    this.queue.push(job);
    this.pump();
    return this.queue.includes(job) ? { status: 'queued', position: this.positionOf(job) } : { status: 'started' };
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
  cancelQueued(sessionId: string): boolean {
    const before = this.queue.length;
    this.queue = this.queue.filter((j) => j.sessionId !== sessionId);
    if (this.queue.length !== before) {
      this.notifyPositions();
      return true;
    }
    return false;
  }

  /** 这把 Key 正在运行的会话。 */
  activeOf(keyId: string): string[] {
    return [...this.active].filter(([, a]) => a.keyId === keyId).map(([sessionId]) => sessionId);
  }

  /** 取消这把 Key 全部排队中的消息，返回被取消的会话。 */
  cancelQueuedOf(keyId: string): string[] {
    const canceled = this.queue.filter((j) => j.keyId === keyId).map((j) => j.sessionId);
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

  private notifyPositions() {
    for (const job of this.queue) job.notify?.(this.positionOf(job));
  }
}
