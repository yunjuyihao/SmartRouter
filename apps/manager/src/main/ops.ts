import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, LocalForward, adminPrefix, applyIpPolicy, readSessionFacts, type IpPolicy } from '@claudefans/core';
import { screen, shell } from 'electron';
import type { CloudLoginView, JobView, ServerInfoView } from '@shared/types';
import type { Fleet } from './fleet';

/** 部署步骤：原 Safe Code 的步骤（不含已删除的 SSH 终端密钥一项），加上单独的"安装 Codex""安装 Antigravity""SSH 防爆破"。 */
export const DEPLOY_STEPS = ['account', 'localization', 'desktop', 'chrome', 'input', 'claude', 'cloud', 'codex', 'agy', 'ssh_guard'] as const;
/** 也走部署端后台任务、但不在部署列表里的操作：卸载输入法，维护模块的"检查并更新 Claude Code""检查并更新 GPT 模型"。 */
const OTHER_JOBS = ['input_remove', 'claude_update', 'codex_models'] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number] | (typeof OTHER_JOBS)[number];

const run = (file: string, args: string[]) =>
  new Promise<number>((resolve) => execFile(file, args, { windowsHide: true, timeout: 15_000 }, (error) => resolve(error ? 1 : 0)));

/**
 * 部署模式与维护模式。所有服务器端操作都经部署端（agent.py）完成；
 * 长操作作为服务器后台任务运行，管理端只负责轮询进度，断线、关闭窗口都不会中断安装。
 */
export class OpsService extends EventEmitter {
  private readonly agents = new Map<string, Agent>();
  private readonly prefixes = new Map<string, string>();
  private readonly jobs = new Map<string, JobView>();
  private readonly forwards = new Map<string, LocalForward>();

  constructor(private readonly fleet: Fleet) {
    super();
  }

  private async prefix(id: string): Promise<string> {
    const cached = this.prefixes.get(id);
    if (cached !== undefined) return cached;
    const value = adminPrefix(await readSessionFacts(this.fleet.connection(id).ssh));
    if (value === null) throw new Error('登录账户不是 root，也没有免密 sudo，无法部署或维护这台服务器。');
    this.prefixes.set(id, value);
    return value;
  }

  private agent(id: string): Agent {
    let a = this.agents.get(id);
    if (!a) {
      const { ssh } = this.fleet.connection(id);
      a = new Agent(ssh, () => this.prefix(id));
      ssh.on('ready', () => this.prefixes.delete(id));
      this.agents.set(id, a);
    }
    return a;
  }

  async inspect(id: string): Promise<ServerInfoView> {
    const info = await this.agent(id).request<ServerInfoView>('inspect', null, { timeoutMs: 90_000, idempotent: true });
    // 服务器上仍在运行的后台任务（例如上次关掉管理端时没装完的）：自动接着看进度
    for (const job of info.activeJobs ?? []) if (!this.jobs.get(id)?.running) void this.follow(id, job.operation, () => this.agent(id).watch(job.jobId, (l) => this.line(id, l)));
    return info;
  }

  job(id: string): JobView | undefined {
    return this.jobs.get(id);
  }

