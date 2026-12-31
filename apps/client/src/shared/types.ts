/** 客户端主进程与界面之间的数据结构。秘密（Key 本身）永不进入界面。 */

export type Frame = Record<string, unknown> & { kind?: string; sessionId?: string | null; seq?: number };

export interface SavedKey {
  id: string;
  name: string;
  origin: string;
  addedAt: number;
}

export type ConnStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface HostControlState {
  /** ready=服务器上的 Claude 可以通过 SSH 操作这台电脑 */
  state: 'ready' | 'preparing' | 'needs-install' | 'installing' | 'failed' | 'offline';
  message?: string;
  alias?: string;
}

export interface ConnState {
  status: ConnStatus;
  keyId: string | null;
  error?: string;
  attempts: number;
  /** 尚未得到网关确认的消息数 */
  outbox: number;
  host?: HostControlState;
}

export interface SessionSummary {
  id: string;
  summary?: string | null;
  title?: string | null;
  lastActivity?: string | null;
  /** 这段对话属于哪一家（新建时定下，之后不变）；没有即 Claude */
  provider?: string;
}

/** 对话的类型：Claude Code、Codex（网关 0.24.0 起）或 Antigravity（网关 0.35.0 起） */
export type Provider = 'claude' | 'codex' | 'agy';


export interface ProviderOption {
  id: Provider;
  label: string;
  /** 服务器上可以用（Codex 要装好并已登录） */
  ready: boolean;
  /** 不能用的原因 */
  reason?: string;
}

export interface Project {
  projectId: string;
  path: string;
  displayName: string;
  sessions?: SessionSummary[];
  sessionMeta?: { hasMore: boolean; total: number };
  /** 绑定的本机文件夹；未绑定不能发消息 */
  localFolder?: string | null;
}

export interface HistoryPage {
  messages: Frame[];
  total: number;
  hasMore: boolean;
  tokenUsage?: { used?: number; total?: number; inputTokens?: number; outputTokens?: number };
}

export interface ModelOption {
  value: string;
  label: string;
  description?: string;
  effort?: { default?: string; values?: Array<{ value: string }> };
}

