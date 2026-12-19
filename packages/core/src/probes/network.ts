import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { isIP } from 'node:net';

/** 最近 N 次探测的滚动窗口，用于计算延迟与丢包率。 */
export class ProbeWindow {
  private samples: Array<number | null> = [];

  constructor(private readonly size = 20) {}

  push(latencyMs: number | null): void {
    this.samples.push(latencyMs);
    if (this.samples.length > this.size) this.samples.shift();
  }

  clear(): void {
    this.samples = [];
  }

  get count(): number {
    return this.samples.length;
  }

  /** 最近一次成功的延迟；最近一次失败则为 null。 */
  get latest(): number | null {
    return this.samples.length ? (this.samples[this.samples.length - 1] ?? null) : null;
  }

  /** 成功样本的中位数，比平均值更不受偶发抖动影响。 */
  get medianLatency(): number | null {
    const ok = this.samples.filter((value): value is number => value !== null).sort((a, b) => a - b);
    if (!ok.length) return null;
    const middle = Math.floor(ok.length / 2);
    return ok.length % 2 ? ok[middle]! : Math.round((ok[middle - 1]! + ok[middle]!) / 2);
  }

  get lossPercent(): number | null {
    if (!this.samples.length) return null;
    const lost = this.samples.filter((value) => value === null).length;
    return Math.round((1000 * lost) / this.samples.length) / 10;
  }

  get successes(): number {
    return this.samples.filter((value) => value !== null).length;
  }
}

/** 只允许 IP 或普通域名，防止把参数传给 ping 时被当作选项。 */
export function isSafeHost(host: string): boolean {
  if (isIP(host)) return true;
  return /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(host);
}

/**
 * 解析系统 ping 单次输出。兼容中英文 Windows（"时间=23ms" / "time<1ms"）与 Linux/macOS（"time=23.4 ms"）。
 * 必须带 TTL 才算真实回复，排除 Windows 上 "目标主机无法访问" 这类返回码为 0 的情况。
 */
export function parsePingOutput(output: string): number | null {
  if (!/ttl[=:]/i.test(output)) return null;
  // 不依赖 "time"/"时间" 字样：中文 Windows 输出是 GBK，按字节解码后只有 ASCII 部分可靠。
  const match = output.match(/([=<])\s*([\d.]+)\s*ms\b/i);
  if (!match) return null;
  const value = Number(match[2]);
  if (!Number.isFinite(value)) return null;
  return match[1] === '<' ? Math.min(value, 1) : Math.round(value * 10) / 10;
}

export function pingArgs(platform: NodeJS.Platform, host: string, timeoutMs: number): [string, string[]] {
  if (platform === 'win32') return ['ping', ['-n', '1', '-w', String(timeoutMs), host]];
  if (platform === 'darwin') return ['ping', ['-c', '1', '-W', String(timeoutMs), host]];
  return ['ping', ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), host]];
}

/** ICMP 探测，调用系统 ping（无需管理员权限）。失败返回 null。 */
export function icmpPing(host: string, timeoutMs = 2000): Promise<number | null> {
  if (!isSafeHost(host)) return Promise.resolve(null);
  const [file, args] = pingArgs(process.platform, host, timeoutMs);
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs + 2000, windowsHide: true, encoding: 'buffer' }, (_error, stdout) => {
      // 中文 Windows 输出为 GBK，数字和 "ms"/"TTL" 均为 ASCII，按 latin1 解码即可匹配。
      resolve(parsePingOutput(Buffer.isBuffer(stdout) ? stdout.toString('latin1') : String(stdout)));
    });
  });
}

/** TCP 建连耗时（约一个 RTT）。用于 ICMP 被服务商屏蔽时的退路。 */
export function tcpPing(host: string, port: number, timeoutMs = 2000): Promise<number | null> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const socket = connect({ host, port });
    const done = (value: number | null) => {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.once('error', () => done(null));
    socket.once('connect', () => done(Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10));
  });
}
