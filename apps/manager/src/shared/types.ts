/** 主进程与界面之间传递的数据结构。只含可序列化的纯数据，不含密码。 */

export type SshStateView = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'blocked';

export interface Observed<T> {
  value?: T;
  at?: number;
  error?: string;
  loading?: boolean;
}

export interface ServerView {
  id: string;
  /** 按添加顺序从 1 开始编号 */
  index: number;
  host: string;
  port: number;
  username: string;
  ssh: {
    state: SshStateView;
    since: number;
    attempts: number;
    error?: { code: string; message: string; fingerprint?: string; previous?: string };
  };
  network: { latencyMs: number | null; lossPercent: number | null; samples: number; method: 'icmp' | 'tcp' };
  facts: Observed<{ osName: string; hostname: string; isRoot: boolean; sudo: boolean; arch: string }>;
  resources: Observed<{ cpuPercent: number; memoryUsedBytes: number; memoryTotalBytes: number; diskUsedBytes: number; diskTotalBytes: number }>;
  egress: Observed<{ ip: string; score: number | null; location: string; subnetScore: boolean; geoConflict: boolean }>;
  quota: Observed<{ fiveHourUsed?: number; sevenDayUsed?: number; fiveHourResetsAt?: number; sevenDayResetsAt?: number }>;
  /** Codex 订阅额度（和 Claude 额度一起刷新；primary 一般是 5 小时窗口，secondary 一般是一周，窗口长度为分钟） */
  codexQuota: Observed<{
    primaryUsed?: number;
    primaryWindowMins?: number;
    primaryResetsAt?: number;
    secondaryUsed?: number;
    secondaryWindowMins?: number;
    secondaryResetsAt?: number;
    plan?: string;
  }>;
  /** Antigravity 额度（网关 0.35.0 起，和 Claude 额度一起刷新）：按模型分组，各有 5 小时与每周两个窗口；服务器上没有 agy 时为空 */
  agyQuota: Observed<{ groups: AgyQuotaGroup[] }>;
  /** SmartRouter 网关当前运行/排队数（每 10 秒） */
  gateway: Observed<{ installed: boolean; active?: number; queued?: number; limits?: GatewayLimits; byProvider?: GatewayLoadByProvider; memoryWaiting?: number | null; error?: string }>;
}

