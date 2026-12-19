import { EventEmitter } from 'node:events';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { AbortError, Semaphore, backoffDelay, sleep } from '../retry.js';
import { fingerprintOf, judgeHostKey, type HostKeyStore } from './hostTrust.js';

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  password: string;
}

export type SshState =
  /** 尚未启动或已停止 */
  | 'idle'
  /** 第一次连接中 */
  | 'connecting'
  | 'ready'
  /** 曾经连上，断开后自动重连中 */
  | 'reconnecting'
  /** 需要用户处理，不会自动重试：认证失败、主机指纹未知/变化 */
  | 'blocked';

export type SshErrorCode =
  | 'disconnected'
  | 'timeout'
  | 'network'
  | 'auth'
  | 'hostkey_unknown'
  | 'hostkey_changed'
  | 'channel'
  | 'output_too_large'
  | 'stopped'
  | 'aborted';

export class SshError extends Error {
  constructor(
    readonly code: SshErrorCode,
    message: string,
    readonly detail?: { fingerprint?: string; previous?: string },
  ) {
    super(message);
    this.name = 'SshError';
  }
}

/** 断线、通道打开失败这类错误可以在连接恢复后安全重试只读命令。 */
export function isTransient(error: unknown): boolean {
  return error instanceof SshError && (error.code === 'disconnected' || error.code === 'channel' || error.code === 'network');
}

export interface ExecOptions {
  /** 整个调用（含等待连接恢复）的总时限，默认 30 秒 */
  timeoutMs?: number;
  stdin?: string | Buffer;
  signal?: AbortSignal;
  /** 只读/幂等命令设为 true：断线后在总时限内自动重试 */
  retryOnDisconnect?: boolean;
  /** stdout+stderr 上限，默认 4 MiB；超出视为异常并关闭通道 */
  maxOutputBytes?: number;
}

export interface ExecResult {
  code: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
}

export interface SupervisorOptions {
  hostKeys: HostKeyStore;
  keepaliveIntervalMs?: number;
  keepaliveCountMax?: number;
  readyTimeoutMs?: number;
  maxChannels?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

export interface SupervisorStatus {
  state: SshState;
  /** 最近一次失败原因（连上后清空） */
  error?: { code: SshErrorCode; message: string; fingerprint?: string; previous?: string };
  /** 进入当前状态的时间 */
  since: number;
  /** 连续失败次数 */
  attempts: number;
}

/**
 * 每台服务器一条长期 SSH 连接的守护者。
 *
 * - 断线自动重连（指数退避 + 抖动），网络恢复时可 `reconnectNow()` 立即重试；
 * - keepalive 发现半开连接（默认 10s × 3）；
 * - 认证失败与主机指纹问题进入 blocked，不自动重试，避免触发 fail2ban 或连上冒充主机；
 * - exec 有总时限；幂等命令可在断线后自动重放。
 */
export class SshSupervisor extends EventEmitter {
  private client: Client | undefined;
  private status: SupervisorStatus = { state: 'idle', since: Date.now(), attempts: 0 };
  private running = false;
  private wake: AbortController | undefined;
  private readonly channels: Semaphore;
  private readonly opts: Required<SupervisorOptions>;

  constructor(
    private target: SshTarget,
    options: SupervisorOptions,
  ) {
    super();
    this.opts = {
      keepaliveIntervalMs: 10_000,
      keepaliveCountMax: 3,
      readyTimeoutMs: 20_000,
      maxChannels: 6,
      backoffBaseMs: 1_000,
      backoffMaxMs: 30_000,
      ...options,
    };
    this.channels = new Semaphore(this.opts.maxChannels);
  }

  get state(): SshState {
    return this.status.state;
  }

  snapshot(): SupervisorStatus {
    return { ...this.status, error: this.status.error && { ...this.status.error } };
  }

  get host(): string {
    return this.target.host;
  }

  get port(): number {
    return this.target.port;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.abort();
    const client = this.client;
    this.client = undefined;
    client?.end();
    this.setStatus({ state: 'idle', attempts: 0, error: undefined });
  }

  /** 更换登录信息（例如用户修改了服务器密码）。会断开当前连接并重连。 */
  updateTarget(target: SshTarget): void {
    this.target = target;
    this.reconnectNow();
  }

  /** 立即重试：用户点击重连、主机指纹已确认、系统网络恢复等场景。 */
  reconnectNow(): void {
    if (!this.running) return this.start();
    if (this.status.state === 'ready') {
      this.client?.end();
      return;
    }
    if (this.status.state === 'blocked') this.setStatus({ state: 'reconnecting' });
    this.wake?.abort();
  }

  private setStatus(patch: Partial<SupervisorStatus>) {
    const changed = patch.state !== undefined && patch.state !== this.status.state;
    this.status = { ...this.status, ...patch, since: changed ? Date.now() : this.status.since };
    this.emit('status', this.snapshot());
  }

