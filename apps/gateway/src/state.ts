import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface KeyRecord {
  /** sha256(secret) 的前 16 位十六进制，用于展示与管理 */
  id: string;
  /** sha256(secret) 十六进制；网关只保存摘要，不保存秘密本身 */
  digest: string;
  note: string;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  /** 归属于此 Key 的 CloudCLI 项目绝对路径 */
  projects: string[];
  /** 项目路径 → 客户端电脑上绑定的文件夹（Windows 绝对路径） */
  folders?: Record<string, string>;
  /** 客户端电脑的本机远程控制信息 */
  host?: HostRecord;
  /** 已用额度归零的时间：用量统计只算这之后的记录（对话记录本身不删） */
  usageResetAt?: number;
  /** 只把某一种对话的已用额度归零的时间（0.52.0 起）；和上面的取较晚的 */
  usageResets?: Partial<Record<Provider, number>>;
  /** 能用的对话类型（0.31.0 起由管理端设置）；没有这一项 = 全都能用（以前签发的 Key） */
  providers?: Provider[];
}

export type Provider = 'claude' | 'codex' | 'agy';
export const PROVIDERS: Provider[] = ['claude', 'codex', 'agy'];
const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };

/** 这把 Key 能用的对话类型。 */
export function providersOf(key: Pick<KeyRecord, 'providers'>): Provider[] {
  return key.providers ? PROVIDERS.filter((p) => key.providers!.includes(p)) : [...PROVIDERS];
}

/** 这把 Key 某一种对话的用量从什么时候算起；没归零过返回 undefined。 */
export function usageStart(key: Pick<KeyRecord, 'usageResetAt' | 'usageResets'>, provider: Provider): number | undefined {
  return Math.max(key.usageResetAt ?? 0, key.usageResets?.[provider] ?? 0) || undefined;
}

/** 不允许时给出原因（客户端直接显示），允许时返回 undefined。 */
export function providerDenied(key: Pick<KeyRecord, 'providers'>, provider: Provider): string | undefined {
  return providersOf(key).includes(provider) ? undefined : `这把 Key 没有开通 ${PROVIDER_LABEL[provider]}，请联系管理员`;
}

export interface HostRecord {
  /** 网关在 VPS 本机回环地址上为这把 Key 固定分配的端口 */
  port: number;
  username: string;
  hostname: string;
  /** 客户端 sshd 的主机公钥（known_hosts 一行的类型与内容） */
  hostKey: string;
  updatedAt: number;
}

const HOST_PORT_BASE = 47100;
const HOST_PORT_MAX = 47999;
const MAX_CONTEXTS = 5000;

export interface Limits {
  /** 整台服务器同时运行的 Claude 对话数（字段名沿用 0.27.0 以前的整机并发） */
  total: number;
  /** 单个 Key 同时运行的 Claude 对话数 */
  perKey: number;
  /** 整台服务器同时运行的 Codex 对话数（0.28.0 起与 Claude 分开算） */
  codexTotal: number;
  /** 单个 Key 同时运行的 Codex 对话数 */
  codexPerKey: number;
  /** 整台服务器同时运行的 Antigravity 对话数（0.35.0 起） */
  agyTotal: number;
  /** 单个 Key 同时运行的 Antigravity 对话数 */
  agyPerKey: number;
  /** 排队上限 */
  queue: number;
  /** 内存保护：整机内存占用到这个百分比后，新消息先排队（0.43.0 起）；0 = 关闭 */
  memoryPercent: number;
}

interface StateFile {
  version: 1;
  keys: KeyRecord[];
  limits: Limits;
  /** 会话 → 最近一次注入的本机说明签名；签名变化时下一条消息重新注入 */
  contexts?: Record<string, string>;
}

/** 用量折算人民币的固定汇率：1 美元 = 7 元（管理端与客户端一致，不提供修改） */
export const USD_CNY = 7;

