import { readFileSync, unlinkSync, chmodSync, existsSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, resolve as resolvePath } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { Admission, poolOf, type MemoryUse, type Pool } from './admission.js';
import { BIG_TRANSCRIPT_BYTES, BigHistory, sizeOf, type HistoryPage } from './bighistory.js';
import { systemMemory } from './memory.js';
import { applyClaudeDefaults } from './claudedefaults.js';
import { ArchiveCleanup } from './archivecleanup.js';
import { CodexCleanup, deleteCodexThread } from './codexcleanup.js';
import { CpuTamer } from './cputame.js';
import { MemoryGuard } from './memguard.js';
import { ScriptFinder } from './procs.js';
import { ChatHub, FORBIDDEN_OPTIONS } from './chat.js';
import { hostGuidance, serverGuidance, stripGuidance } from './hostssh.js';
import { Interjections } from './interject.js';
import { StopGuard } from './stopguard.js';
import { CloudCli, UpstreamError } from './cloudcli.js';
import { HostSsh } from './hostssh.js';
import { Tunnels } from './tunnel.js';
import { CodexUsageIndex, encodeProjectDir, UsageIndex, summarize, type UsageRecord } from './usage.js';
import { QuotaProbe, readCodexQuota, type QuotaView } from './quota.js';
import { codexLauncher } from './codex-rpc.js';
import { Ownership, NotFound, type CloudProject } from './ownership.js';
import { AgyRuntime, type AgyOptions } from './agy.js';
import { GatewayState, USD_CNY, PROVIDERS, digestOf, providerDenied, providersOf, usageStart, validFolder, type KeyRecord } from './state.js';

import { adminSocketPath, Certificates, RETRY_MS, type TlsStatus } from './cert.js';
import type { AcmeOptions, IssuedCert } from './acme.js';
import { WEB_ASSETS } from './webassets.generated.js';
import { gunzipSync, gzip } from 'node:zlib';
import { GATEWAY_VERSION } from './version.js';
import { UploadStore } from './uploads.js';
import { ReplyImages } from './replyimages.js';
import { HISTORY_IMAGE_PREFIX, HistoryImages, imageDigest, parseImageDataUrl } from './historyimages.js';

export { GATEWAY_VERSION };

export interface GatewayConfig {
  listen: { host: string; port: number };
  stateDir: string;
  workRoot: string;
  cloudcli: { baseUrl: string; username: string; password: string };
  /** 客户端访问网关用的公网地址，例如 https://203.0.113.10；签发 Key 时写入凭证，证书也按其中的 IP 申请 */
  publicOrigin?: string;
  /**
   * 证书来源：acme（默认）＝ 向 Let's Encrypt 为公网 IP 申请并自动续期，需要 80 端口应答验证；
   * static ＝ 直接用状态目录里的 cert.pem / key.pem（仅测试）。
   */
  tls?: 'acme' | 'static';
  /** 80 端口：Let's Encrypt 验证 + 其余请求跳转到 https。默认 80 */
  httpPort?: number;
  /** ACME 目录地址（默认 Let's Encrypt 正式环境） */
  acmeDirectory?: string;
  /** 仅测试：替代向 Let's Encrypt 申请证书的过程 */
  acmeObtain?: (opts: AcmeOptions) => Promise<IssuedCert>;
  /** 本机远程控制的 SSH 配置目录，默认 ~/.ssh/claudefans-hosts */
  sshDir?: string;
  /** Claude Code 对话记录目录，默认 ~/.claude/projects（用于用量统计） */
  claudeProjectsDir?: string;
  /** Codex 对话多少天没用就自动删除，默认 30；0 = 不删 */
  codexKeepDays?: number;
  /** 用户删除（归档）的项目和对话过多少天彻底删除，默认 3；0 = 不删 */
  archiveKeepDays?: number;
  /** AI 跑的单个脚本最多用整机内存的百分之几，超过就结束它；默认 50，0 为不限制 */
  scriptMemoryPercent?: number;
  /** 仅测试用：AI 回复里的图片从哪里读 */
  replyImages?: { home?: string; root?: string; cloudRoot?: () => string | undefined };
  /** 仅测试：Claude 对话记录到多大就由网关自己读（默认 128 MB） */
  bigTranscriptBytes?: number;
  /** 仅测试：替代读取整机内存占用 */
  memory?: () => MemoryUse | undefined;
  /** 客户端全部掉线多久后停止该 Key 的任务（毫秒），默认 45 秒 */
  offlineStopMs?: number;
  /** Claude Code 用户设置文件（登记插话钩子），默认 ~/.claude/settings.json */
  claudeSettingsPath?: string;
  /** Claude Code 会话登记目录（停止兜底找进程），默认 ~/.claude/sessions */
  claudeSessionsDir?: string;
  /** Codex 的配置目录（登记插话钩子），默认 ~/.codex */
  codexHome?: string;
  /** Codex 对话记录目录（用量统计），默认 <codexHome>/sessions */
  codexSessionsDir?: string;
  /** Codex 程序（登记钩子时用来确认信任）：可执行文件或 codex.js；默认用 CloudCLI 自带的，false 表示不登记 */
  codexBin?: string | false;
  /** 停止兜底各步骤的时间点（毫秒），测试时缩短 */
  stopSteps?: number[];
  /** 停止单个后台任务后的复查时间（测试时缩短） */
  taskStopSteps?: number[];
  /** CloudCLI 存放附件的目录（到期清理只删这里的文件），默认 ~/.cloudcli/assets */
  assetsDir?: string;
  /** iPhone 网页版的文件（测试时注入；默认用打包时嵌入的） */
  webAssets?: Record<string, { type: string; gz: string }>;
  /** Antigravity（agy）：可执行文件位置等，默认自动查找 ~/.local/bin/agy；测试时注入假的 agy */
  agy?: Partial<Pick<AgyOptions, 'bin' | 'launcher' | 'cli' | 'cancelGraceMs' | 'idleMs' | 'tokenPath'>>;
}

type RuntimeCount = { active: number; queued: number; background: number };
type KeyRuntime = RuntimeCount & { byProvider: Record<Pool, RuntimeCount> };

type SessionItem = { id: string; lastActivity?: string | null };
/** 合并后的对话列表按最近活动排序（CloudCLI 的列表本身就是这个顺序） */
const byActivity = (a: SessionItem, b: SessionItem) => (Date.parse(String(b.lastActivity ?? '')) || 0) - (Date.parse(String(a.lastActivity ?? '')) || 0);

/**
 * JSON 响应。较大的（对话记录一页常有几百 KB）在客户端接受 gzip 时压缩，经跨境线路传输时快得多；
 * 压缩在线程池里做，不卡住网关。旧版电脑客户端不带 accept-encoding，照旧收到原文。
 */
const json = (res: ServerResponse, status: number, body: unknown) => {
  const text = Buffer.from(JSON.stringify(body));
  const headers: Record<string, string | number> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding' };
  if (text.length < 2048 || !/\bgzip\b/.test(String(res.req?.headers['accept-encoding'] ?? ''))) {
    res.writeHead(status, { ...headers, 'content-length': text.length });
    return void res.end(text);
  }
  gzip(text, { level: 5 }, (error, packed) => {
    if (res.headersSent || res.destroyed) return;
    if (error) {
      res.writeHead(status, { ...headers, 'content-length': text.length });
      return void res.end(text);
    }
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': packed.length });
    res.end(packed);
  });
};