  private async loop(): Promise<void> {
    let everReady = false;
    while (this.running) {
      if (this.status.state !== 'blocked') this.setStatus({ state: everReady ? 'reconnecting' : 'connecting' });
      let client: Client;
      try {
        client = await this.connectOnce();
      } catch (raw) {
        if (!this.running) break;
        const error = toSshError(raw);
        const blocked = error.code === 'auth' || error.code === 'hostkey_unknown' || error.code === 'hostkey_changed';
        this.setStatus({
          state: blocked ? 'blocked' : this.status.state,
          attempts: this.status.attempts + 1,
          error: { code: error.code, message: error.message, ...error.detail },
        });
        await this.pause(blocked ? Number.POSITIVE_INFINITY : backoffDelay(this.status.attempts - 1, this.opts.backoffBaseMs, this.opts.backoffMaxMs));
        continue;
      }
      if (!this.running) {
        client.end();
        break;
      }
      everReady = true;
      this.client = client;
      this.setStatus({ state: 'ready', attempts: 0, error: undefined });
      this.emit('ready');
      await new Promise<void>((resolve) => client.once('close', () => resolve()));
      if (this.client === client) this.client = undefined;
      if (!this.running) break;
      this.setStatus({ state: 'reconnecting', error: { code: 'disconnected', message: 'SSH 连接已断开，正在重连…' } });
      this.emit('disconnected');
      // 刚断开时先短暂等待，避免服务器重启过程中密集重试。
      await this.pause(backoffDelay(0, this.opts.backoffBaseMs / 2, this.opts.backoffMaxMs));
    }
  }

  /** 可被 reconnectNow()/stop() 打断的等待。 */
  private async pause(ms: number): Promise<void> {
    const wake = new AbortController();
    this.wake = wake;
    try {
      await sleep(Number.isFinite(ms) ? ms : 2 ** 31 - 1, wake.signal);
    } catch {
      /* 被唤醒 */
    } finally {
      if (this.wake === wake) this.wake = undefined;
    }
  }

  private connectOnce(): Promise<Client> {
    const { host, port, username, password } = this.target;
    const client = new Client();
    let hostKeyProblem: SshError | undefined;
    return new Promise<Client>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        client.removeAllListeners('ready');
        client.end();
        reject(hostKeyProblem ?? error);
      };
      client.once('ready', () => {
        if (settled) return;
        settled = true;
        // 连接建立后的错误只记录，统一由 close 驱动重连。
        client.removeAllListeners('error');
        client.on('error', () => undefined);
        resolve(client);
      });
      client.on('error', fail);
      client.once('close', () => fail(new SshError('network', 'SSH 连接在握手阶段被关闭')));
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => password));
      });
      const config: ConnectConfig = {
        host,
        port,
        username,
        password,
        tryKeyboard: true,
        readyTimeout: this.opts.readyTimeoutMs,
        keepaliveInterval: this.opts.keepaliveIntervalMs,
        keepaliveCountMax: this.opts.keepaliveCountMax,
        hostVerifier: (key: Buffer) => {
          const verdict = judgeHostKey(this.opts.hostKeys, host, port, fingerprintOf(key));
          if (verdict.kind === 'trusted') return true;
          hostKeyProblem =
            verdict.kind === 'unknown'
              ? new SshError('hostkey_unknown', '首次连接，请核对服务器指纹后确认。', { fingerprint: verdict.fingerprint })
              : new SshError('hostkey_changed', '服务器指纹与上次不同。若未重装服务器，可能存在中间人攻击。', {
                  fingerprint: verdict.fingerprint,
                  previous: verdict.previous,
                });
          return false;
        },
      };
      try {
        client.connect(config);
      } catch (error) {
        fail(error);
      }
    });
  }

  /** 信任指定指纹后立即重连（指纹必须与 blocked 状态中报告的一致）。 */
  trustFingerprint(fingerprint: string): void {
    this.opts.hostKeys.set(this.target.host, this.target.port, fingerprint);
    this.reconnectNow();
  }

  /** 等待连接可用。blocked 时立即失败，不让调用方空等。 */
  waitReady(timeoutMs: number, signal?: AbortSignal): Promise<Client> {
    if (this.client && this.status.state === 'ready') return Promise.resolve(this.client);
    if (!this.running) return Promise.reject(new SshError('stopped', '服务器连接已停止'));
    if (this.status.state === 'blocked') return Promise.reject(blockedError(this.status));
    return new Promise<Client>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('status', onStatus);
        signal?.removeEventListener('abort', onAbort);
      };
      const onStatus = (status: SupervisorStatus) => {
        if (status.state === 'ready' && this.client) {
          cleanup();
          resolve(this.client);
        } else if (status.state === 'blocked') {
          cleanup();
          reject(blockedError(status));
        } else if (status.state === 'idle') {
          cleanup();
          reject(new SshError('stopped', '服务器连接已停止'));
        }
      };
      const onAbort = () => {
        cleanup();
        reject(new SshError('aborted', '操作已取消'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new SshError('timeout', this.status.error?.message ? '等待 SSH 连接超时：' + this.status.error.message : '等待 SSH 连接超时'));
      }, Math.max(0, timeoutMs));
      this.on('status', onStatus);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 经当前 SSH 连接打开到服务器内部地址的 TCP 通道（端口转发）。 */
  async forwardOut(host: string, port: number, timeoutMs = 20_000): Promise<ClientChannel> {
    const client = await this.waitReady(timeoutMs);
    return new Promise((resolve, reject) => {
      try {
        client.forwardOut('127.0.0.1', 0, host, port, (error, channel) => (error ? reject(new SshError('channel', '端口转发失败：' + error.message)) : resolve(channel)));
      } catch (error) {
        reject(new SshError('disconnected', '端口转发失败：' + (error as Error).message));
      }
    });
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    for (let attempt = 0; ; attempt++) {
      const remaining = () => deadline - Date.now();
      if (remaining() <= 0) throw new SshError('timeout', '命令执行超时');
      const client = await this.waitReady(remaining(), options.signal);
      let release: () => void;
      try {
        release = await this.channels.acquire(options.signal);
      } catch {
        throw new SshError('aborted', '操作已取消');
      }
      try {
        return await runChannel(client, command, options, remaining());
      } catch (error) {
        if (options.retryOnDisconnect && isTransient(error) && attempt < 5 && remaining() > 0 && !options.signal?.aborted) {
          await sleep(Math.min(500 * (attempt + 1), Math.max(0, remaining())), options.signal).catch(() => undefined);
          continue;
        }
        throw error;
      } finally {
        release();
      }
    }
  }
}

