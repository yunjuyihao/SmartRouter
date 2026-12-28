import WebSocket from 'ws';
import type { UploadStore } from './uploads.js';
import { poolOf, type Admission, type Job, type QueueInfo } from './admission.js';
import type { CloudCli } from './cloudcli.js';
import { hostGuidance, serverGuidance, stripGuidance, validHostUser, type HostSsh } from './hostssh.js';
import type { Interjections } from './interject.js';
import type { StopGuard } from './stopguard.js';
import type { TunnelPeer, Tunnels } from './tunnel.js';
import type { Ownership } from './ownership.js';
import type { AgyRuntime } from './agy.js';
import { providerDenied, type GatewayState, type KeyRecord } from './state.js';

type Frame = Record<string, unknown>;

/** 说明文字有改动时加一：已有会话的下一条消息会重新附上一次新说明。 */
const GUIDANCE_VERSION = 'g6';

const INBOUND = new Set(['chat.send', 'chat.edit-send', 'chat.abort', 'chat.stop-task', 'chat.subscribe', 'chat.permission-response', 'cf.host.register', 'cf.stopAll', 'cf.interject', 'cf.sendNow']);
/** 客户端不能指定的运行参数：工作目录一律取会话所在项目，防止越权访问其他目录。 */
export const FORBIDDEN_OPTIONS = ['cwd', 'projectPath', 'sessionId'];

export interface ChatContext {
  cloud: CloudCli;
  ownership: Ownership;
  admission: Admission;
  state: GatewayState;
  hostSsh: HostSsh;
  tunnels: Tunnels;
  /** 附件路径 → 上传它的 Key；发送时只放行本 Key 上传的附件 */
  uploads: UploadStore;
  log(message: string): void;
  /** 客户端全部掉线后，等多久仍未重连就停止这把 Key 的任务（毫秒）。默认 45 秒 */
  offlineStopMs?: number;
  interjections: Interjections;
  stopGuard: StopGuard;
  /** 会话是否还在工作（含这一轮结束后仍在运行的后台任务）；不提供时只看网关自己发起的运行 */
  busy?(sessionId: string): boolean;
  /** 当前缓存的额度：客户端连上时先推一次 */
  quota?(): unknown;
  /** 停止单个后台任务后的复查时间（毫秒），测试时缩短 */
  taskStopSteps?: number[];
  /** Antigravity 对话（网关直接驱动 agy，不经 CloudCLI） */
  agy?: AgyRuntime;
}

/** 每把 Key 最近的消息 ID，用于去重：客户端没收到确认而重发时不会重复执行。 */
class RecentIds {
  private readonly seen = new Map<string, number>();
  has(id: string): boolean {
    this.prune();
    return this.seen.has(id);
  }
  add(id: string) {
    this.seen.set(id, Date.now());
  }
  private prune() {
    const cutoff = Date.now() - 15 * 60_000;
    for (const [id, at] of this.seen) if (at < cutoff || this.seen.size > 2000) this.seen.delete(id);
  }
}

/**
 * 管理全部客户端 WebSocket。每个客户端连接对应一条到 CloudCLI 的上游连接，
 * 双向转发并按 Key 过滤。另有一条网关自有的"派发"连接，用于客户端已掉线时启动排队中的消息。
 */
export class ChatHub {
  private readonly bridges = new Set<Bridge>();
  private readonly recent = new Map<string, RecentIds>();
  private dispatcher: Promise<WebSocket> | undefined;
  /** 已没有在线客户端的 Key → 到期后停止它的任务 */
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  /** 每个会话最近一次发送的选项（模型、推理强度、权限模式），插话改作下一条消息时沿用 */
  readonly lastOptions = new Map<string, Frame>();
  /** 每个会话最近派发的消息 ID：CloudCLI 以"已有一轮在运行"拒绝时据此告诉客户端是哪一条没发出去 */
  readonly lastDispatch = new Map<string, { clientMessageId: string; at: number }>();
  /** 正在复查的"停止后台任务"（会话 + 任务） */
  private readonly taskGuards = new Set<string>();
  /** 刚派发、还没看到第一条事件的会话 → 发起它的 Key。CloudCLI 只把新一轮推给发起它的连接，看到第一条事件后把同 Key 的其他设备接上 */
  private readonly starting = new Map<string, string>();

  /** 因客户端离线等原因被取消的排队消息：等客户端回来打开这个对话时，还给它放回输入框 */
  private readonly returned = new Map<string, Frame>();

  constructor(readonly ctx: ChatContext) {}

  /** 发给这把 Key 打开着这个对话的设备 */
  notifyWatchers(keyId: string, sessionId: string, frame: Frame, except?: Bridge): void {
    for (const b of this.bridges) if (b !== except && b.key.id === keyId && b.clientOpen() && b.watches(sessionId)) b.notify(frame);
  }

  /** 排队情况，连同排队中的消息本身（刚切回来或重连的客户端据此恢复显示） */
  queuedFrame(job: Job, info: QueueInfo): Frame {
    return { kind: 'cf_queued', sessionId: job.sessionId, ...info, ...job.message };
  }

  /** 客户端打开对话或重连时：告诉它这个对话有没有消息在排队 */
  queueState(sessionId: string): Frame {
    const queued = this.ctx.admission.queuedOf(sessionId);
    if (queued) return this.queuedFrame(queued.job, queued.info);
    const returned = this.returned.get(sessionId);
    if (!returned) return { kind: 'cf_not_queued', sessionId };
    this.returned.delete(sessionId);
    return returned;
  }

  /** 新消息发出后，之前没还回去的那条就不用再还了 */
  forgetReturned(sessionId: string): void {
    this.returned.delete(sessionId);
  }