/** 对话记录里工具调用的参数和输出，界面最多显示前 4000 字（util.ts 的 shortJson）：超出的部分不必传给客户端 */
const CLIP = 3_970;
/** 这几个工具的参数由界面完整显示（问答、待办清单、计划），不截 */
const SHOWN_IN_FULL = new Set(['AskUserQuestion', 'TodoWrite', 'ExitPlanMode']);
function clipStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > CLIP ? `${value.slice(0, CLIP)}\n…（共 ${value.length} 字，已截断）` : value;
  if (depth > 8 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, depth + 1)]));
}
/** 用户消息只留原话：去掉网关附加的说明。整条都是说明又没有附件时原样保留，免得剩个空气泡 */
export function ownWords(m: Record<string, unknown>): Record<string, unknown> {
  if (!m || typeof m !== 'object' || m.kind !== 'text' || m.role !== 'user' || typeof m.content !== 'string') return m;
  const content = stripGuidance(m.content);
  if (content === m.content || (!content.trim() && !['images', 'files', 'attachments'].some((k) => Array.isArray(m[k]) && (m[k] as unknown[]).length))) return m;
  return { ...m, content };
}
/** 一页对话记录：用户消息只留原话，截短工具的大段输出（命令输出、读到的文件、截图的 Base64……），只发界面会显示的部分 */
export function slimHistory(page: unknown, image?: ImageRef): unknown {
  const messages = (page as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return page;
  return {
    ...(page as object),
    messages: messages.map((raw: Record<string, unknown>) => {
      const m = ownWords(raw);
      if (m && typeof m === 'object' && image && Array.isArray(m.images)) return { ...m, images: m.images.map((a: unknown) => imageByPath(a, image)) };
      if (!m || typeof m !== 'object' || (m.kind !== 'tool_use' && m.kind !== 'tool_result')) return m;
      const out = { ...m };
      if (out.toolResult !== undefined) out.toolResult = clipStrings(out.toolResult);
      if (m.kind === 'tool_result' && out.content !== undefined) out.content = clipStrings(out.content);
      if (out.toolInput !== undefined && !SHOWN_IN_FULL.has(String(m.toolName))) out.toolInput = clipStrings(out.toolInput);
      return out;
    }),
  };
}
/** 把对话记录里的一张 Base64 图片换成路径（找不到合适的路径返回 undefined） */
export type ImageRef = (type: string, base64: string) => { path: string; name?: string } | undefined;
/** 用户消息里的图片：Base64 换成路径（客户端按路径取一次并缓存），其余原样 */
function imageByPath(a: unknown, image: ImageRef): unknown {
  const data = (a as { data?: unknown } | null)?.data;
  if (typeof data !== 'string') return a;
  const parsed = parseImageDataUrl(data);
  const ref = parsed && image(parsed.type, parsed.base64);
  if (!ref) return a;
  const { data: _drop, ...rest } = a as Record<string, unknown>;
  return { name: ref.name ?? '图片', ...rest, path: ref.path };
}
/** 查用量时最多等新内容读这么久 */
const USAGE_WAIT_MS = 4_000;

/**
 * Claude 会话的上下文上限换成自动压缩窗口：CloudCLI 报的是模型窗口（Opus 是 100 万），
 * 而 ~/.claude/settings.json 的 autoCompactWindow（默认 300k，见 claudedefaults.ts）到了就会压缩，客户端圆环应以它为满。Codex 会话不动。
 */
export function capContextWindow(page: unknown, window: number | undefined): unknown {
  const p = page as { messages?: Array<{ provider?: unknown }>; tokenUsage?: { total?: unknown } } | undefined;
  if (!window || !p?.tokenUsage || typeof p.tokenUsage.total !== 'number' || p.tokenUsage.total <= window) return page;
  if (!Array.isArray(p.messages) || !p.messages.some((m) => m?.provider === 'claude') || p.messages.some((m) => m?.provider === 'codex')) return page;
  return { ...p, tokenUsage: { ...p.tokenUsage, total: window } };
}
/** 搜索结果里第一处命中的上下文片段（最多 160 字）。 */
const firstSnippet = (session: { matches?: unknown }): string | undefined => {
  const m = Array.isArray(session.matches) ? (session.matches[0] as { snippet?: unknown } | undefined) : undefined;
  return typeof m?.snippet === 'string' ? m.snippet.slice(0, 160) : undefined;
};
interface ScheduledMessage {
  id: string;
  sessionId: string;
  content: string;
  options?: Record<string, unknown>;
  scheduledFor: string;
  status: string;
  failureReason?: string | null;
  createdAt?: string;
}

/** 给客户端看的定时消息：去掉网关附加的本机远程控制说明。 */
const stripScheduled = (m: ScheduledMessage) => ({
  id: m.id,
  sessionId: m.sessionId,
  content: stripGuidance(String(m.content ?? '')),
  scheduledFor: m.scheduledFor,
  status: m.status,
  failureReason: m.failureReason ?? null,
  createdAt: m.createdAt,
});
/** 还没人手动查过额度时给客户端的回复 */
const NO_QUOTA: QuotaView = { state: 'unavailable', reason: '额度还没有查询过：点右边的按钮（或管理端的"刷新额度"）后，这里会显示最新数值', at: 0 };
const fail = (res: ServerResponse, status: number, code: string, message: string) => json(res, status, { error: { code, message } });
/** 可作缩略图返回的图片类型（与上传时按图片处理的类型一致） */
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

async function readBody(req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new UpstreamError(413, '请求体过大', 'BODY_TOO_LARGE');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    /* fallthrough */
  }
  throw new UpstreamError(400, '请求体须为 JSON 对象', 'INVALID_JSON');
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? '';
  let token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  // 浏览器（iPhone 网页版）的 WebSocket 不能加请求头：Key 放在子协议里，形如 "smartrouter, key.<秘密>"
  if (!token) {
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    token = offered.find((p) => p.startsWith('key.'))?.slice(4) ?? '';
  }
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

/**
 * 没带 Key 的探测一律得到普通网站式的 404：不暴露接口、错误代码或产品名称。
 * （带了格式正确但无效的 Key 仍回 401，客户端据此提示"Key 无效或已撤销"。）
 */
const NOT_FOUND_HTML = '<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>The requested URL was not found on this server.</p></body></html>';
function notFound(res: ServerResponse) {
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(NOT_FOUND_HTML), 'cache-control': 'no-store' });
  res.end(NOT_FOUND_HTML);
}
const hasBearer = (req: IncomingMessage) => /^Bearer\s/.test(req.headers.authorization ?? '') || /(^|,)\s*key\./.test(String(req.headers['sec-websocket-protocol'] ?? ''));

/** 网页版的安全响应头：只允许本站脚本、只连回本站。 */
function webHeaders(host: string, type: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': type,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
  if (type.startsWith('text/html')) {
    headers['content-security-policy'] =
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  }
  return headers;
}

export class Gateway {
  readonly state: GatewayState;
  readonly cloud: CloudCli;
  readonly ownership: Ownership;
  readonly admission: Admission;
  readonly hub: ChatHub;
  readonly hostSsh: HostSsh;
  readonly tunnels: Tunnels;
  readonly usage: UsageIndex;
  readonly codexUsage: CodexUsageIndex;
  /** Antigravity 对话：网关直接驱动 agy acp */
  readonly agy: AgyRuntime;
  /** 额度：只在管理端手动刷新时查询，查到新数值就推送给所有在线客户端 */
  readonly quota: QuotaProbe;
  private compactWindowCache: { at: number; value: number | undefined } | undefined;
  /** CloudCLI 会话 ID → Codex 对话 ID（对话建立后不变） */
  private readonly codexThreads = new Map<string, string>();
  readonly uploads: UploadStore;
  private readonly historyImages: HistoryImages;
  private readonly replyImages: ReplyImages;
  private readonly bigHistory = new BigHistory();
  readonly interjections: Interjections;
  readonly stopGuard: StopGuard;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private sweepTimer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private archiveTimer: NodeJS.Timeout | undefined;
  archives: ArchiveCleanup | undefined;
  private memoryTimer: NodeJS.Timeout | undefined;
  private renewTimer: NodeJS.Timeout | undefined;
  private admin: NetServer | undefined;
  /** 实际监听端口（配置为 0 时由系统分配） */
  port = 0;
  /** 80 端口实际监听的端口（测试时为系统分配） */
  httpPort = 0;
  private server: ReturnType<typeof createHttpsServer> | undefined;
  private plainServer: ReturnType<typeof createHttpServer> | undefined;
  /** Let's Encrypt 证书（tls 为 static 时没有） */
  readonly certs: Certificates | undefined;