/** Windows 绝对路径（盘符或 UNC），不含控制字符与引号。 */
export function validFolder(value: unknown): string {
  let folder = typeof value === 'string' ? value.trim().replace(/[\\/]+$/, '') : '';
  if (/^[A-Za-z]:$/.test(folder)) folder += '\\'; // 盘符根目录保留结尾的反斜杠
  if (!folder || folder.length > 260 || /[\x00-\x1f"<>|?*]/.test(folder.slice(2)) || !/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(folder + '\\')) {
    throw new Error('请选择本机的文件夹（Windows 绝对路径）');
  }
  return folder;
}

export const DEFAULT_LIMITS: Limits = { total: 4, perKey: 2, codexTotal: 5, codexPerKey: 2, agyTotal: 2, agyPerKey: 1, queue: 12, memoryPercent: 80 };

export function digestOf(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function atomicWrite(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(temp, 'w', mode);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

/** 网关的全部持久状态。数据量很小（几十把 Key），用一个 JSON 文件原子替换即可。 */
export class GatewayState {
  private readonly path: string;
  private data: StateFile;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'state.json');
    this.data = existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as StateFile)
      : { version: 1, keys: [], limits: { ...DEFAULT_LIMITS } };
    // 0.27.0 以前只有一组并发数（Claude、Codex 合算）：升级后 Codex 先沿用同样的数值；0.35.0 新增的 Antigravity 也一样
    const stored: Partial<Limits> = this.data.limits ?? {};
    const { total, perKey } = stored;
    this.data.limits = {
      ...DEFAULT_LIMITS,
      ...(total === undefined ? {} : { codexTotal: total, agyTotal: total }),
      ...(perKey === undefined ? {} : { codexPerKey: perKey, agyPerKey: perKey }),
      ...stored,
    };
  }

  private save() {
    atomicWrite(this.path, JSON.stringify(this.data, null, 2));
  }

  get limits(): Limits {
    return { ...this.data.limits };
  }

  setLimits(next: Partial<Limits>): Limits {
    const merged = { ...this.data.limits };
    for (const name of Object.keys(DEFAULT_LIMITS) as Array<keyof Limits>) {
      const value = next[name];
      if (value !== undefined) merged[name] = value;
    }
    for (const [name, value] of Object.entries(merged)) {
      if (name === 'memoryPercent') {
        if (!Number.isInteger(value) || (value !== 0 && (value < 50 || value > 95))) throw new Error('内存保护的百分比要在 50 到 95 之间（0 为关闭）');
        continue;
      }
      if (!Number.isInteger(value) || value < (name === 'queue' ? 0 : 1) || value > 1000) throw new Error(`限额 ${name} 无效`);
    }
    this.data.limits = merged;
    this.save();
    return this.limits;
  }

  keys(): KeyRecord[] {
    return this.data.keys.map((k) => ({ ...k, projects: [...k.projects], ...(k.providers ? { providers: [...k.providers] } : {}) }));
  }

  byDigest(digest: string): KeyRecord | undefined {
    const key = this.data.keys.find((k) => k.digest === digest);
    return key && !key.revokedAt ? key : undefined;
  }

  byId(id: string): KeyRecord {
    const key = this.data.keys.find((k) => k.id === id);
    if (!key) throw new Error('Key 不存在');
    return key;
  }

  /**
   * 按摘要登记 Key。幂等：同一摘要重复登记直接返回原记录，
   * 这样管理端在网络中断后用同一摘要重试，不会产生重复或孤儿 Key。
   */
  issue(digest: string, note = ''): KeyRecord {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Key 摘要格式无效');
    if (note.length > 120) throw new Error('备注最多 120 字');
    const existing = this.data.keys.find((k) => k.digest === digest);
    if (existing) return { ...existing };
    if (this.data.keys.length >= 500) throw new Error('Key 数量已达上限');
    const record: KeyRecord = { id: digest.slice(0, 16), digest, note, createdAt: Date.now(), revokedAt: null, lastUsedAt: null, projects: [] };
    this.data.keys.push(record);
    this.save();
    return { ...record };
  }

  update(id: string, patch: { note?: string; revoked?: boolean; providers?: unknown }): KeyRecord {
    const key = this.byId(id);
    if (patch.note !== undefined) {
      if (patch.note.length > 120) throw new Error('备注最多 120 字');
      key.note = patch.note;
    }
    if (patch.providers !== undefined) {
      const list = patch.providers;
      if (!Array.isArray(list) || list.some((p) => !PROVIDERS.includes(p as Provider))) throw new Error('对话类型无效');
      key.providers = PROVIDERS.filter((p) => list.includes(p));
    }
    if (patch.revoked !== undefined) key.revokedAt = patch.revoked ? (key.revokedAt ?? Date.now()) : null;
    this.save();
    return { ...key };
  }

  /** 已用额度归零：之后的用量统计从此刻算起。provider：只归零这一种对话；不给就全部归零（0.52.0 以前的管理端）。 */
  resetUsage(id: string, provider?: unknown, now = Date.now()): KeyRecord {
    if (provider !== undefined && !PROVIDERS.includes(provider as Provider)) throw new Error('对话类型无效');
    const key = this.byId(id);
    if (provider === undefined) key.usageResetAt = now;
    else key.usageResets = { ...key.usageResets, [provider as Provider]: now };
    this.save();
    return { ...key };
  }

  /** 只能删除已撤销的 Key，避免误删正在使用的 Key。 */
  remove(id: string): void {
    const key = this.byId(id);
    if (!key.revokedAt) throw new Error('请先撤销再删除');
    this.data.keys = this.data.keys.filter((k) => k.id !== id);
    this.save();
  }

  /** 把项目划归某把 Key。一个项目同一时间只属于一把 Key。 */
  assignProject(id: string, path: string): KeyRecord {
    const key = this.byId(id);
    const owner = this.ownerOfProject(path);
    if (owner && owner.id !== id) throw new Error(`该项目已属于 Key ${owner.id}`);
    if (!key.projects.includes(path)) key.projects.push(path);
    this.save();
    return { ...key };
  }

  unassignProject(id: string, path: string): KeyRecord {
    const key = this.byId(id);
    key.projects = key.projects.filter((p) => p !== path);
    this.save();
    return { ...key };
  }

  setFolder(id: string, projectPath: string, folder: string): KeyRecord {
    const key = this.byId(id);
    if (!key.projects.includes(projectPath)) throw new Error('项目不属于此 Key');
    key.folders = { ...(key.folders ?? {}), [projectPath]: validFolder(folder) };
    this.save();
    return { ...key };
  }

  folderOf(id: string, projectPath: string): string | undefined {
    return this.data.keys.find((k) => k.id === id)?.folders?.[projectPath];
  }

  /** 登记客户端电脑；端口首次分配后固定不变，SSH 配置因此稳定。 */
  setHost(id: string, host: Omit<HostRecord, 'port' | 'updatedAt'>): HostRecord {
    const key = this.byId(id);
    let port = key.host?.port;
    if (!port) {
      const used = new Set(this.data.keys.map((k) => k.host?.port).filter(Boolean));
      for (let p = HOST_PORT_BASE; p <= HOST_PORT_MAX && !port; p++) if (!used.has(p)) port = p;
      if (!port) throw new Error('本机远程控制端口已用完');
    }
    key.host = { ...host, port, updatedAt: Date.now() };
    this.save();
    return { ...key.host };
  }

  contextOf(sessionId: string): string | undefined {
    return this.data.contexts?.[sessionId];
  }

  /** 上下文被压缩后，之前注入的本机说明可能已被概括掉：下一条消息重新附上。 */
  clearContext(sessionId: string) {
    if (!this.data.contexts?.[sessionId]) return;
    const contexts = { ...this.data.contexts };
    delete contexts[sessionId];
    this.data.contexts = contexts;
    this.save();
  }

  setContext(sessionId: string, signature: string) {
    const contexts = { ...(this.data.contexts ?? {}) };
    delete contexts[sessionId];
    contexts[sessionId] = signature;
    const ids = Object.keys(contexts);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_CONTEXTS))) delete contexts[old];
    this.data.contexts = contexts;
    this.save();
  }

  ownerOfProject(path: string): KeyRecord | undefined {
    return this.data.keys.find((k) => k.projects.includes(path));
  }

  /** 记录最近使用时间；只在跨分钟时写盘，避免频繁写文件。 */
  touch(id: string): void {
    const key = this.data.keys.find((k) => k.id === id);
    if (!key) return;
    const now = Date.now();
    if (!key.lastUsedAt || now - key.lastUsedAt > 60_000) {
      key.lastUsedAt = now;
      this.save();
    }
  }
}
