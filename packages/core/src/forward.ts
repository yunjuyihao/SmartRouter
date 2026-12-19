import { createServer, type Server, type Socket } from 'node:net';
import type { SshSupervisor } from './ssh/supervisor.js';

/**
 * 本机回环端口 → 服务器内部地址 的转发（远程桌面、CloudCLI 网页）。
 * 每个本地连接单独打开 SSH 通道；SSH 断线重连后，新的本地连接自动走新连接，端口保持不变。
 */
export class LocalForward {
  private server: Server | undefined;
  port = 0;

  constructor(
    private readonly ssh: SshSupervisor,
    private readonly host: string,
    private readonly remotePort: number,
  ) {}

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((socket) => void this.pipe(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    return this.port;
  }

  private async pipe(socket: Socket) {
    socket.on('error', () => undefined);
    socket.pause();
    try {
      const channel = await this.ssh.forwardOut(this.host, this.remotePort);
      channel.on('error', () => socket.destroy());
      socket.on('close', () => channel.close());
      channel.on('close', () => socket.destroy());
      socket.pipe(channel).pipe(socket);
      socket.resume();
    } catch {
      socket.destroy();
    }
  }

  stop() {
    this.server?.close();
    this.server = undefined;
  }
}