  /** 排队的消息被取消（不是用户自己点的）：在线的设备立即放回输入框；离线的留到下次打开这个对话时 */
  private giveBack(job: Job, reason: string): void {
    const frame: Frame = { kind: 'cf_canceled', sessionId: job.sessionId, ...job.message, restore: true, reason };
    this.notifyWatchers(job.keyId, job.sessionId, frame);
    this.returned.set(job.sessionId, frame);
    if (this.returned.size > 200) this.returned.delete(this.returned.keys().next().value!);
  }

  recentFor(keyId: string): RecentIds {
    let r = this.recent.get(keyId);
    if (!r) this.recent.set(keyId, (r = new RecentIds()));
    return r;
  }

  /** mobile：手机客户端（没有本机远程控制、不强制绑定文件夹，掉线不停止任务）。 */
  attach(client: WebSocket, key: KeyRecord, mobile = false): void {
    const bridge = new Bridge(this, client, key, mobile);
    // 一把 Key 同时只允许一台电脑在线（本机远程控制只能指向一台电脑）；后连上的优先，旧的那台下线且不再自动重连。手机不限。
    if (!mobile) {
      for (const b of this.bridges) if (b.key.id === key.id && !b.mobile) b.close(4002, 'key in use on another computer');
    }
    this.bridges.add(bridge);
    // 客户端回来了：取消"掉线停止"
    clearTimeout(this.offlineTimers.get(key.id));
    this.offlineTimers.delete(key.id);
    client.once('close', () => {
      this.bridges.delete(bridge);
      if ([...this.bridges].some((b) => b.key.id === key.id)) return;
      this.ctx.tunnels.scheduleStop(key.id);
      // 手机掉线（锁屏、切到后台、网络切换）很常见，而且手机没有本机远程控制：任务照常在服务器上跑，回来再看结果
      if (mobile) return;
      // 这把 Key 已没有在线客户端：超过宽限期仍未重连就停止它的任务
      // （电脑关机、睡眠、客户端被强制结束时，本机远程控制已不可用，任务继续跑没有意义）
      clearTimeout(this.offlineTimers.get(key.id));
      const timer = setTimeout(() => {
        this.offlineTimers.delete(key.id);
        if ([...this.bridges].some((b) => b.key.id === key.id)) return;
        const n = this.stopKey(key.id, '客户端离线');
        if (n) this.ctx.log(`Key ${key.id} 的客户端已离线超过 ${Math.round((this.ctx.offlineStopMs ?? 45_000) / 1000)} 秒，停止了 ${n} 个任务`);
      }, this.ctx.offlineStopMs ?? 45_000);
      timer.unref?.();
      this.offlineTimers.set(key.id, timer);
    });
    void bridge.start();
  }

  /** 停止这把 Key 的全部任务：取消排队中的消息和未送达的插话，停止运行中的任务并复查确认。返回涉及的任务数。 */
  stopKey(keyId: string, reason = '停止全部任务'): number {
    const canceled = this.ctx.admission.cancelQueuedOf(keyId);
    for (const job of canceled) this.giveBack(job, reason);
    const running = this.ctx.admission.activeOf(keyId);
    this.ctx.interjections.dropForKey(keyId);
    for (const sessionId of running) {
      if (this.ctx.agy?.has(sessionId)) this.ctx.agy.cancel(sessionId);
      else this.ctx.stopGuard.stop(sessionId, keyId, reason);
    }
    // 这一轮已结束、只剩后台任务（后台命令、子代理、工作流）的对话也要停：不等结果，不耽误回复客户端
    void this.stopBackgroundOf(keyId, new Set(running), reason);
    return canceled.length + running.length;
  }

