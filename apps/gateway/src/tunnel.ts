import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';

/** 一个在线的电脑客户端：回连数据经它的主连接传输。 */
export interface TunnelPeer {
  /** JSON 控制帧 */
  sendFrame(frame: Record<string, unknown>): void;
  /** 二进制数据帧：前 16 字节是数据流编号，后面是数据 */
  sendData(data: Buffer): void;
  /** 主连接里还没发出去的字节数（用于背压） */
  buffered(): number;
}

interface Stream {
  keyId: string;
  peer: TunnelPeer;
  socket: Socket;
  id: Buffer;
  timer?: NodeJS.Timeout;
}

/** 主连接里积压超过这么多就暂停读取 ssh 的数据，降到 LOW 以下再继续 */
const HIGH = 4 * 1024 * 1024;
const LOW = 1024 * 1024;

/**
 * 本机远程控制的回连隧道（0.18.0 起与主连接复用）。网关在 VPS 回环地址上为每把 Key 监听固定端口；
 * 服务器上的 ssh 连进这个端口时，通知该 Key 的电脑客户端，客户端连到自己电脑上的 sshd，
 * 两端字节经客户端已有的那条 WebSocket 主连接原样转发（二进制帧，前 16 字节是数据流编号）——
 * 不再为每条 ssh 连接另开一条 WSS 连接，对外只有一条长连接。
 *
 * 控制帧：网关 → 客户端 cf_tunnel_open / cf_tunnel_close；客户端 → 网关 cf.tunnel.ready / cf.tunnel.close。
 * 只在客户端在线时监听：客户端离线时 ssh 立刻得到"连接被拒绝"，而不是挂起。
 */
export class Tunnels {
  private readonly listeners = new Map<string, { port: number; server: Server; stopTimer?: NodeJS.Timeout }>();
  /** 监听失败后等待重试的 Key */
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly streams = new Map<string, Stream>();

  constructor(
    /** 该 Key 最新登记了本机的在线客户端；没有时返回 undefined */
    private readonly pick: (keyId: string) => TunnelPeer | undefined,
    private readonly log: (message: string) => void,
    /** 监听失败（如端口被临时占用）后隔多久重试 */
    private readonly retryMs = 5_000,
  ) {}

  ensureListening(keyId: string, port: number, retried = false): void {
    clearTimeout(this.retries.get(keyId));
    this.retries.delete(keyId);
    const existing = this.listeners.get(keyId);
    if (existing) {
      clearTimeout(existing.stopTimer);
      existing.stopTimer = undefined;
      if (existing.port === port) return;
      existing.server.close();
    }
    const server = createServer((socket) => this.accept(keyId, socket));
    const entry = { port, server };
    server.on('error', (error) => {
      // 失败的监听不能留在表里：否则一直当作"已在监听"，客户端在线也不再重试，服务器上的 ssh 一直被拒绝
      if (this.listeners.get(keyId) !== entry) return;
      this.listeners.delete(keyId);
      server.close();
      this.log(`回连端口 ${port} 监听失败：${error.message}，${Math.round(this.retryMs / 1000)} 秒后重试`);
      const timer = setTimeout(() => {
        this.retries.delete(keyId);
        // 客户端已离线就不再重试，下次登记本机时会重新监听
        if (!this.listeners.has(keyId) && this.pick(keyId)) this.ensureListening(keyId, port, true);
      }, this.retryMs);
      timer.unref?.();
      this.retries.set(keyId, timer);
    });
    if (retried) server.once('listening', () => this.log(`回连端口 ${port} 已恢复监听`));
    server.listen(port, '127.0.0.1');
    this.listeners.set(keyId, entry);
  }

  /** 客户端全部离线后延迟停止监听，避免短暂断线时 ssh 被拒。 */
  scheduleStop(keyId: string, delayMs = 20_000): void {
    clearTimeout(this.retries.get(keyId));
    this.retries.delete(keyId);
    const entry = this.listeners.get(keyId);
    if (!entry || entry.stopTimer) return;
    entry.stopTimer = setTimeout(() => {
      entry.server.close();
      this.listeners.delete(keyId);
    }, delayMs);
    entry.stopTimer.unref?.();
  }

  listening(keyId: string): boolean {
    return this.listeners.has(keyId);
  }

  private accept(keyId: string, socket: Socket) {
    socket.pause();
    socket.on('error', () => undefined);
    const peer = this.pick(keyId);
    if (!peer) return socket.destroy();
    const id = randomBytes(16);
    const streamId = id.toString('hex');
    const stream: Stream = { keyId, peer, socket, id };
    this.streams.set(streamId, stream);
    // 客户端 45 秒内没有接上本机 sshd 就放弃（电脑很卡时客户端要过一阵才处理到这条通知）
    stream.timer = setTimeout(() => this.finish(streamId), 45_000);
    socket.on('close', () => this.finish(streamId));
    peer.sendFrame({ kind: 'cf_tunnel_open', streamId });
  }

  /** 客户端已接上本机 sshd：开始转发。 */
  ready(peer: TunnelPeer, streamId: unknown) {
    const s = typeof streamId === 'string' ? this.streams.get(streamId) : undefined;
    if (!s || s.peer !== peer || !s.timer) return;
    clearTimeout(s.timer);
    s.timer = undefined;
    s.socket.on('data', (chunk: Buffer) => {
      peer.sendData(Buffer.concat([s.id, chunk]));
      if (peer.buffered() > HIGH) {
        s.socket.pause();
        const wait = setInterval(() => {
          if (s.socket.destroyed || peer.buffered() < LOW) {
            clearInterval(wait);
            s.socket.resume();
          }
        }, 20);
      }
    });
    s.socket.resume();
  }

  /** 客户端发来的数据（二进制帧）。 */
  data(peer: TunnelPeer, frame: Buffer) {
    if (frame.length < 16) return;
    const s = this.streams.get(frame.subarray(0, 16).toString('hex'));
    if (!s || s.peer !== peer) return;
    s.socket.write(frame.subarray(16));
  }

  /** 客户端那一侧的连接已关闭。 */
  closed(peer: TunnelPeer, streamId: unknown) {
    const s = typeof streamId === 'string' ? this.streams.get(streamId) : undefined;
    if (!s || s.peer !== peer) return;
    this.streams.delete(streamId as string);
    clearTimeout(s.timer);
    // 先把已收到的数据交给 ssh 再关闭
    s.socket.end();
  }

  /** 客户端主连接断开：它承载的数据流全部关闭。 */
  dropPeer(peer: TunnelPeer) {
    for (const [streamId, s] of this.streams) {
      if (s.peer !== peer) continue;
      this.streams.delete(streamId);
      clearTimeout(s.timer);
      s.socket.destroy();
    }
  }

  /** ssh 那一侧关闭（或客户端超时未接上）：通知客户端关掉对应的本机连接。 */
  private finish(streamId: string) {
    const s = this.streams.get(streamId);
    if (!s) return;
    this.streams.delete(streamId);
    clearTimeout(s.timer);
    s.socket.destroy();
    s.peer.sendFrame({ kind: 'cf_tunnel_close', streamId });
  }

  closeAll() {
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    for (const { server, stopTimer } of this.listeners.values()) {
      clearTimeout(stopTimer);
      server.close();
    }
    this.listeners.clear();
    for (const s of this.streams.values()) {
      clearTimeout(s.timer);
      s.socket.destroy();
    }
    this.streams.clear();
  }
}