export interface NewServerInput {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface AppInfo {
  name: string;
  version: string;
  author: string;
}

export type RefreshTask = 'resources' | 'egress' | 'quota';

export interface GatewayLimits {
  /** Claude 对话：整机同时运行数（网关 0.27.0 以前是 Claude、Codex 合算的整机并发） */
  total: number;
  /** Claude 对话：单 Key 同时运行数 */
  perKey: number;
  /** Codex 对话：整机同时运行数（网关 0.28.0 起；更早的网关没有） */
  codexTotal?: number;
  /** Codex 对话：单 Key 同时运行数（网关 0.28.0 起） */
  codexPerKey?: number;
  /** Antigravity 对话：整机同时运行数（网关 0.35.0 起） */
  agyTotal?: number;
  /** Antigravity 对话：单 Key 同时运行数（网关 0.35.0 起） */
  agyPerKey?: number;
  queue: number;
  /** 内存保护：整机内存占用到这个百分比后新消息先排队，0 = 关闭（网关 0.43.0 起） */
  memoryPercent?: number;
}

export interface AgyQuotaGroup {
  /** 例如 Gemini、Claude and GPT */
  name: string;
  fiveHourUsed?: number;
  fiveHourResetsAt?: number;
  weeklyUsed?: number;
  weeklyResetsAt?: number;
}

/** 按对话类型分的运行/排队数（网关 0.28.0 起；agy 0.35.0 起） */
export type GatewayLoadByProvider = Record<'claude' | 'codex', { active: number; queued: number }> & { agy?: { active: number; queued: number } };

export interface GatewayKeyView {
  id: string;
  note: string;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  projects: string[];
  /** 已用额度归零的时间（之后的用量才计入） */
  usageResetAt?: number;
  /** 本机是否保存了完整凭证（可再复制） */
  saved?: boolean;
  /** 能用的对话类型（网关 0.31.0 起）；没有这一项 = 都能用 */
  providers?: KeyProvider[];
}

export type KeyProvider = 'claude' | 'codex' | 'agy';
export type KeyPatch = { note?: string; revoked?: boolean; providers?: KeyProvider[] };

/** 一把 Key 当前的运行情况 */
export interface KeyRuntime {
  active: number;
  queued: number;
  /** 这一轮已结束、只剩后台任务的会话 */
  background: number;
  /** 按对话类型分开的数量（网关 0.48.0 起） */
  byProvider?: Record<KeyProvider, { active: number; queued: number; background: number }>;
}

export interface GatewayStatusView {
  serverId: string;
  /** 管理端内置的网关版本 */
  bundledVersion: string;
  installed: boolean;
  active: boolean;
  /** 未装成系统服务、手动运行的旧实例 */
  legacy: boolean;
  cloudcli: boolean;
  version?: string;
  origin?: string;
  port?: number;
  needsUpdate: boolean;
  runtime?: { active: number; queued: number; limits: GatewayLimits; byProvider?: GatewayLoadByProvider; memoryWaiting?: number; perKey?: Record<string, KeyRuntime> };
  /** 网关证书（0.18.0 起由 Let's Encrypt 签发，自动续期） */
  tls?: { state: 'ok' | 'pending' | 'error'; notAfter?: string; error?: string };
  keys?: GatewayKeyView[];
  error?: string;
}

export interface CloudProjectView {
  projectId: string;
  path: string;
  displayName: string;
  sessions: number;
  owner: string | null;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
  costUsd: number;
  costCny: number;
}

/** Codex 的用量（网关 0.24.0 起）：ChatGPT 订阅不按 token 计费，费用恒为 0 */
export interface CodexUsageView {
  totals: UsageTotals;
  today: UsageTotals;
  byDay?: Array<UsageTotals & { date: string }>;
  byModel?: Array<UsageTotals & { model: string; priced: boolean }>;
  /** 没有价格的 Codex 模型（网关 0.26.0 起） */
  unpricedModels?: string[];
}

/** Antigravity 的用量（网关 0.35.0 起）：Gemini 模型按 Gemini API 价格、Claude 模型按 Claude API 价格折算（Gemini 从 0.36.0 起计价）；结构同 Codex */
export type AgyUsageView = CodexUsageView;

/** CloudCLI 网页账户（维护模块显示） */
export interface CloudLoginView {
  username: string | null;
  /** 服务器上存有明文的密码（部署时自动创建，或网关配置里的），实际登录验证过仍有效才有 */
  password?: string;
  /** 服务器上存的密码都已失效（网页上改过密码） */
  passwordChanged?: boolean;
}

export interface GatewayUsageView {
  rate: number;
  days: number;
  /** 网关第一次统计以前的对话记录还没完成时，进行到百分之几（0.50.0 起） */
  indexing?: number;
  /** 顶层与每把 Key 的 totals 等字段只含 Claude；Codex 在 codex 里，Antigravity 在 agy 里 */
  totals: UsageTotals;
  today: UsageTotals;
  /** byDay：网关 0.23.0 起每把 Key 都有逐日数据（按天从早到晚，含没有用量的日子） */
  keys: Array<{ id: string; note: string; revoked: boolean; usageResetAt?: number | null; /** 每种对话各自从什么时候算起（网关 0.52.0 起）；有这一项才能分别归零 */ usageResets?: Record<KeyProvider, number | null>; totals: UsageTotals; today: UsageTotals; byDay?: Array<UsageTotals & { date: string }>; codex?: CodexUsageView; agy?: AgyUsageView }>;
  byModel: Array<UsageTotals & { model: string; priced: boolean }>;
  unpricedModels: string[];
  codex?: CodexUsageView;
  agy?: AgyUsageView;
}

/** 部署端 inspect 的结果（与原 Safe Code 的 ServerInfo 相同） */
export interface ServerInfoView {
  osName: string;
  osVersion: string;
  architecture: string;
  memoryBytes: number;
  diskFreeBytes: number;
  cpuCount: number;
  isRoot: boolean;
  username: string;
  hostname: string;
  statuses: Record<string, boolean>;
  assignedIps: string[];
  timezone: string;
  systemLocale: string;
  ipPolicyHealthy: boolean;
  ipPolicy: { ingressIp: string; egressIp: string; lockIngress: boolean; lockEgress: boolean } | null;
  claudeVersion: string;
  rebootRequired: boolean;
  cloudReady: boolean;
  /** CloudCLI 里装的 Codex 版本（部署端 1.13 起） */
  codexVersion?: string;
  /** "检查并更新 GPT 模型"上次写入的模型、时间（毫秒）和当时的 Codex 版本 */
  codexModels?: string[];
  codexModelsAt?: number | null;
  codexModelsVersion?: string;
  /** 工作用户的 agy 版本、是否已用 Google 账号登录（部署端 2.1 起） */
  agyVersion?: string;
  agyLoggedIn?: boolean;
  /** SSH 防爆破：正在封禁和累计封禁的 IP 数；没装或没在运行时为 null（部署端 2.8 起） */
  sshGuard?: { banned: number; total: number } | null;
  desktopReady: boolean;
  activeJobs: Array<{ jobId: string; operation: string }>;
}

export interface JobView {
  op: string;
  running: boolean;
  lines: string[];
  startedAt: number;
  done?: boolean;
  error?: string;
}

export interface IpPolicyInput {
  ingressIp: string;
  egressIp: string;
  lockIngress: boolean;
  lockEgress: boolean;
}

export interface CloudCliCredentials {
  username: string;
  password: string;
}

/** 预加载脚本暴露给界面的接口（window.claudefans）。 */
export interface ManagerApi {
  appInfo(): Promise<AppInfo>;
  listServers(): Promise<ServerView[]>;
  addServer(input: NewServerInput): Promise<ServerView>;
  removeServer(id: string): Promise<void>;
  updateLogin(id: string, input: NewServerInput): Promise<void>;
  trustHostKey(id: string, fingerprint: string): Promise<void>;
  reconnect(id: string): Promise<void>;
  refresh(id: string, task: RefreshTask): Promise<void>;
  networkOnline(): void;
  onServers(listener: (servers: ServerView[]) => void): () => void;
  ops: {
    inspect(id: string): Promise<ServerInfoView>;
    job(id: string): Promise<JobView | undefined>;
    deploy(id: string, step: string, options?: Record<string, unknown>): Promise<void>;
    deployAll(id: string, steps: Array<{ step: string; options?: Record<string, unknown> }>): Promise<void>;
    changeAccount(id: string, options: { username?: string; password?: string; hostname?: string }): Promise<void>;
    rdp(id: string): Promise<void>;
    openCloud(id: string): Promise<string>;
    /** CloudCLI 网页账户；部署时自动创建且仍有效的，另带密码 */
    cloudLogin(id: string): Promise<CloudLoginView>;
    ipPolicy(id: string, policy: IpPolicyInput): Promise<void>;
    onJob(listener: (id: string, job: JobView) => void): () => void;
  };
  gateway: {
    status(id: string): Promise<GatewayStatusView>;
    install(id: string, cloudcli?: CloudCliCredentials): Promise<{ version: string; origin: string; log: string[] }>;
    issue(id: string, note: string, name: string): Promise<{ id: string; ticket: string }>;
    /** 返回改后的这把 Key */
    updateKey(id: string, keyId: string, patch: KeyPatch): Promise<GatewayKeyView>;
    deleteKey(id: string, keyId: string): Promise<unknown>;
    /** 这把 Key 的已用额度归零；provider：只归零这一种（网关 0.52.0 起，旧网关会忽略它、全部归零） */
    resetUsage(id: string, keyId: string, provider?: KeyProvider): Promise<unknown>;
    /** 把本机保存的完整 Key 复制到剪贴板 */
    copyKey(id: string, keyId: string): Promise<void>;
    projects(id: string): Promise<CloudProjectView[]>;
    assign(id: string, keyId: string, path: string): Promise<unknown>;
    unassign(id: string, keyId: string, path: string): Promise<unknown>;
    setLimits(id: string, limits: GatewayLimits): Promise<unknown>;
    usage(id: string, days: number): Promise<GatewayUsageView>;
  };
}