  /** 停止这把 Key 名下只剩后台任务的对话：逐个停止后台任务，并交给停止兜底复查。 */
  private async stopBackgroundOf(keyId: string, skip: Set<string>, reason: string): Promise<void> {
    let sessions: Array<{ sessionId: string; background?: boolean; tasks?: Array<{ taskId?: unknown }> }>;
    try {
      sessions = (await this.ctx.cloud.data<{ sessions?: typeof sessions }>('GET', '/api/providers/sessions/running'))?.sessions ?? [];
    } catch (error) {
      return this.ctx.log(`读取运行列表失败，后台任务未停止（${reason}）：${(error as Error).message}`);
    }
    let key;
    try {
      key = this.ctx.state.byId(keyId);
    } catch {
      return;
    }
    let n = 0;
    for (const s of sessions) {
      if (s.background !== true || skip.has(s.sessionId) || !(await this.ctx.ownership.ownsSession(key, s.sessionId))) continue;
      for (const t of s.tasks ?? []) {
        if (typeof t.taskId !== 'string') continue;
        n++;
        void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId: s.sessionId, taskId: t.taskId }).catch(() => undefined);
      }
      this.ctx.stopGuard.stop(s.sessionId, keyId, reason, true);
    }
    if (n) this.ctx.log(`Key ${keyId}：停止了 ${n} 个后台任务（${reason}）`);
  }

  /**
   * 停下一个对话正在做的事并等它真的停了：取消排队、停止这一轮、逐个停止后台任务，
   * 每半秒查一次 CloudCLI 的运行列表，最多等 timeoutMs。同时交给停止兜底：CloudCLI 停不下来时由它
   * 结束 Claude 进程（最晚约 26 秒），所以这里要等得比它久，不然停下来之前就先放弃了这条消息。
   *
   * 这一轮已经结束、只剩后台任务时不必等：CloudCLI 开始新的一轮时会自己停掉旧进程的后台任务并接管会话。
   */
  async stopAndWait(sessionId: string, keyId: string, timeoutMs = 40_000): Promise<boolean> {
    const queued = this.ctx.admission.cancelQueued(sessionId);
    if (queued) this.notifyWatchers(keyId, sessionId, { kind: 'cf_canceled', sessionId, ...queued.message, restore: true });
    const agy = this.ctx.agy;
    if (agy?.has(sessionId)) {
      // Antigravity：停止这一轮，等它结束（agy 没回应时宽限期一到也按已停止处理）
      if (!agy.cancel(sessionId)) return true;
      const end = Date.now() + timeoutMs;
      while (agy.isRunning(sessionId) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
      return !agy.isRunning(sessionId);
    }
    const entryOf = async () => {
      const data = await this.ctx.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; canInterrupt?: boolean; tasks?: Array<{ taskId?: unknown }> }> }>('GET', '/api/providers/sessions/running');
      return (data?.sessions ?? []).find((x) => x.sessionId === sessionId);
    };
    let entry: Awaited<ReturnType<typeof entryOf>>;
    try {
      entry = await entryOf();
    } catch {
      entry = undefined;
    }
    if (!entry && !this.ctx.admission.isActive(sessionId)) return true;
    for (const t of entry?.tasks ?? []) {
      if (typeof t.taskId === 'string') void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId, taskId: t.taskId }).catch(() => undefined);
    }
    if (entry?.background) return true;
    if (entry?.canInterrupt !== false) void this.dispatchViaGateway({ type: 'chat.abort', sessionId }).catch(() => undefined);
    this.ctx.stopGuard.stop(sessionId, keyId, '立即发送', true);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const now = await entryOf();
        // 运行已结束（或只剩后台任务，新的一轮会接管）：名额立即释放（不必等下一次校正）
        if (!now || now.background) {
          this.ctx.admission.release(sessionId);
          return true;
        }
      } catch {
        /* 暂时读不到运行列表，继续等 */
      }
    }
    return false;
  }

  /**
   * 用户停止一个后台任务后复查：CloudCLI 没有回应（高负载时常见）就重发；最后一次复查仍在、
   * 而且这一轮已经结束、要停的就是剩下的全部后台任务，交给停止兜底结束这个会话的 Claude 进程。
   */
  guardTaskStop(sessionId: string, taskId: string, keyId: string): void {
    const steps = this.ctx.taskStopSteps ?? [4_000, 10_000, 16_000];
    const id = sessionId + '\n' + taskId;
    if (this.taskGuards.has(id)) return;
    this.taskGuards.add(id);
    const check = async (i: number) => {
      let entry: { background?: boolean; tasks?: Array<{ taskId?: unknown }> } | undefined;
      try {
        const data = await this.ctx.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; tasks?: Array<{ taskId?: unknown }> }> }>('GET', '/api/providers/sessions/running');
        entry = (data?.sessions ?? []).find((x) => x.sessionId === sessionId);
      } catch {
        if (i < steps.length - 1) return schedule(i + 1);
        this.taskGuards.delete(id);
        return;
      }
      if (!entry?.tasks?.some((t) => t.taskId === taskId)) return void this.taskGuards.delete(id);
      if (i < steps.length - 1) {
        this.ctx.log(`会话 ${sessionId} 的后台任务 ${taskId} 停止后仍在运行，重发停止`);
        void this.dispatchViaGateway({ type: 'chat.stop-task', sessionId, taskId }).catch(() => undefined);
        return schedule(i + 1);
      }
      this.taskGuards.delete(id);
      const others = entry.tasks.filter((t) => t.taskId !== taskId && !this.taskGuards.has(sessionId + '\n' + String(t.taskId)));
      if (entry.background && !others.length) return this.ctx.stopGuard.stop(sessionId, keyId, '停止后台任务', true);
      this.ctx.log(`会话 ${sessionId} 的后台任务 ${taskId} 没能停下`);
      this.notifyAll(keyId, { kind: 'cf_stop_status', sessionId, state: 'failed', error: '后台任务没能停下来，可以点停止按钮停下这个对话的全部任务' });
    };
    const schedule = (i: number) => {
      setTimeout(() => void check(i), steps[i]! - (i > 0 ? steps[i - 1]! : 0)).unref?.();
    };
    schedule(0);
  }

  /** 发给所有在线客户端（不分 Key，例如服务器的额度）。 */
  broadcast(frame: Frame): void {
    for (const b of this.bridges) if (b.clientOpen()) b.notify(frame);
  }

  /** 是否有任何客户端在线。 */
  anyOnline(): boolean {
    return [...this.bridges].some((b) => b.clientOpen());
  }

  /** 发给这把 Key 的全部在线客户端。 */
  notifyAll(keyId: string, frame: Frame): void {
    for (const b of this.bridges) if (b.key.id === keyId && b.clientOpen()) b.notify(frame);
  }

  /**
   * 没赶上这一轮的插话：请一台设备作为下一条消息代发（优先打开着这个对话的，避免多端重复发送）。
   * 其他打开着这个对话的设备也告诉一声（不带内容，不会代发），否则当初发插话的那台会一直显示"发送中"。
   */
  fallbackInterject(keyId: string, sessionId: string, frame: Frame): boolean {
    const online = [...this.bridges].reverse().filter((b) => b.key.id === keyId && b.clientOpen());
    const bridge = online.find((b) => b.watches(sessionId)) ?? online[0];
    if (!bridge) return false;
    this.notifyWatchers(keyId, sessionId, { kind: frame.kind, sessionId, clientMessageIds: frame.clientMessageIds }, bridge);
    bridge.notify(frame);
    return true;
  }

  /** 同一把 Key 当前在线的连接（最新的优先）。 */
  liveBridge(keyId: string): Bridge | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.upstreamOpen());
  }

  /** 这把 Key 的电脑此刻在线且本机远程控制已就绪（手机发消息时据此决定能否让 Claude 操作电脑）。 */
  hostOnline(keyId: string): boolean {
    return [...this.bridges].some((b) => b.key.id === keyId && !b.mobile && b.hostRegistered && b.clientOpen());
  }

  /** 该 Key 最新登记了本机的在线电脑客户端（回连数据经它的主连接传输）。 */
  hostPeer(keyId: string): TunnelPeer | undefined {
    return [...this.bridges].reverse().find((b) => b.key.id === keyId && b.hostRegistered && b.clientOpen());
  }

  /** 这条消息已派发：等它的第一条事件出现后，让同 Key 的其他设备也收到这一轮。 */
  runDispatched(sessionId: string, keyId: string) {
    this.starting.set(sessionId, keyId);
    // 万一迟迟没有事件（发送被拒等），不要一直挂着
    setTimeout(() => {
      if (this.starting.get(sessionId) === keyId) this.starting.delete(sessionId);
    }, 120_000).unref?.();
  }

  /**
   * 一台设备发起了新的一轮：CloudCLI 只把这一轮推给发起它的那条连接。
   * 同一把 Key 下打开过这个对话的其他设备（电脑、手机）由网关替它们重新订阅，
   * 从第一条事件开始补发并接上后续的流式输出，各端看到的工作状态保持一致。
   */
  private attachOthers(sessionId: string, keyId: string, source: Bridge | undefined) {
    for (const b of this.bridges) {
      if (b !== source && b.key.id === keyId && b.watches(sessionId)) b.attachRun(sessionId);
    }
  }

  /** 所有上游连接共用的事件处理：运行结束释放名额。source 为收到这条事件的客户端连接（网关自有的派发连接为空）。 */
  observe(frame: Frame, source?: Bridge) {
    const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null;
    if (!sessionId) return;
    const starter = this.starting.get(sessionId);
    if (starter && typeof frame.seq === 'number' && frame.kind !== 'chat_subscribed') {
      this.starting.delete(sessionId);
      this.attachOthers(sessionId, starter, source);
    }
    if (frame.kind === 'complete') {
      this.ctx.admission.release(sessionId);
      this.ctx.interjections.sessionFinished(sessionId, frame.aborted === true);
    }
    // 压缩完成（手动 /compact 或自动）：CloudCLI 把它规整成带 compact 字段的消息
    const compact = frame.compact as { phase?: string } | undefined;
    if (compact && typeof compact === 'object' && compact.phase === 'done') this.ctx.state.clearContext(sessionId);
    if (frame.kind === 'protocol_error' && (frame.code === 'SESSION_NOT_FOUND' || frame.code === 'UNSUPPORTED_PROVIDER')) {
      this.ctx.admission.release(sessionId);
    }
  }

  /**
   * Antigravity 对话的事件（网关自己产生，不经 CloudCLI）：照常走名额释放等处理，
   * 发给这把 Key 打开了这个对话的设备；列表变化（session_upserted）发给这把 Key 的全部设备。
   */
  agyFrame(sessionId: string, keyId: string, frame: Frame) {
    this.observe(frame);
    const all = frame.kind === 'session_upserted';
    for (const b of this.bridges) if (b.key.id === keyId && b.clientOpen() && (all || b.watches(sessionId))) b.notify(frame);
  }

  /** 派发连接：断开后下次需要时重建。 */
  async dispatchViaGateway(frame: Frame): Promise<void> {
    if (!this.dispatcher) {
      this.dispatcher = this.ctx.cloud.openSocket().then((socket) => {
        socket.on('message', (raw) => {
          try {
            this.observe(JSON.parse(String(raw)) as Frame);
          } catch {
            /* 忽略非 JSON */
          }
        });
        socket.on('close', () => (this.dispatcher = undefined));
        socket.on('error', () => undefined);
        return socket;
      });
      this.dispatcher.catch(() => (this.dispatcher = undefined));
    }
    const socket = await this.dispatcher;
    socket.send(JSON.stringify(frame));
  }

  closeAll() {
    for (const t of this.offlineTimers.values()) clearTimeout(t);
    this.offlineTimers.clear();
    for (const b of this.bridges) b.close(1001, 'gateway shutting down');
  }
}