  private line(id: string, line: string) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.lines = [...job.lines.slice(-800), line];
    this.emit('job', id, { ...job });
  }

  private async follow(id: string, op: string, work: () => Promise<unknown>) {
    const job: JobView = { op, running: true, lines: [], startedAt: Date.now() };
    this.jobs.set(id, job);
    this.emit('job', id, { ...job });
    try {
      await work();
      job.done = true;
    } catch (error) {
      job.error = (error as Error).message;
    } finally {
      job.running = false;
      this.emit('job', id, { ...job });
    }
  }

  deploy(id: string, step: DeployStep, options: Record<string, unknown> = {}) {
    if (this.jobs.get(id)?.running) throw new Error('这台服务器上已有任务在进行，请等待完成。');
    if (![...DEPLOY_STEPS, ...OTHER_JOBS].includes(step)) throw new Error('未知部署步骤');
    void this.follow(id, step, () => this.agent(id).run(step, options, (l) => this.line(id, l)));
  }

  /** 依次执行多个步骤；任一步失败即停止。 */
  deployAll(id: string, steps: Array<{ step: DeployStep; options?: Record<string, unknown> }>) {
    if (this.jobs.get(id)?.running) throw new Error('这台服务器上已有任务在进行，请等待完成。');
    void this.follow(id, steps.map((s) => s.step).join('+'), async () => {
      for (const s of steps) {
        this.line(id, `—— 开始：${s.step} ——`);
        await this.agent(id).run(s.step, s.options ?? {}, (l) => this.line(id, l));
      }
    });
  }

  /** 更改工作用户的用户名、密码或机器名称（部署端 account 步骤）。 */
  changeAccount(id: string, options: { username?: string; password?: string; hostname?: string }) {
    this.deploy(id, 'account', options);
  }

  async cloudLogin(id: string): Promise<CloudLoginView> {
    return this.agent(id).request('cloud_login', null, { idempotent: true });
  }

  private async forward(id: string, kind: string, port: number): Promise<number> {
    const key = `${id}:${kind}`;
    let f = this.forwards.get(key);
    if (!f) {
      f = new LocalForward(this.fleet.connection(id).ssh, '127.0.0.1', port);
      this.forwards.set(key, f);
    }
    return f.start();
  }

  /** 打开该服务器的 CloudCLI：经 SSH 隧道转发到服务器本机 3001 端口，用系统浏览器打开。 */
  async openCloud(id: string): Promise<string> {
    const port = await this.forward(id, 'cloud', 3001);
    const url = `http://127.0.0.1:${port}`;
    await shell.openExternal(url);
    return url;
  }

  /** 远程桌面：经 SSH 隧道转发 xrdp，用 Windows 自带的远程桌面连接，自动填入工作用户账号。 */
  async rdp(id: string): Promise<void> {
    const account = await this.agent(id).request<{ username: string; password: string }>('account_info', null, { idempotent: true });
    const port = await this.forward(id, 'rdp', 3389);
    const dir = mkdtempSync(join(tmpdir(), 'claudefans-rdp-'));
    const file = join(dir, 'server.rdp');
    // 窗口模式，默认 1280×800；本机屏幕放不下时按工作区缩小，留出标题栏与任务栏
    const { workAreaSize, scaleFactor } = screen.getPrimaryDisplay();
    const width = Math.max(800, Math.min(1280, Math.floor(workAreaSize.width * scaleFactor) - 40));
    const height = Math.max(600, Math.min(800, Math.floor(workAreaSize.height * scaleFactor) - 80));
    const lines = [
      `full address:s:127.0.0.1:${port}`,
      `username:s:${account.username}`,
      'prompt for credentials:i:0',
      'authentication level:i:0',
      'screen mode id:i:1',
      `desktopwidth:i:${width}`,
      `desktopheight:i:${height}`,
      'session bpp:i:32',
      'smart sizing:i:1',
      'dynamic resolution:i:1',
      'redirectclipboard:i:1',
      '',
    ];
    writeFileSync(file, '\ufeff' + lines.join('\r\n'), 'utf16le');
    // 凭据只在本次连接期间存入 Windows 凭据管理器，远程桌面窗口关闭后删除
    const target = `TERMSRV/127.0.0.1`;
    await run('cmdkey', [`/generic:${target}`, `/user:${account.username}`, `/pass:${account.password}`]);
    const child = spawn('mstsc', [file], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('exit', () => {
      void run('cmdkey', [`/delete:${target}`]);
      rmSync(dir, { recursive: true, force: true });
    });
    child.unref();
  }

  ipPolicy(id: string, policy: IpPolicy) {
    if (this.jobs.get(id)?.running) throw new Error('这台服务器上已有任务在进行，请等待完成。');
    void this.follow(id, 'ip', async () => {
      const record = this.fleet.record(id);
      const fingerprint = this.fleet.hostKey(record.host, record.port);
      if (!fingerprint) throw new Error('缺少服务器主机指纹，请重新连接后再试');
      const result = await applyIpPolicy({
        agent: this.agent(id),
        target: record,
        fingerprint,
        prefix: await this.prefix(id),
        policy,
        onLog: (l) => this.line(id, l),
      });
      if (result.policy.ingressIp !== record.host) {
        this.line(id, `管理端改为经新入口 ${result.policy.ingressIp} 连接这台服务器。`);
        this.fleet.moveHost(id, result.policy.ingressIp);
      }
      if (result.observedEgress) this.line(id, `外部看到的出口 IP：${result.observedEgress}`);
    });
  }

  stopAll() {
    for (const f of this.forwards.values()) f.stop();
  }
}