  /**
   * Codex 会话的上下文圆环：CloudCLI 把整段对话累计的 token 数当成"已用上下文"（长对话会显示成几千 %），
   * 换成对话记录里最近一次请求的实际占用。找不到记录文件时原样返回。
   */
  async codexContext(sessionId: string, page: unknown): Promise<unknown> {
    const p = page as { messages?: Array<{ provider?: unknown }>; tokenUsage?: Record<string, unknown> } | undefined;
    if (!p?.tokenUsage || !Array.isArray(p.messages) || !p.messages.some((m) => m?.provider === 'codex')) return page;
    try {
      let threadId = this.codexThreads.get(sessionId);
      if (!threadId) {
        const id = (await this.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
        if (typeof id !== 'string' || !id) return page;
        if (this.codexThreads.size > 5000) this.codexThreads.clear();
        this.codexThreads.set(sessionId, (threadId = id));
      }
      const ctx = await this.codexUsage.context(threadId);
      if (!ctx) return page;
      return { ...p, tokenUsage: { ...p.tokenUsage, used: ctx.used, ...(ctx.total > 0 ? { total: ctx.total } : {}) } };
    } catch {
      return page;
    }
  }

  /**
   * 超大 Claude 对话的一页记录：网关自己从文件末尾读（见 bighistory.ts）。不是超大对话返回 undefined，照常交给 CloudCLI。
   * 确认是超大对话后读不了就报错，不再转给 CloudCLI：它会把整个文件读进内存，可能崩掉、中断所有人的任务。
   */
  private async bigPage(sessionId: string, limit: number, offset: number): Promise<HistoryPage | undefined> {
    if ((await this.ownership.sessionProvider(sessionId)) !== 'claude') return undefined;
    const project = await this.ownership.sessionPath(sessionId);
    if (!project) return undefined;
    const min = this.config.bigTranscriptBytes ?? BIG_TRANSCRIPT_BYTES;
    const dir = join(this.config.claudeProjectsDir ?? join(homedir(), '.claude', 'projects'), encodeProjectDir(project));
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.jsonl'));
    const big = (await Promise.all(names.map(async (n) => ((await sizeOf(join(dir, n))) >= min ? n : '')))).filter(Boolean);
    if (!big.length) return undefined; // 绝大多数项目到这里为止，不多问 CloudCLI
    // 每次都问：续聊、改消息后对应的记录文件可能换成新的
    const providerSessionId = (await this.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
    if (!providerSessionId || !big.includes(`${providerSessionId}.jsonl`)) return undefined;
    try {
      // Opus、Sonnet 的上下文是 100 万，Haiku 是 20 万；到自动压缩的长度就会压缩，以小的为准
      const contextWindow = (model: string | undefined) => Math.min(/haiku/i.test(model ?? '') ? 200_000 : 1_000_000, this.compactWindow() ?? Infinity);
      return await this.bigHistory.page(join(dir, `${providerSessionId}.jsonl`), { sessionId, providerSessionId }, limit, offset, contextWindow);
    } catch (error) {
      log(`读取超大对话记录失败：${(error as Error).message}`);
      throw new UpstreamError(503, '这段对话的记录很大，这次没有读出来，请稍后重试', 'HISTORY_UNAVAILABLE');
    }
  }

  /** Claude Code 用户设置里的 autoCompactWindow（没有设置时为空），缓存 30 秒 */
  compactWindow(): number | undefined {
    if (this.compactWindowCache && Date.now() - this.compactWindowCache.at < 30_000) return this.compactWindowCache.value;
    let value: number | undefined;
    try {
      const settings = JSON.parse(readFileSync(this.config.claudeSettingsPath ?? join(homedir(), '.claude', 'settings.json'), 'utf8')) as { autoCompactWindow?: unknown };
      if (typeof settings.autoCompactWindow === 'number' && settings.autoCompactWindow > 0) value = settings.autoCompactWindow;
    } catch {
      /* 没有设置文件或无法解析 */
    }
    this.compactWindowCache = { at: Date.now(), value };
    return value;
  }

  constructor(readonly config: GatewayConfig) {
    this.state = new GatewayState(config.stateDir);
    this.quota = new QuotaProbe({
      onUpdate: (view) => this.hub?.broadcast({ kind: 'cf_quota', quota: view }),
      workdir: join(config.stateDir, 'usage-probe'),
      after: () => this.removeProbeProjects(join(config.stateDir, 'usage-probe')),
      codex: async () => {
        const launcher = codexLauncher(config.codexBin);
        return launcher ? readCodexQuota(launcher, config.codexHome ?? join(homedir(), '.codex'), config.codexHome !== undefined) : undefined;
      },
      agy: () => this.agy.quota(),
    });
    this.agy = new AgyRuntime({ stateDir: config.stateDir, ...config.agy, emit: (sessionId, keyId, frame) => this.hub?.agyFrame(sessionId, keyId, frame), log });
    if ((config.tls ?? 'acme') === 'acme') {
      if (!config.publicOrigin) throw new Error('配置缺少 publicOrigin，无法申请证书');
      this.certs = new Certificates(config.stateDir, new URL(config.publicOrigin).hostname, { directory: config.acmeDirectory, log, obtain: config.acmeObtain });
    }
    this.uploads = new UploadStore(config.stateDir, config.assetsDir ? [config.assetsDir] : undefined);
    this.historyImages = new HistoryImages(join(config.stateDir, 'history-images'));
    this.replyImages = new ReplyImages({ stateDir: config.stateDir, workRoot: config.workRoot, copies: this.historyImages, ...config.replyImages });
    this.cloud = new CloudCli(config.cloudcli);
    this.ownership = new Ownership(this.cloud, this.state, config.workRoot, (sessionId) => {
      const s = this.agy.get(sessionId);
      return s ? { path: s.projectPath, provider: 'agy' } : undefined;
    });
    this.admission = new Admission(() => this.state.limits, config.memory ?? systemMemory);
    this.hostSsh = new HostSsh(config.sshDir);
    this.usage = new UsageIndex(config.claudeProjectsDir, join(config.stateDir, 'usage', 'claude.jsonl'), log);
    this.codexUsage = new CodexUsageIndex(config.codexSessionsDir ?? join(config.codexHome ?? join(homedir(), '.codex'), 'sessions'), join(config.stateDir, 'usage', 'codex.jsonl'), log);
    this.tunnels = new Tunnels((keyId) => this.hub.hostPeer(keyId), log);
    this.interjections = new Interjections({
      cloud: this.cloud,
      stateDir: config.stateDir,
      settingsPath: config.claudeSettingsPath,
      codexHome: config.codexHome,
      codexBin: config.codexBin,
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      // 这一轮已结束：请一个在线客户端用该会话上次的选项把插话作为下一条消息发出
      fallback: (keyId, frame) => this.hub.fallbackInterject(keyId, String(frame.sessionId), { ...frame, options: this.hub.lastOptions.get(String(frame.sessionId)) ?? null }),
      log,
    });
    this.stopGuard = new StopGuard({
      cloud: this.cloud,
      dispatch: (frame) => this.hub.dispatchViaGateway(frame),
      notify: (keyId, frame) => this.hub.notifyAll(keyId, frame),
      log,
      sessionsDir: config.claudeSessionsDir,
      steps: config.stopSteps,
    });
    this.hub = new ChatHub({ cloud: this.cloud, ownership: this.ownership, admission: this.admission, state: this.state, hostSsh: this.hostSsh, tunnels: this.tunnels, uploads: this.uploads, log, offlineStopMs: config.offlineStopMs, interjections: this.interjections, stopGuard: this.stopGuard, busy: (sessionId) => this.busy(sessionId), quota: () => this.quota.peek(), taskStopSteps: config.taskStopSteps, agy: this.agy });
  }

  authenticate(req: IncomingMessage): KeyRecord | null {
    const secret = bearer(req);
    return secret ? (this.state.byDigest(digestOf(secret)) ?? null) : null;
  }

  /** 每 4 秒用 CloudCLI 的运行列表校正名额，并把网页端发起的运行也计入。 */
  /** 最近一次看到的、这一轮已结束但后台任务仍在运行的会话 */
  private backgroundSessions = new Set<string>();

  /** 会话是否还在工作：网关发起的一轮在跑，或这一轮结束后后台任务还在跑（插话据此决定是否送达）。 */
  busy(sessionId: string): boolean {
    return this.admission.isActive(sessionId) || this.backgroundSessions.has(sessionId) || this.agy.isRunning(sessionId);
  }

  /** 只剩后台任务的会话 → 所属 Key（管理端据此显示每把 Key 的后台任务数） */
  private backgroundOwners = new Map<string, { keyId: string; provider: Pool }>();

  /** 把刚写的对话记录统计进来；最多等几秒，没读完就先给已经读到的 */
  private async refreshUsage(): Promise<void> {
    await Promise.all([this.usage.refresh(USAGE_WAIT_MS), this.codexUsage.refresh(USAGE_WAIT_MS)]);
  }

  /** 第一次统计（装上 0.50.0 后要把以前的对话记录读一遍）还没完成时，读到了百分之几；这时的用量偏少 */
  private usageIndexing(): { indexing?: number } {
    const progress = [this.usage.progress, this.codexUsage.progress].filter((p) => p !== undefined);
    return progress.length ? { indexing: Math.min(...progress) } : {};
  }

  /** 这把 Key 计入用量的记录（Claude、Codex 或 Antigravity）：只算已用额度归零之后的 */
  keyUsage(key: KeyRecord, provider: 'claude' | 'codex' | 'agy' = 'claude'): UsageRecord[] {
    const records = (provider === 'codex' ? this.codexUsage : provider === 'agy' ? this.agy : this.usage).records(key.projects);
    const start = usageStart(key, provider);
    return start ? records.filter((r) => r.ts >= start) : records;
  }

  /** 每把 Key 当前运行中、排队、只剩后台任务的会话数；byProvider（0.48.0 起）按对话类型分开 */
  perKeyRuntime(): Record<string, KeyRuntime> {
    const none = () => ({ active: 0, queued: 0, background: 0 });
    const out: Record<string, KeyRuntime> = {};
    const of = (keyId: string) => (out[keyId] ??= { ...none(), byProvider: { claude: none(), codex: none(), agy: none() } });
    for (const [id, pools] of Object.entries(this.admission.perKeyByProvider())) {
      const r = of(id);
      for (const pool of Object.keys(pools) as Pool[]) {
        r.active += pools[pool].active;
        r.queued += pools[pool].queued;
        Object.assign(r.byProvider[pool], pools[pool]);
      }
    }
    for (const { keyId, provider } of this.backgroundOwners.values()) {
      const r = of(keyId);
      r.background++;
      r.byProvider[provider].background++;
    }
    return out;
  }

  /** 这把 Key 的项目或对话列表有变化：告诉它在线的全部设备，电脑和手机的列表保持一致 */
  private listChanged(keyId: string, extra: { removedProject?: string; removedSession?: string } = {}) {
    this.ownership.invalidate();
    this.hub.notifyAll(keyId, { kind: 'cf_projects_changed', ...extra });
  }

  /**
   * 删掉查询额度在 CloudCLI 里留下的项目（经 CloudCLI 的删除接口：数据库记录与对话记录一并删除）。
   * match 为查询目录路径，或判断路径的函数。CloudCLI 要等文件变化约 2 秒后才登记，所以先等一会儿。
   */
  async removeProbeProjects(match: string | ((path: string) => boolean), waitMs = match instanceof Function ? 0 : 3_000): Promise<number> {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    const hit = typeof match === 'string' ? (path: string) => resolvePath(path) === resolvePath(match) : match;
    this.ownership.invalidate();
    const targets = (await this.ownership.allProjects(0)).filter((p) => hit(p.path) && !this.state.ownerOfProject(p.path));
    let removed = 0;
    for (const p of targets) {
      try {
        await this.cloud.request('DELETE', `/api/projects/${encodeURIComponent(p.projectId)}?force=true`);
        removed++;
      } catch (error) {
        log('删除额度查询留下的项目失败：' + (error as Error).message);
      }
    }
    this.ownership.invalidate();
    if (typeof match === 'string') {
      // 对话记录删掉后只剩空目录，一并移除
      try {
        rmdirSync(join(this.config.claudeProjectsDir ?? join(homedir(), '.claude', 'projects'), resolvePath(match).replace(/[^A-Za-z0-9]/g, '-')));
      } catch {
        /* 不存在或不是空目录 */
      }
    }
    return removed;
  }

  /** 立即校正一次（测试用；平时每 4 秒自动进行）。 */
  reconcileNow(): Promise<void> {
    return this.reconcile();
  }

  private async reconcile() {
    try {
      const running = await this.cloud.data<{ sessions: Array<{ sessionId: string; provider?: string; background?: boolean }> }>('GET', '/api/providers/sessions/running');
      this.backgroundSessions = new Set(running.sessions.filter((s) => s.background === true).map((s) => s.sessionId));
      const owners = new Map<string, { keyId: string; provider: Pool }>();
      for (const s of running.sessions) {
        if (s.background !== true) continue;
        const path = await this.ownership.sessionPath(s.sessionId);
        const owner = path ? this.state.ownerOfProject(path) : undefined;
        if (owner) owners.set(s.sessionId, { keyId: owner.id, provider: poolOf(s.provider) });
      }
      this.backgroundOwners = owners;
      // 只剩后台任务的会话不占并发名额（Claude 并没有在生成）
      const live = running.sessions.filter((s) => s.background !== true);
      const ids = new Set(live.map((s) => s.sessionId));
      // Antigravity 对话不在 CloudCLI 的运行列表里：以网关自己的为准
      for (const r of this.agy.running()) {
        ids.add(r.sessionId);
        this.admission.markRunning(r.sessionId, r.keyId, 'agy');
      }
      for (const s of live) {
        const path = await this.ownership.sessionPath(s.sessionId);
        const owner = path ? this.state.ownerOfProject(path) : undefined;
        if (owner) this.admission.markRunning(s.sessionId, owner.id, poolOf(s.provider));
      }
      this.admission.reconcile(ids);
      // 有未送达插话、但已彻底空闲的会话（例如后台任务被停掉、Claude 没有再开一轮）：改作下一条消息发出
      for (const sessionId of this.interjections.pendingSessions()) {
        if (!this.busy(sessionId) && !ids.has(sessionId)) this.interjections.sessionFinished(sessionId);
      }
    } catch (error) {
      log('校正运行列表失败：' + (error as Error).message);
    }
  }

  /** iPhone 网页版：Safari 打开 https://<IP>/ 即可使用（文件嵌入在网关里），不需要 Key。 */
  private web(req: IncomingMessage, res: ServerResponse, path: string, method: string): void {
    if (method !== 'GET' && method !== 'HEAD') return notFound(res);
    const host = String(req.headers.host ?? '').replace(/[^\w.:\[\]-]/g, '');
    const assets = this.config.webAssets ?? WEB_ASSETS;
    const name = path === '/' ? '/index.html' : path;
    const file = Object.hasOwn(assets, name) ? assets[name] : undefined;
    if (!file) return notFound(res);
    const gz = Buffer.from(file.gz, 'base64');
    const headers = webHeaders(host, file.type);
    // 带哈希的文件名内容不会变，可以长期缓存；页面本身每次都要重新取
    headers['cache-control'] = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const body = acceptsGzip ? gz : gunzipSync(gz);
    if (acceptsGzip) headers['content-encoding'] = 'gzip';
    headers['vary'] = 'accept-encoding';
    headers['content-length'] = String(body.length);
    res.writeHead(200, headers);
    res.end(method === 'HEAD' ? undefined : body);
  }

  async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://gateway');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (!path.startsWith('/v1/')) {
      this.web(req, res, path, method);
      return;
    }

    if (!hasBearer(req)) return notFound(res);
    const key = this.authenticate(req);
    if (!key) return fail(res, 401, 'KEY_INVALID', 'Key 无效或已撤销');
    this.state.touch(key.id);
    const own = this.ownership;
    let m: RegExpMatchArray | null;

    if (method === 'GET' && path === '/v1/me') {
      const snap = this.admission.snapshot();
      return json(res, 200, { keyId: key.id, note: key.note, providers: providersOf(key), limits: snap.limits, server: { active: snap.active, queued: snap.queued }, byProvider: snap.byProvider, mine: snap.perKey[key.id] ?? { active: 0, queued: 0 } });
    }
    const withFolder = <P extends { path: string }>(p: P) => ({ ...p, localFolder: this.state.folderOf(key.id, p.path) ?? null });
    // 项目里的 Antigravity 对话（网关自己记录）与 CloudCLI 的对话合在一起，按最近活动排序
    const withAgy = (p: CloudProject): CloudProject => {
      const extra = this.agy.list(p.path);
      if (!extra.length) return p;
      const shown = Array.isArray(p.sessions) ? (p.sessions as SessionItem[]) : [];
      const total = (p.sessionMeta?.total ?? shown.length) + extra.length;
      const size = Math.max(20, shown.length);
      return { ...p, sessions: [...shown, ...extra].sort(byActivity).slice(0, size), sessionMeta: { total, hasMore: total > size } };
    };
    if (method === 'GET' && path === '/v1/projects') return json(res, 200, { projects: (await own.ownedProjects(key)).map(withAgy).map(withFolder) });
    if (method === 'GET' && path === '/v1/search') {
      // 按内容搜索对话：交给 CloudCLI 自带的全文搜索，只返回这把 Key 自己的项目
      const q = String(url.searchParams.get('q') ?? '').trim();
      if (q.length < 2 || q.length > 200) return json(res, 200, { results: [] });
      const owned = new Map((await own.ownedProjects(key)).map((p) => [resolvePath(p.path), p.projectId]));
      const found = await this.cloud.searchSessions(q, 100);
      const results = found.flatMap((r) => {
        const projectId = r.projectName ? owned.get(resolvePath(r.projectName)) : undefined;
        if (!projectId) return [];
        return [{ projectId, sessions: (r.sessions ?? []).filter((x) => typeof x.sessionId === 'string').map((x) => ({ sessionId: x.sessionId as string, snippet: firstSnippet(x) })) }];
      });
      // Antigravity 对话的记录在网关这里，单独搜
      for (const hit of await this.agy.search(new Set(owned.keys()), q)) {
        const projectId = owned.get(resolvePath(hit.projectPath));
        if (!projectId) continue;
        let entry = results.find((r) => r.projectId === projectId);
        if (!entry) results.push((entry = { projectId, sessions: [] }));
        entry.sessions.push({ sessionId: hit.sessionId, snippet: hit.snippet.slice(0, 160) });
      }
      return json(res, 200, { results });
    }
    if (method === 'POST' && path === '/v1/projects') {
      const body = await readBody(req);
      const folder = body.folder === undefined ? undefined : validFolderOr400(body.folder);
      const project = await own.createProject(key, body.name);
      if (folder) this.state.setFolder(key.id, project.path, folder);
      this.listChanged(key.id);
      return json(res, 201, { project: withFolder(project) });
    }
    if ((method === 'PUT' || method === 'DELETE') && (m = path.match(/^\/v1\/projects\/([\w-]+)$/))) {
      const project = await own.project(key, m[1]!);
      if (method === 'PUT') {
        const name = String((await readBody(req)).displayName ?? '').trim();
        if (!name || name.length > 64 || /[\r\n]/.test(name)) throw new UpstreamError(400, '项目名须为 1–64 个字符', 'INVALID_NAME');
        await this.cloud.request('PUT', `/api/projects/${project.projectId}/rename`, { displayName: name });
      } else {
        // 归档（CloudCLI 的删除）：从列表隐藏；对话记录几天后由 ArchiveCleanup 彻底删除，项目文件夹里的文件不动
        await this.cloud.request('DELETE', `/api/projects/${project.projectId}`);
      }
      this.listChanged(key.id, method === 'DELETE' ? { removedProject: project.projectId } : {});
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && path === '/v1/quota') {
      // 只读缓存（旧客户端自动带的 refresh=1 也不触发查询）：查询只在有人手动点"查询额度"时进行
      return json(res, 200, this.quota.peek() ?? NO_QUOTA);
    }
    if (method === 'POST' && path === '/v1/quota/refresh') {
      // 客户端手动点"查询额度"（0.21.0 起）：查一次，结果推给所有在线客户端；管理端读网关状态时也会拿到这个新数值。
      // 20 秒内重复点直接返回刚查到的结果，同时点的合并成一次查询
      return json(res, 200, await this.quota.refresh());
    }
    if (method === 'POST' && path === '/v1/assets') {
      // 原始字节上传：文件名与类型放在查询参数里，单个文件最多 10 MB（与 CloudCLI 一致）
      const name = (url.searchParams.get('name') ?? 'file').slice(0, 200) || 'file';
      const type = (url.searchParams.get('type') ?? 'application/octet-stream').slice(0, 100);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 10 * 1024 * 1024) throw new UpstreamError(413, '单个附件最多 10 MB', 'TOO_LARGE');
        chunks.push(chunk as Buffer);
      }
      if (!size) throw new UpstreamError(400, '附件为空', 'EMPTY');
      const isImage = /^image\/(png|jpeg|gif|webp)$/.test(type) && size <= 5 * 1024 * 1024;
      const data = Buffer.concat(chunks);
      const [record] = await this.cloud.upload(isImage ? 'images' : 'files', name, type, data);
      if (!record) throw new UpstreamError(502, '上传没有返回结果', 'UPLOAD_FAILED');
      // 原文件原样交给 Claude（CloudCLI 只告诉它文件路径），由它自己读取或写脚本处理
      this.uploads.set(record.path, { keyId: key.id, at: Date.now(), name, ...(isImage ? { digest: imageDigest(data.toString('base64')) } : {}) });
      return json(res, 201, { ...record, kind: isImage ? 'image' : 'file' });
    }
    if (method === 'GET' && path === '/v1/assets/image') {
      // 聊天记录里图片的缩略图：只给这把 Key 自己上传、还没到期清理的图片；不在了一律 404，客户端改显示文件图标
      const file = url.searchParams.get('path') ?? '';
      if (file.startsWith(HISTORY_IMAGE_PREFIX)) {
        // 对话记录里存出来的图片（见 slimHistory）
        const img = this.historyImages.read(file);
        if (!img) return fail(res, 404, 'NOT_FOUND', '图片不存在');
        return json(res, 200, { dataUrl: `data:${img.type};base64,${img.data.toString('base64')}` });
      }
      const type = IMAGE_TYPES[extname(file).toLowerCase()];
      if (!type || this.uploads.get(file)?.keyId !== key.id) return fail(res, 404, 'NOT_FOUND', '图片不存在');
      const data = await readFile(file).catch(() => undefined);
      if (!data) return fail(res, 404, 'NOT_FOUND', '图片已清理');
      return json(res, 200, { dataUrl: `data:${type};base64,${data.toString('base64')}` });
    }
    if (method === 'GET' && path === '/v1/usage') {
      await this.refreshUsage();
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? 30) || 30));
      const tz = Number(url.searchParams.get('tz') ?? -480);
      const record = this.state.byId(key.id);
      const opts = { days, rate: USD_CNY, tzOffsetMinutes: Number.isFinite(tz) ? tz : -480 };
      // 顶层是 Claude（旧客户端只认这部分），Codex 单独放在 codex 里（0.24.0 起），Antigravity 放在 agy 里（0.35.0 起）
      return json(res, 200, { ...summarize(this.keyUsage(record), opts), codex: summarize(this.keyUsage(record, 'codex'), opts), agy: summarize(this.keyUsage(record, 'agy'), opts), ...this.usageIndexing() });
    }
    if (method === 'PUT' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/folder$/))) {
      const project = await own.project(key, m[1]!);
      const folder = validFolderOr400((await readBody(req)).folder);
      this.state.setFolder(key.id, project.path, folder);
      this.listChanged(key.id);
      return json(res, 200, { project: withFolder(project) });
    }
    if (method === 'GET' && (m = path.match(/^\/v1\/projects\/([\w-]+)\/sessions$/))) {
      const project = await own.project(key, m[1]!);
      const limit = Math.min(100, Number(url.searchParams.get('limit') ?? 20) || 20);
      const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
      const extra = this.agy.list(project.path);
      if (!extra.length) return json(res, 200, await this.cloud.request('GET', `/api/projects/${project.projectId}/sessions?limit=${limit}&offset=${offset}`));
      // 有 Antigravity 对话：和 CloudCLI 的从头合并排序后再取这一页（CloudCLI 一次最多给 200 条）
      const page = await this.cloud.request<{ sessions?: SessionItem[]; total?: number }>('GET', `/api/projects/${project.projectId}/sessions?limit=${Math.min(200, offset + limit)}&offset=0`);
      const merged = [...(page.sessions ?? []), ...extra].sort(byActivity);
      const total = (page.total ?? page.sessions?.length ?? 0) + extra.length;
      return json(res, 200, { ...page, sessions: merged.slice(offset, offset + limit), total, hasMore: offset + limit < total });
    }
    if (method === 'POST' && path === '/v1/sessions') {
      const body = await readBody(req);
      const project = await own.project(key, String(body.projectId ?? ''));
      // 对话属于哪一家在新建时定下，之后不能改（0.24.0 起可选 codex，0.35.0 起可选 agy，默认 claude）
      if (body.provider !== undefined && body.provider !== 'claude' && body.provider !== 'codex' && body.provider !== 'agy') throw new UpstreamError(400, '不支持的类型', 'INVALID_PROVIDER');
      // 管理端给这把 Key 设定的可用类型（0.31.0 起）
      const denied = providerDenied(key, body.provider === 'codex' ? 'codex' : body.provider === 'agy' ? 'agy' : 'claude');
      if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
      if (body.provider === 'agy') {
        // Antigravity 对话不经 CloudCLI：网关自己记录，第一次发消息时才在 agy 里建对话
        if (!this.agy.status().installed) throw new UpstreamError(409, '服务器上没有安装 Antigravity', 'PROVIDER_UNAVAILABLE');
        const s = this.agy.create(project.path);
        this.listChanged(key.id);
        return json(res, 201, { sessionId: s.id, provider: 'agy', projectPath: project.path });
      }
      const created = await this.cloud.data<{ sessionId: string }>('POST', '/api/providers/sessions', {
        provider: body.provider === 'codex' ? 'codex' : 'claude',
        projectPath: project.path,
        initialMessage: typeof body.initialMessage === 'string' ? body.initialMessage.slice(0, 2000) : '',
      });
      own.rememberSession(created.sessionId, project.path, body.provider === 'codex' ? 'codex' : 'claude');
      this.listChanged(key.id);
      return json(res, 201, created);
    }
    if (method === 'GET' && path === '/v1/running') {
      // 这把 Key 正在运行的对话，以及这一轮结束后仍在运行的后台任务（后台命令、子代理、工作流）
      const data = await this.cloud.data<{ sessions?: Array<{ sessionId: string; background?: boolean; tasks?: Array<Record<string, unknown>> }> }>('GET', '/api/providers/sessions/running');
      const out: Array<{ sessionId: string; projectId?: string; background: boolean; tasks: Array<{ taskId: string; taskType?: string; description?: string; workflowName?: string; startedAt?: number }> }> = [];
      // 所在项目（0.21.0 起）：客户端据此在左侧给正在工作的项目显示转圈。项目 ID 不会变，项目列表用较久的缓存
      let projects: Awaited<ReturnType<typeof own.allProjects>> | undefined;
      const projectOf = async (sessionId: string) => {
        const path = await own.sessionPath(sessionId).catch(() => null);
        if (!path) return undefined;
        projects ??= await own.allProjects(60_000).catch(() => []);
        return projects.find((p) => p.path === path)?.projectId;
      };
      for (const s of data?.sessions ?? []) {
        if (typeof s.sessionId !== 'string' || !(await own.ownsSession(key, s.sessionId))) continue;
        out.push({
          sessionId: s.sessionId,
          projectId: await projectOf(s.sessionId),
          background: s.background === true,
          tasks: (s.tasks ?? [])
            .filter((t) => typeof t.taskId === 'string')
            .map((t) => ({
              taskId: t.taskId as string,
              taskType: typeof t.taskType === 'string' ? t.taskType : undefined,
              description: typeof t.description === 'string' ? t.description.slice(0, 300) : undefined,
              workflowName: typeof t.workflowName === 'string' ? t.workflowName : undefined,
              startedAt: typeof t.startedAt === 'number' ? t.startedAt : undefined,
            })),
        });
      }
      for (const r of this.agy.running()) {
        if (r.keyId === key.id || (await own.ownsSession(key, r.sessionId))) out.push({ sessionId: r.sessionId, projectId: await projectOf(r.sessionId), background: false, tasks: [] });
      }
      // 排队中的对话单独列（0.43.0 起）：旧客户端不认识，不会把它当成正在运行
      const queued: Array<{ sessionId: string; projectId?: string }> = [];
      for (const sessionId of this.admission.queuedSessions(key.id)) queued.push({ sessionId, projectId: await projectOf(sessionId) });
      return json(res, 200, { running: out, queued });
    }
    if (method === 'GET' && path === '/v1/scheduled') {
      // 全部待发送的定时消息，只保留这把 Key 自己的对话
      const list = (await this.cloud.data<ScheduledMessage[]>('GET', '/api/scheduled-messages')) ?? [];
      const mine: ScheduledMessage[] = [];
      for (const item of list) if (await own.ownsSession(key, item.sessionId)) mine.push(item);
      return json(res, 200, { scheduled: mine.map(stripScheduled) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/scheduled(?:\/([\w-]+))?$/))) {
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const list = async () => ((await this.cloud.data<ScheduledMessage[]>('GET', `/api/scheduled-messages?sessionId=${encodeURIComponent(sessionId)}`)) ?? []).map(stripScheduled);
      if (method === 'GET' && !m[2]) return json(res, 200, { scheduled: await list() });
      if (method === 'POST' && !m[2]) {
        const body = await readBody(req, 512 * 1024);
        const text = typeof body.content === 'string' ? body.content.trim() : '';
        if (!text || text.length > 100_000) throw new UpstreamError(400, '定时消息内容为空或过长', 'INVALID_CONTENT');
        const when = new Date(String(body.scheduledFor ?? ''));
        if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() - 60_000) throw new UpstreamError(400, '发送时间无效或已经过去', 'INVALID_SCHEDULE_TIME');
        const denied = providerDenied(key, poolOf(await own.sessionProvider(sessionId)));
        if (denied) throw new UpstreamError(403, denied, 'PROVIDER_DENIED');
        // 定时发送由 CloudCLI 执行，它不认识 Antigravity 对话
        if (this.agy.has(sessionId)) throw new UpstreamError(400, 'Antigravity 对话暂不支持定时消息', 'UNSUPPORTED');
        // 与即时发送相同的规则：必须先绑定本机文件夹；需要时附上本机远程控制说明（斜杠命令除外）
        const mobile = req.headers['x-smartrouter-client'] === 'mobile';
        const projectPath = await own.sessionPath(sessionId);
        const folder = projectPath ? this.state.folderOf(key.id, projectPath) : undefined;
        if (!folder && !mobile) throw new UpstreamError(409, '请先为这个项目选择本机文件夹', 'FOLDER_REQUIRED');
        let content = text;
        const host = this.state.byId(key.id).host;
        // 定时消息到点时电脑是否在线无法预知：电脑上定的、或手机定时电脑正在线，都附本机说明
        const useHost = host && folder && (!mobile || this.hub.hostOnline(key.id));
        if (!text.startsWith('/')) content = `${text}\n\n${useHost ? hostGuidance(host, folder, this.hostSsh.configPath(key.id), this.hostSsh.alias(key.id)) : serverGuidance(Boolean(folder) && mobile)}`;
        const options = { ...((body.options && typeof body.options === 'object' ? body.options : {}) as Record<string, unknown>) };
        for (const name of [...FORBIDDEN_OPTIONS, 'images', 'files', 'attachments']) delete options[name];
        const created = await this.cloud.data<ScheduledMessage>('POST', '/api/scheduled-messages', { sessionId, content, options, scheduledFor: when.toISOString() });
        return json(res, 201, { scheduled: stripScheduled({ ...created, content: text }) });
      }
      if (method === 'DELETE' && m[2]) {
        // 只能取消这个会话自己的定时消息
        if (!(await list()).some((x) => x.id === m![2])) throw new NotFound('定时消息');
        await this.cloud.data('DELETE', `/api/scheduled-messages/${encodeURIComponent(m[2])}`);
        return json(res, 200, { cancelled: true });
      }
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/interjections$/)) && method === 'GET') {
      await own.assertSession(key, m[1]!);
      return json(res, 200, { interjections: this.interjections.delivered(m[1]!) });
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)\/image$/)) && method === 'GET') {
      // AI 在回复里用服务器路径发的图片（0.49.0 起）
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const image = await this.replyImages.read({
        sessionId,
        path: url.searchParams.get('path') ?? '',
        known: url.searchParams.get('known') ?? undefined,
        project: (await own.sessionPath(sessionId))!,
        owned: this.state.byId(key.id).projects,
        all: (await own.allProjects(60_000)).map((p) => p.path),
        agy: this.agy.has(sessionId),
        ownsUpload: (file) => this.uploads.get(file)?.keyId === key.id,
      });
      return json(res, 200, image);
    }
    if ((m = path.match(/^\/v1\/sessions\/([\w-]+)(\/messages|\/token-usage)?$/))) {
      const sessionId = m[1]!;
      await own.assertSession(key, sessionId);
      const sub = m[2];
      if (this.agy.has(sessionId)) {
        // Antigravity 对话：记录在网关这里
        if (method === 'GET' && sub === '/messages') {
          const limit = url.searchParams.get('limit');
          const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
          return json(res, 200, slimHistory(await this.agy.history(sessionId, limit ? Math.min(500, Number(limit) || 50) : undefined, offset)));
        }
        if (method === 'GET' && sub === '/token-usage') return json(res, 200, this.agy.get(sessionId)?.context ?? {});
        if (method === 'GET' && !sub) return json(res, 200, this.agy.details(sessionId));
        if (method === 'PUT' && !sub) {
          const summary = String((await readBody(req)).summary ?? '').trim().slice(0, 200);
          this.agy.rename(sessionId, summary);
          this.listChanged(key.id);
          return json(res, 200, { sessionId, summary });
        }
        if (method === 'DELETE' && !sub) {
          this.agy.archive(sessionId);
          this.listChanged(key.id, { removedSession: sessionId });
          return json(res, 200, { sessionId, archived: true });
        }
      }
      if (method === 'GET' && sub === '/messages') {
        const limit = url.searchParams.get('limit');
        const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
        const qs = `${limit ? `limit=${Math.min(500, Number(limit) || 50)}&` : ''}offset=${offset}`;
        // 图片：这把 Key 自己上传、还没清理的给原路径（刚发的图客户端已有预览，不必再下载）；否则存一份给路径
        const image: ImageRef = (type, base64) => {
          const digest = imageDigest(base64);
          const upload = this.uploads.findImage(digest, key.id);
          if (upload) return upload;
          const path = this.historyImages.stash(type, base64, digest);
          return path ? { path } : undefined;
        };
        const loaded = (await this.bigPage(sessionId, limit ? Math.min(500, Number(limit) || 50) : 500, offset)) ?? (await this.cloud.data('GET', `/api/providers/sessions/${sessionId}/messages?${qs}`));
        const page = capContextWindow(slimHistory(loaded, image), this.compactWindow());
        return json(res, 200, await this.codexContext(sessionId, page));
      }
      if (method === 'GET' && sub === '/token-usage') return json(res, 200, (await this.bigPage(sessionId, 1, 0))?.tokenUsage ?? await this.cloud.data('GET', `/api/providers/sessions/${sessionId}/token-usage`));
      if (method === 'GET' && !sub) return json(res, 200, await this.cloud.data('GET', `/api/providers/sessions/${sessionId}`));
      if (method === 'PUT' && !sub) {
        const body = await readBody(req);
        const renamed = await this.cloud.data('PUT', `/api/providers/sessions/${sessionId}`, { summary: String(body.summary ?? '').slice(0, 200) });
        this.listChanged(key.id);
        return json(res, 200, renamed);
      }
      // 先归档，几天后由 ArchiveCleanup 彻底删除
      if (method === 'DELETE' && !sub) {
        const archived = await this.cloud.data('DELETE', `/api/providers/sessions/${sessionId}`);
        this.listChanged(key.id, { removedSession: sessionId });
        return json(res, 200, archived);
      }
    }
    if (method === 'GET' && path === '/v1/models') {
      if (url.searchParams.get('provider') === 'agy') return json(res, 200, { provider: 'agy', models: { OPTIONS: await this.agy.models() } });
      const provider = url.searchParams.get('provider') === 'codex' ? 'codex' : 'claude';
      return json(res, 200, await this.cloud.data('GET', `/api/providers/${provider}/models`));
    }
    if (method === 'GET' && path === '/v1/providers') {
      // 新建对话时可选的类型：先看管理端是否给这把 Key 开通；Claude 开通即可用，Codex 还要服务器上装好并已登录
      const claudeDenied = providerDenied(key, 'claude');
      const codexDenied = providerDenied(key, 'codex');
      const codex = codexDenied ? null : await this.cloud.data<{ installed?: boolean; authenticated?: boolean }>('GET', '/api/providers/codex/auth/status').catch(() => null);
      // Antigravity（0.35.0 起）：只告诉认识它的客户端（带 agy=1），旧客户端不认识这个类型，会把它当成 Claude 新建
      const agyDenied = providerDenied(key, 'agy');
      const agy = this.agy.status();
      const agyEntry = {
        id: 'agy',
        label: 'Antigravity',
        ready: !agyDenied && agy.installed && agy.authenticated,
        reason: agyDenied ?? (!agy.installed ? '服务器上没有安装 Antigravity' : !agy.authenticated ? '服务器上的 Antigravity 还没登录' : undefined),
      };
      return json(res, 200, {
        providers: [
          { id: 'claude', label: 'Claude Code', ready: !claudeDenied, reason: claudeDenied },
          {
            id: 'codex',
            label: 'Codex',
            ready: !codexDenied && Boolean(codex?.installed && codex.authenticated),
            reason: codexDenied ?? (!codex?.installed ? '服务器上没有安装 Codex' : !codex.authenticated ? '服务器上的 Codex 还没登录' : undefined),
          },
          ...(url.searchParams.get('agy') === '1' ? [agyEntry] : []),
        ],
      });
    }
    return fail(res, 404, 'NOT_FOUND', '接口不存在');
  }

  /** 管理通道：仅本机 Unix 套接字（权限 0600），由管理端经 SSH 调用。 */
  manage(request: Record<string, unknown>): unknown {
    const value = this.manageRaw(request);
    // 管理通道不回传 Key 摘要
    const strip = (v: unknown): unknown => (v && typeof v === 'object' && 'digest' in v ? (({ digest: _d, ...rest }) => rest)(v as KeyRecord) : v);
    return Array.isArray(value) ? value.map(strip) : strip(value);
  }

  private manageRaw(request: Record<string, unknown>): unknown {
    const op = String(request.op ?? '');
    const id = String(request.id ?? '');
    switch (op) {
      case 'status':
        return { version: GATEWAY_VERSION, ...this.admission.snapshot(), perKey: this.perKeyRuntime(), quota: this.quota.peek() ?? null, keys: this.state.keys().length, listen: this.config.listen, tls: this.tlsStatus(), background: this.backgroundOwners.size, usageReady: this.usage.ready };
      case 'gateway.info':
        // 管理端在本地生成 Key 秘密，凭证所需的地址由这里提供（证书由 Let's Encrypt 保证，Key 里不再携带）
        return { version: GATEWAY_VERSION, origin: this.config.publicOrigin ?? null, listen: this.config.listen, tls: this.tlsStatus() };
      case 'keys.list':
        return this.state.keys();
      case 'keys.issue':
        return this.state.issue(String(request.digest ?? ''), String(request.note ?? ''));
      case 'keys.update':
        return this.state.update(id, { note: typeof request.note === 'string' ? request.note : undefined, revoked: typeof request.revoked === 'boolean' ? request.revoked : undefined, providers: request.providers });
      case 'keys.resetUsage':
        return this.state.resetUsage(id, request.provider);
      case 'keys.delete':
        this.state.remove(id);
        return { id };
      case 'keys.assignProject': {
        const assigned = this.state.assignProject(id, String(request.path ?? ''));
        this.listChanged(id);
        return assigned;
      }
      case 'keys.unassignProject': {
        const unassigned = this.state.unassignProject(id, String(request.path ?? ''));
        this.listChanged(id);
        return unassigned;
      }
      case 'usage.summary': {
        const days = Math.min(90, Math.max(1, Number(request.days ?? 30) || 30));
        const tz = Number(request.tz ?? -480);
        const opts = { days, rate: USD_CNY, tzOffsetMinutes: Number.isFinite(tz) ? tz : -480 };
        // 每把 Key 只算已用额度归零之后的记录；合计是各 Key 之和，与表格一致
        // 顶层与每把 Key 的 totals 等字段是 Claude；Codex 单独放在 codex 里（0.24.0 起；0.26.0 起按 OpenAI API 标准价折算费用）
        const perKey = this.state.keys().map((k) => ({ k, records: this.keyUsage(k), codex: this.keyUsage(k, 'codex'), agy: this.keyUsage(k, 'agy') }));
        const keys = perKey.map(({ k, records, codex, agy }) => {
          const s = summarize(records, opts);
          const c = summarize(codex, opts);
          const g = summarize(agy, opts);
          return {
            id: k.id,
            note: k.note,
            revoked: Boolean(k.revokedAt),
            usageResetAt: k.usageResetAt ?? null,
            // 0.52.0 起可以按对话类型分别归零；管理端看到这一项才会这么做
            usageResets: Object.fromEntries(PROVIDERS.map((p) => [p, usageStart(k, p) ?? null])),
            totals: s.totals,
            today: s.today,
            byModel: s.byModel,
            byDay: s.byDay,
            codex: { totals: c.totals, today: c.today, byModel: c.byModel, byDay: c.byDay },
            agy: { totals: g.totals, today: g.today, byModel: g.byModel, byDay: g.byDay },
          };
        });
        const all = summarize(perKey.flatMap(({ records }) => records), opts);
        const allCodex = summarize(perKey.flatMap(({ codex }) => codex), opts);
        const allAgy = summarize(perKey.flatMap(({ agy }) => agy), opts);
        return {
          rate: opts.rate,
          days,
          ...this.usageIndexing(),
          keys,
          totals: all.totals,
          today: all.today,
          byDay: all.byDay,
          byModel: all.byModel,
          unpricedModels: all.unpricedModels,
          codex: { totals: allCodex.totals, today: allCodex.today, byDay: allCodex.byDay, byModel: allCodex.byModel, unpricedModels: allCodex.unpricedModels },
          agy: { totals: allAgy.totals, today: allAgy.today, byDay: allAgy.byDay, byModel: allAgy.byModel, unpricedModels: allAgy.unpricedModels },
        };
      }
      case 'limits.set':
        return this.state.setLimits(request.limits as Record<string, number>);
      default:
        throw new Error('未知管理操作 ' + op);
    }
  }

  async manageAsync(request: Record<string, unknown>): Promise<unknown> {
    // 额度：refresh=true 时查询一次（管理端"刷新 Claude 额度"），否则只返回缓存
    if (request.op === 'quota') return request.refresh === true ? await this.quota.refresh() : (this.quota.peek() ?? null);
    // 清理 1.6 以前定时查询额度留下的空项目（/tmp/safe-code-usage-*）
    if (request.op === 'quota.cleanupLegacy') return { removed: await this.removeProbeProjects((path) => path.startsWith('/tmp/safe-code-usage-')) };
    if (request.op === 'cloudcli.projects') {
      const all = await this.ownership.allProjects(0);
      return all.map((p) => ({ projectId: p.projectId, path: p.path, displayName: p.displayName, sessions: p.sessionMeta?.total ?? p.sessions?.length ?? 0, owner: this.state.ownerOfProject(p.path)?.id ?? null }));
    }
    if (request.op === 'usage.summary') await this.refreshUsage();
    return this.manage(request);
  }

  tlsStatus(): TlsStatus {
    return this.certs ? this.certs.status : { state: 'ok' };
  }

  /**
   * 启动顺序：管理通道 → 80 端口（证书验证 + 跳转）→ 有可用证书就立即监听 443，没有就先向 Let's Encrypt 申请，申请到再监听。
   * 申请失败时网关照常运行（管理端能看到失败原因），每 20 分钟重试一次。
   */
  async start(): Promise<void> {
    const server = createHttpsServer({ requestTimeout: 60_000, headersTimeout: 15_000, keepAliveTimeout: 30_000 }, (req, res) => {
      this.route(req, res).catch((error) => {
        if (res.headersSent) return res.destroy();
        if (error instanceof NotFound || error instanceof UpstreamError) return fail(res, error.status, error.code, error.message);
        log('请求处理异常：' + (error as Error).stack);
        fail(res, 500, 'INTERNAL', '网关内部错误');
      });
    });
    // 浏览器带子协议连接时必须选中一个，否则浏览器会断开
    // 聊天内容压缩后再发（对方支持才用，电脑和安卓客户端都支持）：AI 输出时流量约为原来的几分之一
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: true, handleProtocols: (offered) => (offered.has('smartrouter') ? 'smartrouter' : false) });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'https://gateway');
      if (url.pathname !== '/v1/ws' || !hasBearer(req)) {
        socket.end('HTTP/1.1 404 Not Found\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: ' + Buffer.byteLength(NOT_FOUND_HTML) + '\r\nconnection: close\r\n\r\n' + NOT_FOUND_HTML);
        return;
      }
      const key = this.authenticate(req);
      if (!key) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
        return socket.destroy();
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.hub.attach(ws, key, url.searchParams.get('client') === 'mobile'));
    });
    this.server = server;

    const sockPath = adminSocketPath(this.config.stateDir);
    if (process.platform !== 'win32' && existsSync(sockPath)) unlinkSync(sockPath);
    this.admin = createNetServer((conn) => {
      conn.setTimeout(30_000, () => conn.destroy());
      let buffer = '';
      conn.on('data', async (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > 64 * 1024) return conn.destroy();
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const line = buffer.slice(0, newline);
        let reply: unknown;
        try {
          reply = { value: await this.manageAsync(JSON.parse(line) as Record<string, unknown>) };
        } catch (error) {
          reply = { error: (error as Error).message };
        }
        conn.end(JSON.stringify(reply) + '\n');
      });
      conn.on('error', () => undefined);
    });
    // 管理通道起不来时只记录日志：对外服务照常运行，管理端会看到"管理通道没有响应"
    this.admin.on('error', (error) => log('管理通道监听失败：' + (error as Error).message));
    this.admin.listen(sockPath, () => {
      if (process.platform !== 'win32') chmodSync(sockPath, 0o600);
    });

    // 插话：清掉上次运行遗留的收件箱，写入钩子并登记到 Claude Code 用户设置（失败不影响其他功能）
    this.interjections.sweep();
    try {
      this.interjections.install();
    } catch (error) {
      log('登记插话钩子失败：' + (error as Error).message);
    }
    try {
      const added = applyClaudeDefaults(this.config.claudeSettingsPath);
      if (added.length) log('已在 Claude Code 用户设置中补上默认值：' + added.join('、'));
    } catch (error) {
      log('Claude Code 用户设置无法解析，未写入默认值：' + (error as Error).message);
    }
    this.usage.start();
    this.codexUsage.start();
    const cleanup = new CodexCleanup({
      home: this.config.codexHome ?? join(homedir(), '.codex'),
      setHome: this.config.codexHome !== undefined,
      launcher: () => codexLauncher(this.config.codexBin),
      keepDays: this.config.codexKeepDays,
      counted: async () => (await this.codexUsage.refresh(), this.codexUsage.ready),
      log,
    });
    this.cleanupTimer = setInterval(() => void cleanup.sweep().catch((error) => log('清理 Codex 旧对话失败：' + (error as Error).message)), 6 * 3_600_000);
    const claudeProjectsDir = this.config.claudeProjectsDir ?? join(homedir(), '.claude', 'projects');
    const archives = (this.archives = new ArchiveCleanup({
      file: join(this.config.stateDir, 'archived.json'),
      keepDays: this.config.archiveKeepDays,
      cloud: this.cloud,
      agy: this.agy,
      claudeProjectsDir,
      claudeDir: dirname(claudeProjectsDir),
      deleteCodex: async (id) => {
        const launcher = codexLauncher(this.config.codexBin);
        if (launcher) await deleteCodexThread(launcher, id, this.config.codexHome);
      },
      counted: async () => {
        await Promise.all([this.usage.refresh(), this.codexUsage.refresh()]);
        return this.usage.ready && this.codexUsage.ready;
      },
      changed: () => this.ownership.invalidate(),
      log,
    }));
    this.archiveTimer = setInterval(() => void archives.sweep().catch((error) => log('清理已归档的项目和对话失败：' + (error as Error).message)), 3_600_000);
    const finder = new ScriptFinder();
    const guard = new MemoryGuard(log, this.config.scriptMemoryPercent, finder);
    this.memoryTimer = setInterval(() => guard.check(), 1_000);
    const tamer = new CpuTamer(log, finder);
    this.reconcileTimer = setInterval(() => {
      this.admission.recheck();
      const found = finder.scan();
      tamer.check(found);
      guard.check(found);
      void this.reconcile();
    }, 4_000);
    // 附件三天后自动删除：启动时清一次，之后每小时一次
    const sweep = () => {
      try {
        const n = this.uploads.sweep();
        if (n) log(`已删除 ${n} 个过期附件`);
        const m = this.historyImages.sweep();
        if (m) log(`已删除 ${m} 张对话记录图片缓存`);
      } catch (error) {
        log('清理过期附件失败：' + (error as Error).message);
      }
    };
    sweep();
    this.sweepTimer = setInterval(sweep, 3_600_000);

    const listenTls = () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.config.listen.port, this.config.listen.host, () => {
          server.off('error', reject);
          this.port = (server.address() as { port: number }).port;
          log(`SmartRouter 网关 ${GATEWAY_VERSION} 已监听 ${this.config.listen.host}:${this.port}`);
          resolve();
        });
      });

    if (!this.certs) {
      server.setSecureContext({ cert: readFileSync(join(this.config.stateDir, 'cert.pem')), key: readFileSync(join(this.config.stateDir, 'key.pem')) });
      return listenTls();
    }

    const certs = this.certs;
    await this.listenPlain(certs);
    let listening: Promise<void> | undefined;
    const apply = async () => {
      const c = certs.current();
      if (!c) return;
      server.setSecureContext({ cert: c.cert, key: c.key });
      // 监听失败（例如端口被占用）时下次检查再试
      listening ??= listenTls().catch((error) => {
        listening = undefined;
        throw error;
      });
      await listening;
    };
    // 剩余有效期不到一半就续期；失败后等重试间隔再试（Let's Encrypt 对失败的验证有频率限制）
    const check = async () => {
      if (certs.needsRenewal() && certs.dueForRetry()) await certs.renew();
      await apply();
    };
    this.renewTimer = setInterval(() => void check().catch((error) => log('证书检查失败：' + (error as Error).message)), Math.min(RETRY_MS, 10 * 60_000));
    if (certs.current()) {
      await apply();
      // 有证书但快到期：后台续期，不耽误启动
      if (certs.needsRenewal()) void check();
    } else {
      void check();
    }
  }

  /** 80 端口：只应答 Let's Encrypt 的验证，其余请求一律跳转到 https。 */
  private listenPlain(certs: Certificates): Promise<void> {
    const origin = new URL(this.config.publicOrigin!).origin;
    const plain = createHttpServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      const m = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{16,128})$/.exec(path);
      if (m) {
        const answer = certs.challenges.get(m[1]!);
        if (!answer) return notFound(res);
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(answer) });
        return res.end(answer);
      }
      res.writeHead(301, { location: origin + (req.url?.startsWith('/') ? req.url : '/'), 'content-length': 0 });
      res.end();
    });
    this.plainServer = plain;
    return new Promise((resolve, reject) => {
      plain.once('error', reject);
      plain.listen(this.config.httpPort ?? 80, this.config.listen.host, () => {
        plain.off('error', reject);
        this.httpPort = (plain.address() as { port: number }).port;
        resolve();
      });
    });
  }

  /** 立即停止服务；返回的 Promise 在用量统计存好盘后完成 */
  async stop(): Promise<void> {
    clearInterval(this.reconcileTimer);
    clearInterval(this.sweepTimer);
    clearInterval(this.cleanupTimer);
    clearInterval(this.archiveTimer);
    clearInterval(this.memoryTimer);
    clearInterval(this.renewTimer);
    this.hub.closeAll();
    this.tunnels.closeAll();
    this.interjections.close();
    this.stopGuard.close();
    this.agy.close();
    this.admin?.close();
    this.server?.close();
    this.plainServer?.close();
    await Promise.all([this.usage.stop(), this.codexUsage.stop()]);
  }
}

function validFolderOr400(value: unknown): string {
  try {
    return validFolder(value);
  } catch (error) {
    throw new UpstreamError(400, (error as Error).message, 'INVALID_FOLDER');
  }
}

export function log(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}
