/** 本机远程控制回连端口：监听失败（端口被临时占用）后能自动重试恢复。 */
import { connect, createServer, type Server } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Tunnels, type TunnelPeer } from '../src/tunnel.js';

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
const listen = (s: Server, port: number) => new Promise<void>((resolve) => s.listen(port, '127.0.0.1', () => resolve()));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Tunnels', () => {
  it('retries listening after EADDRINUSE and recovers once the port is free', async () => {
    const port = await freePort();
    const blocker = createServer();
    await listen(blocker, port);
    const frames: Record<string, unknown>[] = [];
    const peer: TunnelPeer = { sendFrame: (f) => frames.push(f), sendData: () => undefined, buffered: () => 0 };
    const logs: string[] = [];
    const tunnels = new Tunnels(() => peer, (m) => logs.push(m), 100);
    tunnels.ensureListening('k1', port);
    await sleep(50);
    expect(logs.some((l) => l.includes('监听失败'))).toBe(true);
    expect(tunnels.listening('k1')).toBe(false); // 失败的监听没有留在表里
    await new Promise<void>((r) => blocker.close(() => r()));
    await sleep(300);
    expect(tunnels.listening('k1')).toBe(true);
    expect(logs.some((l) => l.includes('已恢复监听'))).toBe(true);
    // 恢复后服务器上的 ssh 连进来，客户端会收到打开通知
    const socket = connect(port, '127.0.0.1');
    await sleep(100);
    expect(frames.some((f) => f.kind === 'cf_tunnel_open')).toBe(true);
    socket.destroy();
    tunnels.closeAll();
  });

  it('stops retrying when the client goes offline', async () => {
    const port = await freePort();
    const blocker = createServer();
    await listen(blocker, port);
    let online = true;
    const peer: TunnelPeer = { sendFrame: () => undefined, sendData: () => undefined, buffered: () => 0 };
    const tunnels = new Tunnels(() => (online ? peer : undefined), () => undefined, 100);
    tunnels.ensureListening('k1', port);
    await sleep(50);
    online = false;
    tunnels.scheduleStop('k1');
    await new Promise<void>((r) => blocker.close(() => r()));
    await sleep(300);
    expect(tunnels.listening('k1')).toBe(false);
    tunnels.closeAll();
  });
});