function blockedError(status: SupervisorStatus): SshError {
  const error = status.error;
  return new SshError(error?.code ?? 'auth', error?.message ?? '连接需要用户处理', error && { fingerprint: error.fingerprint, previous: error.previous });
}

function runChannel(client: Client, command: string, options: ExecOptions, timeoutMs: number): Promise<ExecResult> {
  const limit = options.maxOutputBytes ?? 4 * 1024 * 1024;
  return new Promise<ExecResult>((resolve, reject) => {
    let stream: ClientChannel | undefined;
    let settled = false;
    let size = 0;
    let exitCode: number | null = null;
    let exitSignal: string | undefined;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const finish = (error?: SshError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off('close', onClientClose);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) {
        try {
          stream?.signal('KILL');
        } catch {
          /* 连接可能已断 */
        }
        stream?.close();
        reject(error);
      } else {
        resolve({ code: exitCode, signal: exitSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
      }
    };
    const onClientClose = () => finish(new SshError('disconnected', '执行命令时 SSH 连接断开'));
    const onAbort = () => finish(new SshError('aborted', '操作已取消'));
    const timer = setTimeout(() => finish(new SshError('timeout', '命令执行超时')), Math.max(1, timeoutMs));
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) return finish(new SshError('output_too_large', '命令输出超出上限'));
      target.push(chunk);
    };
    client.once('close', onClientClose);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      client.exec(command, (error, channel) => {
        if (error) return finish(new SshError('channel', '无法打开 SSH 通道：' + error.message));
        stream = channel;
        if (settled) {
          channel.close();
          return;
        }
        channel.on('data', collect(stdout));
        channel.stderr.on('data', collect(stderr));
        channel.on('exit', (code: number | null, signal?: string) => {
          exitCode = code;
          exitSignal = signal;
        });
        channel.on('close', () => finish());
        if (options.stdin !== undefined) channel.end(options.stdin);
        else channel.end();
      });
    } catch (error) {
      finish(new SshError('disconnected', '执行命令时 SSH 连接不可用：' + (error as Error).message));
    }
  });
}

function toSshError(error: unknown): SshError {
  if (error instanceof SshError) return error;
  if (error instanceof AbortError) return new SshError('aborted', error.message);
  const e = error as Error & { level?: string; code?: string };
  if (e?.level === 'client-authentication') return new SshError('auth', '用户名或密码错误，已停止自动重试，请修改登录信息后重连。');
  if (e?.level === 'client-timeout') return new SshError('timeout', 'SSH 握手超时');
  const code = e?.code ?? '';
  const known: Record<string, string> = {
    ECONNREFUSED: '服务器拒绝连接（端口未开放或 SSH 未运行）',
    ETIMEDOUT: '连接服务器超时',
    EHOSTUNREACH: '无法到达服务器',
    ENETUNREACH: '本机网络不可用',
    ECONNRESET: '连接被重置',
    ENOTFOUND: '无法解析服务器地址',
    EAI_AGAIN: '暂时无法解析服务器地址',
  };
  return new SshError('network', known[code] ?? (e?.message || 'SSH 连接失败'));
}