export interface Me {
  keyId: string;
  note: string;
  limits: { total: number; perKey: number; codexTotal?: number; agyTotal?: number; queue: number };
  server: { active: number; queued: number };
  /** 整台服务器各类对话正在运行 / 排队的数量（网关 0.43.0 起） */
  byProvider?: Record<Provider, { active: number; queued: number }>;
  mine: { active: number; queued: number };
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

export interface UsageSummary {
  rate: number;
  days: number;
  /** 网关第一次统计以前的对话记录还没完成时，进行到百分之几（0.50.0 起） */
  indexing?: number;
  totals: UsageTotals;
  today: UsageTotals;
  last7: UsageTotals;
  byModel: Array<UsageTotals & { model: string; priced: boolean }>;
  byDay: Array<UsageTotals & { date: string }>;
  unpricedModels: string[];
  /** Codex 的用量（网关 0.24.0 起）：ChatGPT 订阅不按 token 计费，费用恒为 0。顶层各字段只含 Claude */
  codex?: Omit<UsageSummary, 'codex' | 'agy'>;
  /** Antigravity 的用量（网关 0.35.0 起）：Gemini 模型按 Gemini API 价格、Claude 模型按 Claude API 价格折算（Gemini 从 0.36.0 起计价） */
  agy?: Omit<UsageSummary, 'codex' | 'agy'>;
}

export type ReplyImage = { dataUrl: string; tag: string } | { same: true; tag: string } | { missing: string };

export interface Attachment {
  path: string;
  name: string;
  size: number;
  mimeType: string;
  kind: 'image' | 'file';
}

export interface QuotaView {
  state: 'available' | 'unavailable';
  fiveHourUsed?: number;
  sevenDayUsed?: number;
  fiveHourResetsAt?: number;
  sevenDayResetsAt?: number;
  reason?: string;
  at: number;
  /** 最近一次查询失败，数值是更早的采样 */
  stale?: boolean;
  /** 服务器上 Codex 的额度（网关 0.25.0 起；服务器上没有 Codex 时缺省） */
  codex?: CodexQuotaView;
  /** 服务器上 Antigravity 的额度（网关 0.35.0 起）：按模型分组，各有 5 小时与每周两个窗口 */
  agy?: AgyQuotaView;
}

export interface AgyQuotaGroup {
  /** 例如 Gemini、Claude and GPT */
  name: string;
  fiveHourUsed?: number;
  fiveHourResetsAt?: number;
  weeklyUsed?: number;
  weeklyResetsAt?: number;
}

export interface AgyQuotaView {
  state: 'available' | 'unavailable';
  groups?: AgyQuotaGroup[];
  reason?: string;
  at: number;
  stale?: boolean;
}

/** Codex 额度：主窗口通常 5 小时，次窗口通常 1 周，以窗口长度为准 */
export interface CodexQuotaView {
  state: 'available' | 'unavailable';
  primaryUsed?: number;
  primaryWindowMins?: number;
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  plan?: string;
  reason?: string;
  at: number;
  stale?: boolean;
}

export interface ScheduledMessage {
  id: string;
  sessionId: string;
  content: string;
  /** ISO 时间 */
  scheduledFor: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled' | string;
  failureReason?: string | null;
  createdAt?: string;
}

export interface RunningSession {
  sessionId: string;
  /** 所在项目（网关 0.21.0 起提供） */
  projectId?: string;
  /** true：这一轮已结束，只剩后台任务在跑 */
  background: boolean;
  /** true：消息还在排队，没开始运行（网关 0.43.0 起） */
  queued?: boolean;
  tasks: Array<{ taskId: string; taskType?: string; description?: string; workflowName?: string; startedAt?: number }>;
}

/** GET /v1/running 的回答：排队中的对话单独列（网关 0.43.0 起） */
export interface RunningReply {
  running: RunningSession[];
  queued?: Array<{ sessionId: string; projectId?: string }>;
}
export const runningList = (r: RunningReply): RunningSession[] => [...r.running, ...(r.queued ?? []).map((q) => ({ ...q, background: false, queued: true, tasks: [] }))];

export interface Interjection {
  id: string;
  text: string;
  /** Claude 在运行中看到这条插话的时间（毫秒） */
  deliveredAt: number;
}

export interface SearchResult {
  projectId: string;
  sessions: Array<{ sessionId: string; snippet?: string }>;
}

export interface AppSettings {
  /** 对话正文字号（px） */
  fontSize: number;
  /** 代码块字号（px） */
  codeFontSize: number;
  /** 输入框快捷键，形如 Enter、Ctrl+Enter、Shift+Enter */
  shortcuts: { send: string; newline: string };
  /** 窗口不在前台时，一轮对话结束弹系统通知 */
  notifyOnDone: boolean;
  /** 界面使用显卡加速（电脑端）。个别显卡驱动下会卡死或不刷新，关掉后重启生效 */
  hardwareAcceleration: boolean;
}

export interface SendOptions {
  model?: string;
  effort?: string;
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  images?: Array<Omit<Attachment, 'kind'>>;
  files?: Array<Omit<Attachment, 'kind'>>;
}

export interface PermissionAnswer {
  requestId: string;
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
}

export interface ClientApi {
  /** 运行在哪：电脑客户端（Electron）或手机客户端（安卓 WebView） */
  platform: 'desktop' | 'mobile';
  /** 安卓：后台运行是否已放行（不受电池优化限制）、请用户放行、打开本应用的系统设置。其他平台没有 */
  background?: { allowed(): boolean; request(): void; settings(): void };
  keys: {
    /** 当前（正在用的）Key */
    current(): Promise<SavedKey | null>;
    /** 保存的全部 Key（最多三把）与当前是哪把 */
    list(): Promise<{ keys: SavedKey[]; current: string | null }>;
    /** 保存一把 Key 并设为当前；已满三把时拒绝 */
    set(ticket: string, name?: string): Promise<SavedKey>;
    /** 切换到另一把已保存的 Key（断开当前的，连上它） */
    use(id: string): Promise<void>;
    /** 删除一把 Key，不传 ID 时删当前的 */
    remove(id?: string): Promise<void>;
  };
  conn: {
    connect(): Promise<void>;
    installHostControl(): Promise<void>;
    disconnect(): Promise<void>;
    state(): Promise<ConnState>;
    onState(listener: (state: ConnState) => void): () => void;
  };
  api: {
    me(): Promise<Me>;
    projects(): Promise<Project[]>;
    /** folder：电脑上必填（本机文件夹）；手机不传 */
    createProject(name: string, folder?: string): Promise<Project>;
    setFolder(projectId: string, folder: string): Promise<Project>;
    renameProject(projectId: string, displayName: string): Promise<void>;
    deleteProject(projectId: string): Promise<void>;
    usage(days: number): Promise<UsageSummary>;
    quota(refresh?: boolean): Promise<QuotaView>;
    /** 手动查询一次最新额度（网关查完推给所有在线客户端） */
    refreshQuota(): Promise<QuotaView>;
    /**
     * 选择本机文件并上传；返回上传结果（取消时为空数组）。
     * onUpload：手机版选好文件、开始上传时调用（选择过程中不算上传）；电脑版不调用。
     * 手机版部分文件失败时抛出的错误带 attachments（已上传成功的附件）。
     */
    pickAndUpload(onUpload?: (count: number) => void): Promise<Attachment[]>;
    uploadBytes(name: string, type: string, data: Uint8Array): Promise<Attachment>;
    /** 聊天记录里图片的缩略图（data URL）；图片已清理或网关太旧时为 null */
    assetImage(path: string): Promise<string | null>;
    /**
     * AI 回复里用服务器路径写的图片。known 是已有那一份的标记，没变时只返回 same；
     * 看不了时返回 missing（给用户看的原因）；网络问题抛错，可以重试。
     */
    replyImage(sessionId: string, path: string, known?: string): Promise<ReplyImage>;
    /** 用手机相机拍一张照片并上传（只有手机版提供）；取消时返回空数组 */
    capturePhoto?(onUpload?: (count: number) => void): Promise<Array<Attachment & { preview?: string }>>;
    /** 手机：从相册选图片（压缩后上传，带本地预览） */
    pickImages?(onUpload?: (count: number) => void): Promise<Array<Attachment & { preview?: string }>>;
    pickFolder(): Promise<string | null>;
    sessions(projectId: string, offset?: number): Promise<{ sessions: SessionSummary[]; hasMore?: boolean; total?: number }>;
    /** provider：Claude Code（默认）、Codex 或 Antigravity，新建后不能再改 */
    createSession(projectId: string, provider?: Provider): Promise<{ sessionId: string }>;
    /** 新建对话时可选的类型（旧网关只有 Claude） */
    providers(): Promise<ProviderOption[]>;
    /** 这段对话的类型（列表里没有这段对话时用） */
    sessionProvider(sessionId: string): Promise<Provider>;
    /** 分页读取：offset=0 是最新的 limit 条，offset 越大越早 */
    history(sessionId: string, page?: { limit?: number; offset?: number }): Promise<HistoryPage>;
    renameSession(sessionId: string, summary: string): Promise<void>;
    archiveSession(sessionId: string): Promise<void>;
    models(provider?: Provider): Promise<ModelOption[]>;
    /** 按内容搜索本 Key 的对话（CloudCLI 全文搜索） */
    search(q: string): Promise<SearchResult[]>;
    /** 这个对话里已送达的插话（不在 CloudCLI 对话记录里，由网关记录） */
    interjections(sessionId: string): Promise<Interjection[]>;
    /** 这把 Key 正在运行的对话及其后台任务 */
    running(): Promise<RunningSession[]>;
    /** 定时消息（CloudCLI 的定时发送）；不传 sessionId 时列出这把 Key 全部待发送的 */
    scheduled(sessionId?: string): Promise<ScheduledMessage[]>;
    schedule(sessionId: string, content: string, scheduledFor: string, options: SendOptions): Promise<ScheduledMessage>;
    /** 取消待发送的，或清除发送失败的提示 */
    cancelScheduled(sessionId: string, id: string): Promise<void>;
  };
  settings: {
    get(): Promise<AppSettings>;
    set(patch: Partial<AppSettings>): Promise<AppSettings>;
  };
  app: {
    /** 隐藏到托盘；没有托盘图标时返回 false */
    hideToTray(): Promise<boolean>;
    /** 点击完成通知时，主进程请界面打开对应对话 */
    onOpenSession(listener: (sessionId: string) => void): () => void;
    /** 把对话标题告诉主进程，用于完成通知 */
    setTitles(list: Array<[string, string]>): void;
    writeRichClipboard(data: { text: string; html: string }): Promise<void>;
    /** 在资源管理器里显示诊断记录（仅电脑端） */
    openDiagnostics?(): Promise<void>;
    /** 重启客户端（仅电脑端，改显卡加速后用） */
    relaunch?(): Promise<void>;
  };
  chat: {
    watch(sessionId: string): void;
    unwatch(sessionId: string): void;
    send(sessionId: string, content: string, options: SendOptions): Promise<string>;
    abort(sessionId: string): void;
    /** 停止一个后台任务（这一轮结束后仍在运行的后台命令、子代理、工作流） */
    stopTask(sessionId: string, taskId: string): void;
    /** 立即发送：先停下这个对话正在做的事（这一轮和后台任务），再发这条消息 */
    sendNow(sessionId: string, content: string, options: SendOptions): Promise<string>;
    /** 运行中补充信息（插话），返回消息 ID */
    interject(sessionId: string, content: string): Promise<string>;
    answer(answer: PermissionAnswer): void;
    onFrame(listener: (frame: Frame) => void): () => void;
  };
}

/** 向网关要 AI 回复里的一张图片（电脑、手机共用）。看不了时说明原因，网络问题照样抛错。 */
export async function fetchReplyImage(get: (path: string) => Promise<unknown>, sessionId: string, path: string, known?: string): Promise<ReplyImage> {
  try {
    const r = (await get(`/v1/sessions/${encodeURIComponent(sessionId)}/image?path=${encodeURIComponent(path)}${known ? `&known=${encodeURIComponent(known)}` : ''}`)) as { dataUrl?: unknown; same?: unknown; tag?: unknown };
    const tag = String(r?.tag ?? '');
    if (r?.same === true) return { same: true, tag };
    if (typeof r?.dataUrl === 'string' && r.dataUrl.startsWith('data:image/')) return { dataUrl: r.dataUrl, tag };
    return { missing: '图片打不开' };
  } catch (e) {
    const { status, message } = e as { status?: number; message?: string };
    if (status !== 404 && status !== 413) throw e;
    // 0.49.0 之前的网关没有这个接口
    return { missing: message === '接口不存在' ? '更新服务器的网关后才能显示' : (message ?? '图片已不在服务器上') };
  }
}
