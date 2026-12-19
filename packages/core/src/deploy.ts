import { createHash, randomUUID } from 'node:crypto';
import agentScript from '../../../vps/agent/agent.py?raw';
import networkScript from '../../../vps/agent/network.py?raw';
import { quote } from './remote.js';
import { sleep } from './retry.js';
import { SshError, isTransient, type SshSupervisor } from './ssh/supervisor.js';

export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AgentJob {
  jobId: string;
  operation: string;
}

interface Poll {
  lines: string[];
  nextOffset: number;
  done: boolean;
  value?: unknown;
  error?: string | null;
  errorCode?: string | null;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * 服务器部署端（vps/agent/agent.py）的调用方式：
 * - 每条 SSH 连接上传一次部署端到临时目录并核对校验和；
 * - 短操作直接执行，长操作以 systemd 后台任务运行，SSH 断开不影响；
 * - 后台任务按日志偏移量轮询，断线后自动等待重连并从原偏移继续，不会重复执行。
 */
export class Agent {
  private dir: string | undefined;
  private uploading: Promise<string> | undefined;

  constructor(
    private readonly ssh: SshSupervisor,
    private readonly prefix: () => Promise<string>,
  ) {
    // 新连接可能是重装后的服务器：重新上传
    ssh.on('ready', () => (this.dir = undefined));
  }

  private async ensure(): Promise<string> {
    if (this.dir) return this.dir;
    if (!this.uploading) {
      this.uploading = (async () => {
        const made = await this.ssh.exec('mktemp -d /tmp/claudefans.XXXXXXXX', { timeoutMs: 20_000, retryOnDisconnect: true });
        const dir = made.stdout.trim();
        if (made.code !== 0 || !/^\/tmp\/claudefans\.[A-Za-z0-9]{8}$/.test(dir)) throw new AgentError('upload_failed', '无法在服务器上创建临时目录');
        for (const [name, body] of [['agent.py', agentScript], ['network.py', networkScript]] as const) {
          const path = `${dir}/${name}`;
          await this.ssh.exec(`sh -c ${quote(`umask 077; cat > ${path}`)}`, { stdin: body, timeoutMs: 60_000, retryOnDisconnect: true });
          const check = await this.ssh.exec(`sha256sum ${quote(path)}`, { timeoutMs: 15_000, retryOnDisconnect: true });
          if (!check.stdout.startsWith(sha(body))) throw new AgentError('upload_failed', `部署模块 ${name} 上传不完整，请重试`);
        }
        this.dir = dir;
        return dir;
      })().finally(() => (this.uploading = undefined));
    }
    return this.uploading;
  }

  private parse<T>(stdout: string, stderr: string, code: number | null): T {
    const lines = stdout.split('\n');
    const result = lines.find((l) => l.startsWith('SC_RESULT:'));
    if (result && code === 0) return JSON.parse(result.slice(10)) as T;
    const errCode = lines.find((l) => l.startsWith('SC_ERROR_CODE:'))?.slice(14) ?? 'operation_failed';
    const errJson = lines.find((l) => l.startsWith('SC_ERROR_JSON:'));
    const message = errJson ? (JSON.parse(errJson.slice(14)) as string) : (stderr || stdout).trim().split('\n').pop() || `部署端退出码 ${code}`;
    throw new AgentError(errCode, message);
  }

  /** 执行一个操作。background=true 时只启动后台任务并返回任务标识。 */
  async request<T>(op: string, options: unknown = null, opts: { background?: boolean; timeoutMs?: number; idempotent?: boolean } = {}): Promise<T> {
    const dir = await this.ensure();
    const prefix = await this.prefix();
    const path = `${dir}/request-${randomUUID().replace(/-/g, '')}.json`;
    await this.ssh.exec(`sh -c ${quote(`umask 077; cat > ${path}`)}`, { stdin: JSON.stringify({ op, options, background: Boolean(opts.background) }), timeoutMs: 20_000, retryOnDisconnect: true });
    try {
      const r = await this.ssh.exec(`${prefix}python3 -u ${quote(dir + '/agent.py')} ${quote(path)}`, { timeoutMs: opts.timeoutMs ?? 120_000, retryOnDisconnect: opts.idempotent ?? false });
      if (r.code !== 0 && /No such file|can't open file/.test(r.stderr)) this.dir = undefined;
      return this.parse<T>(r.stdout, r.stderr, r.code);
    } finally {
      this.ssh.exec(`rm -f -- ${quote(path)}`, { timeoutMs: 5_000 }).catch(() => undefined);
    }
  }

  /** 轮询后台任务直到结束；断线期间等待重连（最长 10 分钟），日志不重复不遗漏。 */
  async watch<T>(jobId: string, onLine: (line: string) => void, signal?: AbortSignal): Promise<T> {
    if (!/^[a-f0-9]{32}$/.test(jobId)) throw new AgentError('invalid_argument', '后台任务标识无效');
    let offset = 0;
    let offlineSince: number | undefined;
    for (;;) {
      if (signal?.aborted) throw new AgentError('aborted', '已停止查看（服务器上的任务仍在继续）');
      let poll: Poll;
      try {
        const dir = await this.ensure();
        const prefix = await this.prefix();
        const r = await this.ssh.exec(`${prefix}python3 -u ${quote(dir + '/agent.py')} --poll ${jobId} ${offset}`, { timeoutMs: 60_000, retryOnDisconnect: true, signal });
        if (r.code !== 0 && /No such file|can't open file/.test(r.stderr)) {
          this.dir = undefined; // 服务器重启过，临时目录没了：重新上传后继续
          continue;
        }
        poll = this.parse<Poll>(r.stdout, r.stderr, r.code);
        if (offlineSince) {
          onLine('SSH 已重连，继续读取服务器上的任务进度。');
          offlineSince = undefined;
        }
      } catch (error) {
        if (error instanceof SshError && (isTransient(error) || error.code === 'timeout')) {
          offlineSince ??= Date.now();
          if (Date.now() - offlineSince > 10 * 60_000) throw new AgentError('timeout', '长时间无法连接服务器。任务仍在服务器上运行，重新连接后可继续查看。');
          onLine('SSH 暂时中断，正在等待重连…');
          await sleep(3000, signal).catch(() => undefined);
          continue;
        }
        throw error;
      }
      for (const line of poll.lines) onLine(line);
      offset = poll.nextOffset;
      if (poll.error) throw new AgentError(poll.errorCode ?? 'operation_failed', poll.error);
      if (poll.done) return poll.value as T;
      await sleep(1000, signal).catch(() => undefined);
    }
  }

  /** 启动并等待一个长操作。 */
  async run<T>(op: string, options: unknown, onLine: (line: string) => void, signal?: AbortSignal): Promise<T> {
    const job = await this.request<AgentJob>(op, options, { background: true, timeoutMs: 60_000 });
    onLine(`服务器已开始后台任务（${job.jobId.slice(0, 8)}），断线不会中断。`);
    return this.watch<T>(job.jobId, onLine, signal);
  }
}
