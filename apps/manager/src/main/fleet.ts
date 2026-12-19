import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { ServerMonitor, SshSupervisor, isSafeHost, type HostKeyStore } from '@claudefans/core';
import type { NewServerInput, RefreshTask, ServerView } from '@shared/types';
import type { ServerRecord, ServerStore } from './store';

interface Entry {
  record: ServerRecord;
  ssh: SshSupervisor;
  monitor: ServerMonitor;
}

export function validateInput(input: NewServerInput): NewServerInput {
  const host = String(input.host ?? '').trim();
  const username = String(input.username ?? '').trim();
  const port = Number(input.port);
  const password = String(input.password ?? '');
  if (!host || !(isIP(host) || isSafeHost(host))) throw new Error('服务器地址无效，请填写 IP 或域名。');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口应为 1–65535。');
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]{0,31}$/.test(username)) throw new Error('用户名格式无效。');
  if (!password || password.length > 1024) throw new Error('请填写登录密码。');
  return { host, port, username, password };
}

/** 全部服务器的连接与监控。界面只拿到 ServerView 快照。 */
export class Fleet extends EventEmitter {
  private readonly entries = new Map<string, Entry>();
  private pending: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: ServerStore,
    private readonly hostKeys: HostKeyStore,
  ) {
    super();
    for (const record of store.list()) this.spawn(record);
  }

  private spawn(record: ServerRecord) {
    const ssh = new SshSupervisor(
      { host: record.host, port: record.port, username: record.username, password: record.password },
      { hostKeys: this.hostKeys },
    );
    const monitor = new ServerMonitor(ssh);
    ssh.on('status', () => this.changed());
    monitor.on('update', () => this.changed());
    this.entries.set(record.id, { record, ssh, monitor });
    ssh.start();
    monitor.start();
  }

  /** 合并 300ms 内的多次变化，避免频繁刷新界面。 */
  private changed() {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.emit('servers', this.views());
    }, 300);
  }

  views(): ServerView[] {
    return this.store.list().flatMap((record, i) => {
      const entry = this.entries.get(record.id);
      if (!entry) return [];
      const status = entry.ssh.snapshot();
      const m = entry.monitor.snapshot();
      return [
        {
          id: record.id,
          index: i + 1,
          host: record.host,
          port: record.port,
          username: record.username,
          ssh: { state: status.state, since: status.since, attempts: status.attempts, error: status.error },
          network: m.network,
          facts: m.facts,
          resources: m.resources,
          egress: m.egress,
          quota: m.quota,
          codexQuota: m.codexQuota,
          agyQuota: m.agyQuota,
          gateway: m.gateway,
        } satisfies ServerView,
      ];
    });
  }

  add(input: NewServerInput): ServerView {
    const record = this.store.add(validateInput(input));
    this.spawn(record);
    this.changed();
    return this.views().find((v) => v.id === record.id)!;
  }

  async remove(id: string) {
    const entry = this.require(id);
    entry.monitor.stop();
    await entry.ssh.stop();
    this.entries.delete(id);
    this.store.remove(id);
    this.changed();
  }

  updateLogin(id: string, input: NewServerInput) {
    const entry = this.require(id);
    const valid = validateInput(input);
    entry.record = this.store.update(id, valid);
    entry.ssh.updateTarget(valid);
    this.changed();
  }

  trust(id: string, fingerprint: string) {
    const entry = this.require(id);
    const error = entry.ssh.snapshot().error;
    // 只接受界面上展示给用户的那个指纹，防止界面停留期间服务器指纹又变了。
    if (!error?.fingerprint || error.fingerprint !== fingerprint) throw new Error('指纹已变化，请重新核对。');
    entry.ssh.trustFingerprint(fingerprint);
  }

  /** 供网关管理等功能复用同一条 SSH 连接。 */
  connection(id: string): { ssh: SshSupervisor; host: string; index: number } {
    const entry = this.require(id);
    return { ssh: entry.ssh, host: entry.record.host, index: this.store.list().findIndex((r) => r.id === id) + 1 };
  }

  /** 登录信息（含密码），仅供主进程内的维护功能使用 */
  record(id: string): ServerRecord {
    return { ...this.require(id).record };
  }

  hostKey(host: string, port: number): string | undefined {
    return this.hostKeys.get(host, port);
  }

  /** 入口 IP 切换成功后：改用新地址连接，沿用同一主机指纹 */
  moveHost(id: string, host: string) {
    const entry = this.require(id);
    const fp = this.hostKeys.get(entry.record.host, entry.record.port);
    if (fp) this.hostKeys.set(host, entry.record.port, fp);
    entry.record = this.store.update(id, { host });
    entry.ssh.updateTarget({ host, port: entry.record.port, username: entry.record.username, password: entry.record.password });
    this.changed();
  }

  reconnect(id: string) {
    this.require(id).ssh.reconnectNow();
  }

  refresh(id: string, task: RefreshTask) {
    this.require(id).monitor.refresh(task);
  }

  /** 系统网络恢复或从睡眠唤醒：所有非 blocked 的连接立即重试，不必等退避结束。 */
  networkOnline() {
    for (const entry of this.entries.values()) {
      if (entry.ssh.state === 'reconnecting' || entry.ssh.state === 'connecting') entry.ssh.reconnectNow();
    }
  }

  async shutdown() {
    await Promise.all([...this.entries.values()].map(async (e) => {
      e.monitor.stop();
      await e.ssh.stop();
    }));
  }

  private require(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('服务器不存在。');
    return entry;
  }
}