class Bridge implements TunnelPeer {
  private upstream: WebSocket | undefined;
  private pending: string[] = [];
  /** 已验证归属的会话 */
  private readonly allowed = new Set<string>();
  /** 下发给此 Key 的权限请求，只有这些 requestId 能被答复 */
  private readonly permissions = new Set<string>();
  /** 出站帧按顺序处理，避免异步归属校验打乱流式输出的顺序 */
  private outbound: Promise<void> = Promise.resolve();
  /** 入站消息排在上游连接建立之后处理，保证首条消息不会被误判为"发送者已掉线" */
  private inbound: Promise<void>;
  private upstreamReady!: () => void;
  private alive = true;
  private heartbeat: NodeJS.Timeout | undefined;
  /** 客户端已登记本机远程控制 */
  hostRegistered = false;
  /** 这台设备订阅过（打开过、发过消息）的会话 */
  private readonly subscribed = new Set<string>();

  constructor(
    private readonly hub: ChatHub,
    private readonly client: WebSocket,
    readonly key: KeyRecord,
    readonly mobile = false,
  ) {
    this.inbound = new Promise((resolve) => (this.upstreamReady = resolve));
  }

  /** 客户端仍在线（上游可能还在建立中） */
  clientOpen() {
    return this.client.readyState === WebSocket.OPEN;
  }

  upstreamOpen() {
    return this.upstream?.readyState === WebSocket.OPEN;
  }

