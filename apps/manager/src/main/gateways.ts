import { isIPv4 } from 'node:net';
import {
  GatewayOpError,
  adminPrefix,
  gatewayAdmin,
  installGateway,
  issueKey,
  probeGateway,
  readSessionFacts,
  refreshTicket,
  type GatewayInfo,
  type GatewayManifest,
} from '@claudefans/core';
import bundle from '../../../gateway/dist/claudefans-gateway.mjs?raw';
import { GATEWAY_VERSION } from '../../../gateway/src/version';
import type { CloudProjectView, GatewayKeyView, GatewayLimits, GatewayStatusView, GatewayUsageView, KeyPatch, KeyProvider } from '@shared/types';
import type { Fleet } from './fleet';
import type { TicketStore } from './store';

export const BUNDLED_GATEWAY_VERSION = GATEWAY_VERSION;

/** 版本号逐段按数字比较 */
export function olderThan(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** 每台服务器上的网关：安装/更新、Key 签发与管理、项目划拨。全部经已有的 SSH 连接完成。 */
export class GatewayService {
  private readonly prefixes = new Map<string, { at: number; value: string }>();
  private readonly manifests = new Map<string, { at: number; value: GatewayManifest }>();
  /** 同一台服务器的网关操作串行执行，避免安装与管理请求交错 */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly fleet: Fleet,
    private readonly tickets: TicketStore,
  ) {}

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    this.locks.set(id, next);
    return next;
  }

  private async prefix(id: string, maxAge = 5 * 60_000): Promise<string> {
    const cached = this.prefixes.get(id);
    if (cached && Date.now() - cached.at < maxAge) return cached.value;
    const { ssh } = this.fleet.connection(id);
    const value = adminPrefix(await readSessionFacts(ssh));
    if (value === null) throw new GatewayOpError('root_required', '登录账户不是 root，也没有免密 sudo，无法管理网关。');
    this.prefixes.set(id, { at: Date.now(), value });
    return value;
  }

  private async manifest(id: string, maxAge = 60_000): Promise<GatewayManifest> {
    const cached = this.manifests.get(id);
    if (cached && Date.now() - cached.at < maxAge) return cached.value;
    const probe = await probeGateway(this.fleet.connection(id).ssh, await this.prefix(id));
    if (!probe.installed || !probe.manifest) throw new GatewayOpError('not_installed', '这台服务器还没有安装 SmartRouter 网关。');
    this.manifests.set(id, { at: Date.now(), value: probe.manifest });
    return probe.manifest;
  }

  private admin<T>(id: string, request: Record<string, unknown>, idempotent = false): Promise<T> {
    return this.serial(id, async () => {
      const prefix = await this.prefix(id);
      return gatewayAdmin<T>(this.fleet.connection(id).ssh, prefix, await this.manifest(id), request, { idempotent });
    });
  }

  /**
   * 只发一条远程命令：登录方式和网关位置直接用记住的，不管记了多久。
   * 万一已经变了（换了登录账户、网关重装过），命令没有应答，就重新查一次再发。只用于重复执行也无妨的操作。
   */
  private direct<T>(id: string, request: Record<string, unknown>): Promise<T> {
    return this.serial(id, async () => {
      const send = async () =>
        gatewayAdmin<T>(this.fleet.connection(id).ssh, await this.prefix(id, Infinity), await this.manifest(id, Infinity), request, { idempotent: true });
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof GatewayOpError) || error.code !== 'admin_unreachable') throw error;
        this.prefixes.delete(id);
        this.manifests.delete(id);
        return send();
      }
    });
  }

  async status(id: string): Promise<GatewayStatusView> {
    const view: GatewayStatusView = { serverId: id, bundledVersion: BUNDLED_GATEWAY_VERSION, installed: false, active: false, legacy: false, cloudcli: false, needsUpdate: false };
    try {
      const probe = await probeGateway(this.fleet.connection(id).ssh, await this.prefix(id));
      Object.assign(view, { installed: probe.installed, active: probe.active, legacy: probe.legacy, cloudcli: probe.cloudcli });
      if (probe.manifest) {
        this.manifests.set(id, { at: Date.now(), value: probe.manifest });
        view.version = probe.manifest.version;
        view.origin = probe.manifest.origin;
        view.port = probe.manifest.port;
      }
      view.needsUpdate = probe.legacy || (probe.installed && olderThan(probe.manifest?.version ?? '0', BUNDLED_GATEWAY_VERSION));
      if (probe.installed && probe.active) {
        const [status, keys] = await Promise.all([
          this.admin<NonNullable<GatewayStatusView['runtime']> & { tls?: GatewayStatusView['tls'] }>(id, { op: 'status' }, true),
          this.admin<GatewayKeyView[]>(id, { op: 'keys.list' }, true),
        ]);
        view.runtime = { active: status.active, queued: status.queued, limits: status.limits, byProvider: status.byProvider, memoryWaiting: status.memoryWaiting, perKey: status.perKey };
        view.tls = status.tls;
        // 本机是否保存了这把 Key 的完整凭证（以前签发的、或在别的电脑上签发的没有）
        view.keys = keys.map((k) => ({ ...k, saved: this.tickets.has(id, k.id) }));
      }
    } catch (error) {
      view.error = (error as Error).message;
    }
    return view;
  }

  install(id: string, cloudcli?: { username: string; password: string }) {
    return this.serial(id, async () => {
      const { ssh, host } = this.fleet.connection(id);
      if (!isIPv4(host)) throw new GatewayOpError('host_not_ip', '网关证书按 IP 签发，请用 IP 地址添加这台服务器。');
      const prefix = await this.prefix(id);
      this.manifests.delete(id);
      const result = await installGateway(ssh, prefix, { bundle, version: BUNDLED_GATEWAY_VERSION, host, cloudcli });
      this.manifests.set(id, { at: Date.now(), value: result.manifest });
      return { version: result.manifest.version, origin: result.manifest.origin, log: result.log };
    });
  }

  issue(id: string, note: string, name: string) {
    return this.serial(id, async () => {
      const { ssh } = this.fleet.connection(id);
      const prefix = await this.prefix(id);
      const issued = await issueKey(ssh, prefix, await this.manifest(id), note.slice(0, 120), name.slice(0, 40));
      // 加密保存完整凭证，之后可在 Key 列表里随时再复制
      this.tickets.set(id, issued.id, issued.ticket);
      return issued;
    });
  }

  async updateKey(id: string, keyId: string, patch: KeyPatch) {
    const updated = await this.direct<GatewayKeyView>(id, { op: 'keys.update', id: keyId, ...patch });
    // 0.31.0 以前的网关不认识 providers，会直接忽略：不能让界面以为已经改好了
    if (patch.providers && !Array.isArray(updated?.providers)) throw new Error('这台服务器的网关版本过旧，不支持设置 Key 的可用类型，请先更新网关');
    return updated;
  }

  resetUsage(id: string, keyId: string, provider?: KeyProvider) {
    return this.admin(id, { op: 'keys.resetUsage', id: keyId, ...(provider ? { provider } : {}) });
  }

  async deleteKey(id: string, keyId: string) {
    const result = await this.admin(id, { op: 'keys.delete', id: keyId });
    this.tickets.remove(id, keyId);
    return result;
  }

  /**
   * 本机保存的完整凭证；没有保存过时返回 undefined。
   * 网关升级到 0.18.0 以后，旧格式（cf1.）的 Key 按网关当前地址转成新格式（秘密不变，项目与对话都保留），
   * 并更新本机保存的版本；网关还没升级或连不上时返回原样保存的凭证。
   */
  async savedTicket(id: string, keyId: string): Promise<string | undefined> {
    const saved = this.tickets.get(id, keyId);
    if (!saved) return undefined;
    try {
      const manifest = await this.manifest(id);
      const info = await this.admin<GatewayInfo>(id, { op: 'gateway.info' }, true);
      if (!info.tls) return saved;
      const fresh = refreshTicket(saved, info.origin ?? manifest.origin ?? null);
      if (fresh !== saved) this.tickets.set(id, keyId, fresh);
      return fresh;
    } catch {
      return saved;
    }
  }

  projects(id: string) {
    return this.admin<CloudProjectView[]>(id, { op: 'cloudcli.projects' }, true);
  }

  assign(id: string, keyId: string, path: string) {
    return this.admin(id, { op: 'keys.assignProject', id: keyId, path });
  }

  unassign(id: string, keyId: string, path: string) {
    return this.admin(id, { op: 'keys.unassignProject', id: keyId, path });
  }

  usage(id: string, days: number) {
    return this.admin<GatewayUsageView>(id, { op: 'usage.summary', days, tz: new Date().getTimezoneOffset() }, true);
  }

  setLimits(id: string, limits: GatewayLimits) {
    return this.admin(id, { op: 'limits.set', limits });
  }
}