  close(code: number, reason: string) {
    clearInterval(this.heartbeat);
    if (this.client.readyState === WebSocket.OPEN) this.client.close(code, reason);
    this.upstream?.close();
  }

  notify(frame: Frame) {
    this.send(frame);
  }

  watches(sessionId: string) {
    return this.subscribed.has(sessionId);
  }

  /** 别的设备在这个会话里开始了新的一轮：从头订阅（新一轮的序号从 1 开始），CloudCLI 补发已有事件并接上后续输出。 */
  attachRun(sessionId: string) {
    if (this.upstreamOpen() && this.clientOpen()) this.upstream!.send(JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: 0 }] }));
  }

  private send(frame: Frame) {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(JSON.stringify(frame));
  }

  // 本机远程控制的回连数据流经这条主连接传输（见 tunnel.ts）
  sendFrame(frame: Frame) {
    this.send(frame);
  }

  sendData(data: Buffer) {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(data, { binary: true, compress: false }); // 已加密的 SSH 数据，压不动
  }

  buffered() {
    return this.client.bufferedAmount;
  }

  /** 回连数据流的帧：不排队等上游，立即处理。返回 true 表示已处理。 */
  private tunnelFrame(raw: WebSocket.RawData, isBinary: boolean): boolean {
    const { tunnels } = this.hub.ctx;
    if (isBinary) {
      if (this.hostRegistered) tunnels.data(this, Buffer.isBuffer(raw) ? raw : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw as ArrayBuffer)]));
      return true;
    }
    const text = String(raw);
    if (!text.includes('"cf.tunnel.')) return false;
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      return false;
    }
    if (frame.type === 'cf.tunnel.ready') tunnels.ready(this, frame.streamId);
    else if (frame.type === 'cf.tunnel.close') tunnels.closed(this, frame.streamId);
    else return false;
    return true;
  }

  async start() {
    const { ctx } = this.hub;
    this.client.on('message', (raw, isBinary) => {
      if (this.tunnelFrame(raw, isBinary)) return;
      this.inbound = this.inbound.then(() => this.handleInbound(String(raw))).catch((error) => {
        this.send({ kind: 'protocol_error', code: 'GATEWAY_ERROR', error: (error as Error).message, sessionId: null });
      });
    });
    this.client.on('pong', () => (this.alive = true));
    this.client.on('close', () => {
      clearInterval(this.heartbeat);
      this.upstream?.close();
      ctx.tunnels.dropPeer(this);
    });
    this.client.on('error', () => undefined);
    // 15 秒一次心跳，两次无响应即断开：及时清理半开连接。
    this.heartbeat = setInterval(() => {
      if (!this.alive) return this.client.terminate();
      this.alive = false;
      this.client.ping();
    }, 15_000);

    try {
      this.upstream = await ctx.cloud.openSocket();
    } catch (error) {
      this.send({ kind: 'protocol_error', code: 'UPSTREAM_UNAVAILABLE', error: (error as Error).message, sessionId: null });
      return this.close(1011, 'upstream unavailable');
    }
    if (this.client.readyState !== WebSocket.OPEN) return this.upstream.close();
    this.upstream.on('message', (raw) => {
      this.outbound = this.outbound.then(() => this.handleOutbound(String(raw))).catch(() => undefined);
    });
    // 上游断开就让客户端重连：重连后客户端按 lastSeq 订阅，CloudCLI 补发错过的事件。
    this.upstream.on('close', () => this.close(1012, 'upstream closed'));
    this.upstream.on('error', () => undefined);
    for (const frame of this.pending) this.upstream.send(frame);
    this.pending = [];
    let host: Frame | undefined;
    try {
      host = { publicKey: ctx.hostSsh.ensureKey(this.key.id), alias: ctx.hostSsh.alias(this.key.id) };
    } catch (error) {
      ctx.log('生成本机远程控制密钥失败：' + (error as Error).message);
    }
    this.send({ kind: 'cf_hello', keyId: this.key.id, limits: ctx.state.limits, host });
    const quota = ctx.quota?.();
    if (quota) this.send({ kind: 'cf_quota', quota });
    this.upstreamReady();
  }

  private forward(frame: Frame) {
    const text = JSON.stringify(frame);
    if (this.upstreamOpen()) this.upstream!.send(text);
    else this.pending.push(text);
  }

  private async owns(sessionId: unknown): Promise<boolean> {
    if (typeof sessionId !== 'string') return false;
    if (this.allowed.has(sessionId)) return true;
    if (await this.hub.ctx.ownership.ownsSession(this.key, sessionId)) {
      this.allowed.add(sessionId);
      return true;
    }
    return false;
  }

  private reject(frame: Frame, code: string, error: string) {
    this.send({ kind: 'protocol_error', code, error, sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null, clientMessageId: frame.clientMessageId });
  }

  private async handleInbound(raw: string) {
    const { ctx } = this.hub;
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return this.send({ kind: 'protocol_error', code: 'INVALID_JSON', error: '消息不是有效的 JSON', sessionId: null });
    }
    const type = typeof frame.type === 'string' ? frame.type : '';
    if (type === 'cf.ping') return this.send({ kind: 'cf_pong', at: Date.now() });
    if (!INBOUND.has(type)) return this.reject(frame, 'UNKNOWN_MESSAGE_TYPE', `不支持的消息类型 ${type}`);
    if (!ctx.state.byDigest(this.key.digest)) {
      this.reject(frame, 'KEY_REVOKED', 'Key 已被撤销');
      return this.close(4001, 'key revoked');
    }
    ctx.state.touch(this.key.id);

    if (type === 'cf.host.register') return this.registerHost(frame);
    // 客户端即将退出、睡眠或关机：立即停止这把 Key 的全部任务
    if (type === 'cf.stopAll') {
      const stopped = this.hub.stopKey(this.key.id);
      if (stopped) ctx.log(`Key ${this.key.id} 的客户端请求停止全部任务（${stopped} 个）`);
      return this.send({ kind: 'cf_stopped', count: stopped, requestId: typeof frame.requestId === 'string' ? frame.requestId.slice(0, 80) : undefined });
    }

    if (type === 'chat.subscribe') {
      const sessions = Array.isArray(frame.sessions) ? (frame.sessions as Frame[]) : [];
      const permitted: Frame[] = [];
      for (const target of sessions) if (await this.owns(target?.sessionId)) permitted.push(target);
      for (const target of permitted) {
        this.subscribed.add(target.sessionId as string);
        this.send(this.hub.queueState(target.sessionId as string));
      }
      // Antigravity 对话由网关自己答复：是否在运行，以及 lastSeq 之后的事件
      const agy = ctx.agy;
      const local = agy ? permitted.filter((t) => agy.has(t.sessionId as string)) : [];
      for (const t of local) for (const f of agy!.subscribe(t.sessionId as string, Number(t.lastSeq ?? 0) || 0)) this.send(f);
      if (local.length && local.length === permitted.length) return;
      return this.forward({ type, sessions: local.length ? permitted.filter((t) => !local.includes(t)) : permitted });
    }

    if (type === 'chat.permission-response') {
      const requestId = frame.requestId;
      if (typeof requestId !== 'string' || !this.permissions.has(requestId)) return this.reject(frame, 'UNKNOWN_REQUEST', '该权限请求不存在或已处理');
      this.permissions.delete(requestId);
      return this.forward(frame);
    }

    if (!(await this.owns(frame.sessionId))) return this.reject(frame, 'SESSION_NOT_OWNED', '会话不存在或不属于此 Key');
    const sessionId = frame.sessionId as string;
    this.subscribed.add(sessionId);

    if (type === 'chat.abort') {
      // 还在排队的消息直接取消，不必打扰 CloudCLI。
      // 内容还给点取消的这台设备放回输入框，别的设备只去掉那条消息
      const queued = ctx.admission.cancelQueued(sessionId);
      if (queued) {
        this.hub.notifyWatchers(this.key.id, sessionId, { kind: 'cf_canceled', sessionId, clientMessageId: queued.message?.clientMessageId, restore: false }, this);
        return this.send({ kind: 'cf_canceled', sessionId, ...queued.message, restore: true });
      }
      if (ctx.agy?.has(sessionId)) {
        ctx.agy.cancel(sessionId);
        return;
      }
      this.forward(frame);
      // 停止兜底：复查 CloudCLI 是否真的停了，没停就重发、停后台任务，最后结束这个会话的进程
      ctx.stopGuard.stop(sessionId, this.key.id, '用户点击停止', true);
      return;
    }

    // 发消息、立即发送、插话：这把 Key 要开通了这个对话的类型（管理端可随时调整，每次都按最新设置判断）
    if (type === 'chat.send' || type === 'chat.edit-send' || type === 'cf.sendNow' || type === 'cf.interject') {
      const current = ctx.state.byDigest(this.key.digest);
      const denied = current && providerDenied(current, poolOf(await ctx.ownership.sessionProvider(sessionId)));
      if (denied) return this.reject(frame, 'PROVIDER_DENIED', denied);
    }

    // 立即发送：先停下这个对话正在做的事（这一轮和后台任务），确认停了再按普通消息发出
    if (type === 'cf.sendNow') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      if (!clientMessageId) return this.reject(frame, 'INVALID_MESSAGE', '缺少消息 ID');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has('now:' + clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
      recent.add('now:' + clientMessageId);
      this.send({ kind: 'cf_sendnow_stopping', sessionId, clientMessageId });
      // 等待停下可能要几秒：放到后台，不挡住这条连接上的其他消息（心跳、停止、审批答复）
      void this.hub.stopAndWait(sessionId, this.key.id).then((stopped) => {
        if (!stopped) return this.reject({ ...frame, clientMessageId }, 'STOP_FAILED', '没能停下正在运行的任务，这条消息没有发送');
        // 停下了：作为普通消息排进这条连接的处理队列（照常排队、附本机说明、按消息 ID 去重）
        this.inbound = this.inbound
          .then(() => this.handleInbound(JSON.stringify({ ...frame, type: 'chat.send', clientMessageId })))
          .catch((error) => this.send({ kind: 'protocol_error', code: 'GATEWAY_ERROR', error: (error as Error).message, sessionId: null }));
      });
      return;
    }

    if (type === 'cf.interject') {
      const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : '';
      const content = typeof frame.content === 'string' ? frame.content.trim().slice(0, 20_000) : '';
      if (!clientMessageId || !content) return this.reject(frame, 'INVALID_INTERJECTION', '插话内容为空');
      const recent = this.hub.recentFor(this.key.id);
      if (recent.has(clientMessageId)) return this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      recent.add(clientMessageId);
      this.send({ kind: 'cf_interject_queued', sessionId, clientMessageId });
      // 真的空闲了（没有在跑的一轮，也没有后台任务）：直接请客户端作为普通消息发出。
      // 只剩后台任务时仍按插话处理：等后台任务结束、Claude 接着工作时送到，不会打断它们。
      if (!(ctx.busy ? ctx.busy(sessionId) : ctx.admission.isActive(sessionId))) {
        return this.send({ kind: 'cf_interject_fallback', sessionId, clientMessageIds: [clientMessageId], content, options: this.hub.lastOptions.get(sessionId) ?? null });
      }
      // Antigravity：这一轮进行中直接再发一条，agy 在当前步骤之后看到它并接着做
      if (ctx.agy?.has(sessionId)) {
        if (ctx.agy.steer(sessionId, content, clientMessageId)) return this.hub.notifyAll(this.key.id, { kind: 'cf_interject_delivered', sessionId, clientMessageIds: [clientMessageId], items: [{ id: clientMessageId, clientMessageId, text: content }] });
        return this.send({ kind: 'cf_interject_fallback', sessionId, clientMessageIds: [clientMessageId], content, options: this.hub.lastOptions.get(sessionId) ?? null });
      }
      await ctx.interjections.submit(this.key.id, sessionId, content, clientMessageId);
      return;
    }
    if (type === 'chat.stop-task') {
      // Antigravity 没有"这一轮结束后仍在运行的后台任务"
      if (ctx.agy?.has(sessionId)) return this.send({ kind: 'protocol_error', code: 'NO_SUCH_TASK', sessionId, taskId: frame.taskId });
      this.forward(frame);
      if (typeof frame.taskId === 'string' && frame.taskId) this.hub.guardTaskStop(sessionId, frame.taskId, this.key.id);
      return;
    }

    // chat.send / chat.edit-send
    const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId.slice(0, 80) : undefined;
    const recent = this.hub.recentFor(this.key.id);
    if (clientMessageId && recent.has(clientMessageId)) return this.send({ kind: 'cf_duplicate', sessionId, clientMessageId });
    if (clientMessageId) recent.add(clientMessageId);

    // 电脑上的项目必须先绑定本机文件夹（手机不需要）；说明有变化（或编辑重发）时附在这条消息后面
    const projectPath = await ctx.ownership.sessionPath(sessionId);
    const folder = projectPath ? ctx.state.folderOf(this.key.id, projectPath) : undefined;
    if (!folder && !this.mobile) return this.reject({ ...frame, clientMessageId }, 'FOLDER_REQUIRED', '请先为这个项目选择本机文件夹');
    const host = ctx.state.byId(this.key.id).host;
    let content = typeof frame.content === 'string' ? frame.content : '';
    const original = content;
    let signature: string | undefined;
    // 斜杠命令（/compact、/review 等）：命令后面的文字会被当成它的参数，不能附加说明
    const slashCommand = content.trimStart().startsWith('/');
    if (!slashCommand) {
      let guidance: string;
      // 手机在绑定了文件夹的项目里发消息，且这把 Key 的电脑在线：同样让 Claude 去操作电脑（隔空指挥）
      if (host && folder && (!this.mobile || this.hub.hostOnline(this.key.id))) {
        const alias = ctx.hostSsh.alias(this.key.id);
        signature = [GUIDANCE_VERSION, folder, alias, host.hostname, host.port, host.platform ?? 'win32'].join('|');
        guidance = hostGuidance(host, folder, ctx.hostSsh.configPath(this.key.id), alias);
      } else {
        // 手机，或电脑还没装好本机远程控制：只提醒不要把文件留在服务器上；项目绑定了电脑文件夹但电脑不在线时说明一句
        const pcOffline = Boolean(folder) && this.mobile;
        signature = `${GUIDANCE_VERSION}|${pcOffline ? 'server-pc-offline' : 'server'}`;
        guidance = serverGuidance(pcOffline);
      }
      if (type === 'chat.edit-send' || ctx.state.contextOf(sessionId) !== signature) content = `${content}\n\n${guidance}`;
      else signature = undefined;
    }

    const options = { ...((frame.options as Frame | undefined) ?? {}) };
    for (const name of FORBIDDEN_OPTIONS) delete options[name];
    // 附件只能引用这把 Key 自己上传的文件
    for (const field of ['images', 'files', 'attachments']) {
      if (!Array.isArray(options[field])) continue;
      options[field] = (options[field] as Frame[]).filter((d) => typeof d?.path === 'string' && ctx.uploads.get(d.path as string)?.keyId === this.key.id);
    }
    const outbound: Frame = { ...frame, content, options };
    {
      const { images: _i, files: _f, attachments: _a, ...remembered } = options;
      this.hub.lastOptions.set(sessionId, remembered);
    }
    delete outbound.clientMessageId;

    const keyId = this.key.id;
    // Claude 与 Codex 的并发名额分开算
    const provider = poolOf(await ctx.ownership.sessionProvider(sessionId));
    this.hub.forgetReturned(sessionId);
    const list = (kind: 'image' | 'file', value: unknown) => (Array.isArray(value) ? (value as Frame[]) : []).map((d) => ({ path: d.path, name: d.name, size: d.size, mimeType: d.mimeType, kind }));
    const attachments = [...list('image', options.images), ...list('file', options.files), ...list('file', options.attachments)];
    let waited = false;
    const job: Job = {
      keyId,
      sessionId,
      provider,
      enqueuedAt: Date.now(),
      message: { clientMessageId, content: original, attachments },
      dispatch: () => {
        // 排过队的：同一把 Key 打开着这个对话的其他设备（或重连后的新连接）也要去掉排队提示
        if (waited) this.hub.notifyWatchers(keyId, sessionId, { kind: 'cf_dispatched', sessionId, clientMessageId });
        // 真正发出后才记下"已注入"，被拒或排队取消的消息不影响下一条
        if (signature) ctx.state.setContext(sessionId, signature);
        // 新的一轮开始：之前针对这个会话的停止复查作废
        ctx.stopGuard.cancel(sessionId);
        if (provider === 'agy' && ctx.agy) {
          // Antigravity：网关直接交给 agy，事件由 agyFrame 推给这把 Key 打开了这个对话的设备
          const target = this.clientOpen() ? this : (this.hub.liveBridge(keyId) ?? this);
          target.send({ kind: 'cf_dispatched', sessionId, clientMessageId });
          const files = (list: unknown) => (Array.isArray(list) ? (list as Frame[]).map((d) => ({ path: String(d.path), name: typeof d.name === 'string' ? d.name : undefined })) : []);
          const started = ctx.agy.send(sessionId, keyId, {
            text: content,
            display: original,
            images: files(options.images),
            files: [...files(options.files), ...files(options.attachments)],
            model: typeof options.model === 'string' ? options.model : undefined,
            effort: typeof options.effort === 'string' ? options.effort : undefined,
          });
          if (!started) target.send({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: '这个对话还在运行', sessionId, clientMessageId });
          return;
        }
        // 优先用发起者自己的连接，这样流式事件直接送达；发起者已掉线则改用同 Key 的其他连接或网关自有连接。
        const target = this.clientOpen() && this.upstream?.readyState !== WebSocket.CLOSED ? this : this.hub.liveBridge(keyId);
        this.hub.runDispatched(sessionId, keyId);
        // CloudCLI 的实时事件里没有用户消息：别的设备打开着这个对话时，由网关告诉它们发了什么，不必等这一轮结束
        this.hub.notifyWatchers(keyId, sessionId, { kind: 'cf_user_message', sessionId, clientMessageId, content: original, attachments }, this);
        if (clientMessageId) this.hub.lastDispatch.set(sessionId, { clientMessageId, at: Date.now() });
        if (target) target.forward(outbound);
        else void this.hub.dispatchViaGateway(outbound).catch((error) => ctx.log(`派发失败 ${sessionId}: ${(error as Error).message}`));
        (target ?? this).send({ kind: 'cf_dispatched', sessionId, clientMessageId });
      },
      notify: (info) => this.hub.notifyWatchers(keyId, sessionId, this.hub.queuedFrame(job, info)),
    };
    const result = ctx.admission.admit(job);
    if (result.status === 'queued') {
      waited = true;
      const { status: _s, ...info } = result;
      this.hub.notifyWatchers(keyId, sessionId, this.hub.queuedFrame(job, info));
    }
    if (result.status === 'rejected') this.reject({ ...frame, clientMessageId }, 'QUEUE_REJECTED', result.reason);
  }

  private registerHost(frame: Frame) {
    const { ctx } = this.hub;
    const username = typeof frame.username === 'string' ? frame.username : '';
    const hostname = typeof frame.hostname === 'string' ? frame.hostname : '';
    const hostKey = typeof frame.hostKey === 'string' ? frame.hostKey.trim().split(/\s+/).slice(0, 2).join(' ') : '';
    const platform = frame.platform === 'linux' ? 'linux' : frame.platform === undefined || frame.platform === 'win32' ? 'win32' : undefined;
    if (!platform || !validHostUser(username) || !/^[A-Za-z0-9-]{1,63}$/.test(hostname) || !/^(ssh-ed25519|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]{20,}$/.test(hostKey)) {
      return this.send({ kind: 'protocol_error', code: 'HOST_INVALID', error: '本机远程控制登记信息无效', sessionId: null });
    }
    try {
      const host = ctx.state.setHost(this.key.id, { username, hostname, hostKey, platform });
      ctx.hostSsh.write(this.key.id, host);
      ctx.tunnels.ensureListening(this.key.id, host.port);
      this.hostRegistered = true;
      this.send({ kind: 'cf_host_ready', alias: ctx.hostSsh.alias(this.key.id), port: host.port });
    } catch (error) {
      this.send({ kind: 'protocol_error', code: 'HOST_FAILED', error: '本机远程控制登记失败：' + (error as Error).message, sessionId: null });
    }
  }

  private async handleOutbound(raw: string) {
    let frame: Frame;
    try {
      frame = JSON.parse(raw) as Frame;
    } catch {
      return;
    }
    this.hub.observe(frame, this);
    const sessionId = frame.sessionId;
    // 无会话的帧只放行协议错误（它们是对本连接请求的直接回应）；其余广播一律丢弃。
    if (sessionId === null || sessionId === undefined) {
      if (frame.kind === 'protocol_error') this.send(frame);
      return;
    }
    if (!(await this.owns(sessionId))) return;
    if (frame.kind === 'protocol_error' && frame.code === 'RUN_IN_PROGRESS' && frame.clientMessageId === undefined) {
      // CloudCLI 的拒绝不带消息 ID：补上刚派发的那条，客户端据此把它放回输入框，而不是悄悄消失
      const last = this.hub.lastDispatch.get(sessionId as string);
      if (last && Date.now() - last.at < 60_000) {
        frame.clientMessageId = last.clientMessageId;
        this.hub.lastDispatch.delete(sessionId as string);
        // 没发出去：别的设备上刚显示的那条也要拿掉
        this.hub.notifyWatchers(this.key.id, sessionId as string, { kind: 'cf_user_message', sessionId, clientMessageId: last.clientMessageId, refused: true }, this);
      }
    }
    // 用户消息的回显只留原话，不带附加的说明
    if (frame.kind === 'text' && frame.role === 'user' && typeof frame.content === 'string') frame.content = stripGuidance(frame.content) || frame.content;
    if (frame.kind === 'permission_request' && typeof frame.requestId === 'string') this.permissions.add(frame.requestId);
    if (frame.kind === 'chat_subscribed' && Array.isArray(frame.pendingPermissions)) {
      for (const p of frame.pendingPermissions as Frame[]) if (typeof p?.requestId === 'string') this.permissions.add(p.requestId);
    }
    this.send(frame);
  }
}
