import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { atomicWrite } from './state.js';
import type { UsageRecord } from './usage.js';

/**
 * Antigravity（agy）对话：网关直接驱动 `agy acp`（Agent Client Protocol，经标准输入输出收发一行一条的 JSON-RPC），
 * 不经过 CloudCLI。一个 agy 进程同时承载多个对话（每多一个对话约多 10 MB），空闲一段时间后退出，下次发消息时再启动。
 *
 * 对话记录由网关自己保存（<stateDir>/agy/history/<会话>.jsonl，格式与 CloudCLI 规整后的消息一致），
 * 客户端读历史、显示流式输出的方式与 Claude、Codex 完全相同。agy 自己也保存了对话（~/.gemini），
 * 网关重启或 agy 进程重启后用 session/load 接着聊，上下文不丢。
 */

type Frame = Record<string, unknown>;

export interface AgySession {
  /** 网关的会话 ID（客户端用这个） */
  id: string;
  /** agy 里的对话 ID：第一次发消息时才建 */
  acpId?: string;
  projectPath: string;
  title?: string;
  /** 用户自己改过名字：agy 自动起的标题不再覆盖 */
  renamed?: boolean;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  /** 最近一次的上下文占用（token） */
  context?: { used: number; total: number };
}

export interface AgyModelOption {
  value: string;
  label: string;
  effort?: { default?: string; values: Array<{ value: string }> };
}

/** agy 的额度：按模型分组（Gemini、Claude 与 GPT），每组有 5 小时和每周两个窗口。数值是已用百分比。 */
export interface AgyQuotaGroup {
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
  /** 服务器上的 agy 没登录（或已退出登录）：不再沿用上次的额度 */
  signedOut?: boolean;
}

const SIGNED_OUT = '服务器上的 Antigravity 没有登录（或已退出登录）';

/** ACP 的传输层（测试时换成进程内的假 agy）。 */
export interface AcpTransport {
  send(line: string): void;
  close(): void;
}
export type AcpLauncher = (handlers: { line(text: string): void; exit(reason: string): void }) => AcpTransport;

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** agy 可执行文件：优先用配置的，其次 ~/.local/bin/agy（官方安装位置，网关的服务环境 PATH 里通常没有它），再找 PATH。 */
export function findAgy(configured?: string | false): string | undefined {
  if (configured === false) return undefined;
  if (configured) return existsSync(configured) ? configured : undefined;
  const candidates = [join(homedir(), '.local', 'bin', 'agy'), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'agy'))];
  return candidates.find((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * 上下文到多少 token 时自动压缩（与 Claude 项目默认的 300k 一致）。agy 的上下文窗是 1M，默认阈值由 Google 服务器按模型下发，
 * 实测对话涨到 40 多万还不压缩；每次调用模型都要把整段上下文再读一遍，长对话的额度和费用几乎都花在这上面。
 * agy 1.5.32 起 `agy acp` 认环境变量 AGY_CLI_AUTO_COMPACT_OVERRIDE（2026-12-21 在 1.6.1 上实测：设了阈值的对话超过后上下文从 34K 压到 12.6K）。
 */
export const AGY_AUTO_COMPACT_TOKENS = 300_000;

export const childEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  AGY_CLI_AUTO_COMPACT_OVERRIDE: String(AGY_AUTO_COMPACT_TOKENS),
  PATH: [join(homedir(), '.local', 'bin'), process.env.PATH ?? ''].filter(Boolean).join(delimiter),
});

/**
 * 整机内存不足时让系统优先结束这个进程，保住网关本身（网关服务不设内存上限）。它之后启动的子进程会继承这个设置。
 * 调高自己名下进程的 oom_score_adj 不需要特权；只有 Linux 有这个文件，写不了就算了。
 */
function preferOomKill(pid: number | undefined) {
  if (!pid || process.platform !== 'linux') return;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, '500');
  } catch {
    /* 进程已退出或系统不允许 */
  }
}

/** 启动真正的 `agy acp`：跳过所有审批（与 Codex、Claude 的"完全放行"一致），不发遥测。 */
export function spawnAgy(bin: string): AcpLauncher {
  return (h) => {
    const child = spawn(bin, ['acp', '--disable-telemetry', '--dangerously-skip-permissions'], { cwd: homedir(), stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() });
    preferOomKill(child.pid);
    let buffer = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (line.trim()) h.line(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-4000)));
    child.stdin.on('error', () => undefined);
    child.on('error', (error: NodeJS.ErrnoException) => h.exit(error.code === 'ENOENT' ? '服务器上没有安装 Antigravity（agy）' : `无法启动 agy：${error.message}`));
    child.on('exit', (code, signal) => {
      const last = stderr.trim().split('\n').pop()?.slice(0, 300);
      h.exit(`agy 进程已退出（${signal ?? code}）${last ? '：' + last : ''}`);
    });
    return {
      send: (line) => {
        if (child.stdin.writable) child.stdin.write(line + '\n');
      },
      close: () => {
        child.stdin.end();
        setTimeout(() => child.kill('SIGTERM'), 2_000).unref?.();
      },
    };
  };
}

/** 一条 ACP 连接（JSON-RPC 2.0，每行一条）。 */
class AcpConnection {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer?: NodeJS.Timeout }>();
  closed = false;
  private readonly transport: AcpTransport;

  constructor(
    launch: AcpLauncher,
    private readonly onNotify: (method: string, params: Frame) => void,
    private readonly onRequest: (method: string, params: Frame) => unknown,
    private readonly onExit: (reason: string) => void,
  ) {
    this.transport = launch({ line: (text) => this.handle(text), exit: (reason) => this.exit(reason) });
  }

  private write(message: Frame) {
    if (!this.closed) this.transport.send(JSON.stringify(message));
  }

  private handle(text: string) {
    let m: { id?: number | string; method?: string; params?: Frame; result?: unknown; error?: { code?: number; message?: string } };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(Number(m.id));
      if (!p) return;
      this.pending.delete(Number(m.id));
      clearTimeout(p.timer);
      if (m.error) p.reject(new AcpError(Number(m.error.code ?? -1), String(m.error.message ?? 'agy 返回错误')));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== 'string') return;
    if (m.id !== undefined) {
      let result: unknown;
      try {
        result = this.onRequest(m.method, m.params ?? {});
      } catch {
        result = undefined;
      }
      this.write(result === undefined ? { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported' } } : { jsonrpc: '2.0', id: m.id, result });
      return;
    }
    try {
      this.onNotify(m.method, m.params ?? {});
    } catch {
      /* 单条通知处理失败不影响连接 */
    }
  }

  request<T>(method: string, params: Frame, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(new AcpError(-1, 'agy 进程已退出'));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve(v: unknown): void; reject(e: Error): void; timer?: NodeJS.Timeout } = { resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpError(-2, `agy 没有回应（${method}）`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Frame) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  private exit(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new AcpError(-1, reason));
    }
    this.pending.clear();
    this.onExit(reason);
  }

  close() {
    if (this.closed) return;
    this.transport.close();
    this.exit('agy 进程已关闭');
  }
}

/** 一轮对话（从用户发消息到 agy 答完）的运行状态。 */
interface Run {
  sessionId: string;
  keyId: string;
  /** 这一轮的标识：记录里各条消息的 ID 以它开头 */
  turn: string;
  seq: number;
  /** 这一轮已推送的事件（客户端重连订阅时补发） */
  frames: Frame[];
  /** 补发缓冲里丢掉的最大序号（太长时丢掉最早的，客户端要从更早补发时改为重读历史） */
  dropped: number;
  /** 正在等结果的 session/prompt 数：插话会再发一个，最后一个结束这一轮才结束 */
  outstanding: number;
  /** 还在准备（启动 agy、加载对话、设定模型），尚未发出 session/prompt */
  preparing: boolean;
  /** 准备期间收到的插话 */
  steers: string[];
  aborted: boolean;
  conn?: AcpConnection;
  acpId?: string;
  model: string;
  text?: { id: string; messageId: string; content: string };
  thought?: { id: string; messageId: string; content: string };
  /** 工具调用 → 是否已有结果 */
  tools: Map<string, boolean>;
  counter: number;
  forceTimer?: NodeJS.Timeout;
  usageIndex: number;
  /** 这一轮是手动 /compact：压缩前的上下文占用、开始时间 */
  compact?: { preTokens?: number; startedAt: number };
  /** 这一轮已报过错 */
  failed?: boolean;
}

export interface AgyOptions {
  stateDir: string;
  /** agy 可执行文件；false 表示服务器上不用 agy。默认自动查找 */
  bin?: string | false;
  /** 替代真实进程（测试用） */
  launcher?: AcpLauncher;
  /** 推送一条事件给这个会话的客户端 */
  emit(sessionId: string, keyId: string, frame: Frame): void;
  log(message: string): void;
  /** 停止后等 agy 确认的时间，超时按已停止处理（毫秒） */
  cancelGraceMs?: number;
  /** 没有对话在运行多久后关掉 agy 进程（毫秒） */
  idleMs?: number;
  /** 替代 `agy models` / `agy usage`（测试用） */
  cli?: (args: string[]) => Promise<string>;
  /** agy 的登录凭据文件（判断是否已登录），默认 ~/.gemini/antigravity-cli/antigravity-oauth-token-unified */
  tokenPath?: string;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
/** 补发缓冲最多保留的事件数 */
const MAX_FRAMES = 4000;

/** 解析 `agy models` 的输出：每行"模型ID<Tab>名称"，同一模型的各档思考强度合成一项。 */
export function parseModels(output: string): AgyModelOption[] {
  const out: AgyModelOption[] = [];
  const byValue = new Map<string, AgyModelOption>();
  for (const line of output.split('\n')) {
    const [id, name] = line.split('\t').map((s) => s?.trim());
    if (!id || !name || /\s/.test(id)) continue;
    const m = /^(.*)-(low|medium|high|xhigh)$/.exec(id);
    const n = /^(.*?)\s*\(([^)]*)\)$/.exec(name);
    const value = m ? m[1]! : id;
    const label = m && n ? n[1]! : name;
    let entry = byValue.get(value);
    if (!entry) {
      entry = { value, label };
      byValue.set(value, entry);
      out.push(entry);
    }
    if (m) {
      entry.effort ??= { values: [] };
      if (!entry.effort.values.some((e) => e.value === m[2])) entry.effort.values.push({ value: m[2]! });
    }
  }
  for (const e of out) {
    if (!e.effort) continue;
    e.effort.values.sort((a, b) => EFFORTS.indexOf(a.value) - EFFORTS.indexOf(b.value));
    e.effort.default = e.effort.values.some((v) => v.value === 'high') ? 'high' : e.effort.values[e.effort.values.length - 1]?.value;
  }
  return out;
}

/**
 * 解析 `agy usage` 的输出，每行：分组<Tab>窗口<Tab>剩余百分比<Tab>重置时间（可能没有），例如
 * "Gemini Models	Weekly Limit Remaining	62%	2026-12-22T10:09:44Z"。
 */
export function parseUsage(output: string, at = Date.now()): AgyQuotaView {
  const groups = new Map<string, AgyQuotaGroup>();
  for (const line of output.split('\n')) {
    const cols = line.split('\t').map((s) => s.trim());
    if (cols.length < 3) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]!);
    if (!pct) continue;
    const name = cols[0]!.replace(/\s+models?$/i, '');
    const g = groups.get(name) ?? { name };
    groups.set(name, g);
    const used = Math.max(0, Math.min(100, 100 - Number(pct[1])));
    const resets = cols[3] ? Date.parse(cols[3]) || undefined : undefined;
    if (/five|5.?hour/i.test(cols[1]!)) {
      g.fiveHourUsed = used;
      g.fiveHourResetsAt = resets;
    } else if (/week/i.test(cols[1]!)) {
      g.weeklyUsed = used;
      g.weeklyResetsAt = resets;
    }
  }
  if (!groups.size) return /log ?in|sign ?in|auth/i.test(output) ? { state: 'unavailable', reason: SIGNED_OUT, signedOut: true, at } : { state: 'unavailable', reason: 'Antigravity 没有返回额度数据', at };
  return { state: 'available', groups: [...groups.values()], at };
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 工具结果的文字：命令输出，或各段内容里的文字。 */
function toolOutput(u: Frame): string {
  const raw = u.rawOutput as { output?: unknown } | undefined;
  if (typeof raw?.output === 'string') return raw.output;
  const parts: string[] = [];
  for (const c of Array.isArray(u.content) ? (u.content as Frame[]) : []) {
    const inner = c?.content as Frame | undefined;
    if (c?.type === 'content' && inner?.type === 'text') parts.push(textOf(inner.text));
    else if (c?.type === 'diff' && typeof c.path === 'string') parts.push(`修改了 ${c.path}`);
  }
  return parts.join('\n');
}

/** 工具参数：保留 agy 的原样，补上界面一行摘要要用的字段（命令、路径或标题）。 */
function toolInput(u: Frame): Frame {
  const raw = (u.rawInput ?? u.args) as Frame | undefined;
  const input: Frame = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  const has = (k: string) => typeof input[k] === 'string' && input[k];
  if (!has('command') && typeof input.CommandLine === 'string') input.command = input.CommandLine;
  const path = input.AbsolutePath ?? input.TargetFile ?? input.Path ?? input.FilePath;
  if (!has('command') && !has('file_path') && typeof path === 'string') input.file_path = path;
  if (!['command', 'file_path', 'path', 'pattern', 'url', 'description', 'query'].some(has) && typeof u.title === 'string') input.description = u.title;
  return input;
}

export class AgyRuntime {
  private readonly dir: string;
  private readonly sessionsPath: string;
  private sessions: Record<string, AgySession> = {};
  private readonly usage: Array<UsageRecord & { project: string }> = [];
  private conn: AcpConnection | undefined;
  private ready: Promise<AcpConnection> | undefined;
  /** 当前 agy 进程里已经打开（新建或加载过）的对话 */
  private readonly loaded = new Set<string>();
  /** 当前 agy 进程里每个对话已生效的模型与思考强度 */
  private readonly applied = new Map<string, { model?: string; effort?: string }>();
  private readonly runs = new Map<string, Run>();
  private readonly byAcp = new Map<string, Run>();
  private idleTimer: NodeJS.Timeout | undefined;
  private modelCache: { at: number; list: AgyModelOption[] } | undefined;
  private launcher: AcpLauncher | undefined;
  bin: string | undefined;
  private lookedUpAt = Date.now();

  constructor(private readonly opts: AgyOptions) {
    this.dir = join(opts.stateDir, 'agy');
    this.sessionsPath = join(this.dir, 'sessions.json');
    mkdirSync(join(this.dir, 'history'), { recursive: true, mode: 0o700 });
    try {
      this.sessions = (JSON.parse(readFileSync(this.sessionsPath, 'utf8')) as { sessions?: Record<string, AgySession> }).sessions ?? {};
    } catch {
      this.sessions = {};
    }
    try {
      for (const line of readFileSync(join(this.dir, 'usage.jsonl'), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          this.usage.push(JSON.parse(line));
        } catch {
          /* 坏行跳过 */
        }
      }
    } catch {
      /* 还没有用量 */
    }
    try {
      const cached = JSON.parse(readFileSync(join(this.dir, 'models.json'), 'utf8')) as AgyModelOption[];
      if (Array.isArray(cached) && cached.length) this.modelCache = { at: 0, list: cached };
    } catch {
      /* 没有缓存 */
    }
    this.bin = opts.launcher ? 'agy' : findAgy(opts.bin);
    this.launcher = opts.launcher ?? (this.bin ? spawnAgy(this.bin) : undefined);
  }

  // ───────────── 会话记录 ─────────────

  private save() {
    atomicWrite(this.sessionsPath, JSON.stringify({ version: 1, sessions: this.sessions }));
  }

  /** 这是不是一个 agy 对话（含已归档的）。 */
  has(sessionId: string): boolean {
    return Object.hasOwn(this.sessions, sessionId);
  }

  get(sessionId: string): AgySession | undefined {
    return this.has(sessionId) ? this.sessions[sessionId] : undefined;
  }

  create(projectPath: string): AgySession {
    const now = Date.now();
    const s: AgySession = { id: 'agy-' + randomUUID(), projectPath, createdAt: now, updatedAt: now };
    this.sessions[s.id] = s;
    this.save();
    return { ...s };
  }

  /** 项目里未归档的对话，最近活动的在前，形如 CloudCLI 的会话摘要。 */
  list(projectPath: string): Array<{ id: string; provider: 'agy'; summary: string; title: string; messageCount: number; lastActivity: string }> {
    return Object.values(this.sessions)
      .filter((s) => s.projectPath === projectPath && !s.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({ id: s.id, provider: 'agy' as const, summary: s.title ?? '', title: s.title ?? '', messageCount: 0, lastActivity: new Date(s.updatedAt).toISOString() }));
  }

  rename(sessionId: string, title: string) {
    const s = this.get(sessionId);
    if (!s) return;
    s.title = title;
    s.renamed = true;
    this.save();
  }

  /** 归档：从列表隐藏，过几天由 ArchiveCleanup 彻底删除（与 CloudCLI 的对话一致）。 */
  archive(sessionId: string) {
    const s = this.get(sessionId);
    if (!s) return;
    s.archived = true;
    this.save();
  }

  /** 全部对话，含已归档的 */
  all(): AgySession[] {
    return Object.values(this.sessions).map((s) => ({ ...s }));
  }

  /** 彻底删除一段对话：agy 自己的记录、网关的记录都删。用量照常保留。正在运行的不删。 */
  async remove(sessionId: string): Promise<boolean> {
    const s = this.get(sessionId);
    if (!s) return true;
    if (this.runs.has(sessionId)) return false;
    // agy 已经卸载时没有东西可删，只清网关这边
    if (s.acpId && this.status().installed) {
      await this.cli(['conversations', 'clean', '--yes', s.acpId]).catch((error: Error) => {
        if (!/not found/i.test(error.message)) throw error;
      });
    }
    rmSync(this.historyPath(sessionId), { force: true });
    delete this.sessions[sessionId];
    this.loaded.delete(s.acpId ?? '');
    this.applied.delete(s.acpId ?? '');
    this.save();
    return true;
  }

  details(sessionId: string): Frame | undefined {
    const s = this.get(sessionId);
    if (!s) return undefined;
    return { sessionId: s.id, provider: 'agy', summary: s.title ?? '', project: { path: s.projectPath }, createdAt: new Date(s.createdAt).toISOString(), lastActivity: new Date(s.updatedAt).toISOString() };
  }

  private historyPath(sessionId: string) {
    return join(this.dir, 'history', sessionId.replace(/[^\w-]/g, '') + '.jsonl');
  }

  private record(sessionId: string, message: Frame) {
    try {
      appendFileSync(this.historyPath(sessionId), JSON.stringify({ sessionId, provider: 'agy', timestamp: new Date().toISOString(), ...message }) + '\n', { mode: 0o600 });
    } catch (error) {
      this.opts.log(`写入 Antigravity 对话记录失败：${(error as Error).message}`);
    }
  }

  private async readHistory(sessionId: string): Promise<Frame[]> {
    let text: string;
    try {
      text = await readFile(this.historyPath(sessionId), 'utf8');
    } catch {
      return [];
    }
    const out: Frame[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Frame);
      } catch {
        /* 写到一半的行 */
      }
    }
    return out;
  }

  /** 一页历史（与 CloudCLI 一样从最新往前数：offset=0 是最新的 limit 条）。 */
  async history(sessionId: string, limit: number | undefined, offset: number): Promise<{ messages: Frame[]; total: number; hasMore: boolean; tokenUsage?: { used: number; total: number } }> {
    const all = await this.readHistory(sessionId);
    const total = all.length;
    const end = Math.max(0, total - offset);
    const start = limit ? Math.max(0, end - limit) : 0;
    const ctx = this.get(sessionId)?.context;
    // 上下文总量按压缩阈值显示（agy 报的是 1M 的整个窗口），和 Claude 对话一样到 100% 就压缩
    return { messages: all.slice(start, end), total, hasMore: start > 0, ...(ctx ? { tokenUsage: { used: ctx.used, total: Math.min(ctx.total || AGY_AUTO_COMPACT_TOKENS, AGY_AUTO_COMPACT_TOKENS) } } : {}) };
  }

  /** 按内容搜索：返回命中的会话与第一处片段。 */
  async search(projectPaths: Set<string>, q: string): Promise<Array<{ projectPath: string; sessionId: string; snippet: string }>> {
    const needle = q.toLowerCase();
    const out: Array<{ projectPath: string; sessionId: string; snippet: string }> = [];
    for (const s of Object.values(this.sessions)) {
      if (s.archived || !projectPaths.has(s.projectPath)) continue;
      if ((s.title ?? '').toLowerCase().includes(needle)) {
        out.push({ projectPath: s.projectPath, sessionId: s.id, snippet: s.title! });
        continue;
      }
      for (const m of await this.readHistory(s.id)) {
        if (m.kind !== 'text') continue;
        const text = textOf(m.content);
        const at = text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        out.push({ projectPath: s.projectPath, sessionId: s.id, snippet: text.slice(Math.max(0, at - 60), at + 100) });
        break;
      }
    }
    return out;
  }

  // ───────────── 用量 ─────────────

  /** 这些项目里 agy 对话的用量记录。 */
  records(projects: string[]): UsageRecord[] {
    const set = new Set(projects);
    return this.usage.filter((r) => set.has(r.project));
  }

  private addUsage(run: Run, usage: unknown) {
    const u = usage as { inputTokens?: unknown; outputTokens?: unknown; cachedReadTokens?: unknown; cachedWriteTokens?: unknown } | undefined;
    if (!u || typeof u !== 'object') return;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const record = {
      id: `agy:${run.turn}:${run.usageIndex++}`,
      ts: Date.now(),
      model: run.model,
      provider: 'agy' as const,
      input: n(u.inputTokens),
      output: n(u.outputTokens),
      cacheRead: n(u.cachedReadTokens),
      cacheWrite: n(u.cachedWriteTokens),
      cacheWrite1h: 0,
      project: this.get(run.sessionId)?.projectPath ?? '',
    };
    if (!record.input && !record.output && !record.cacheRead) return;
    this.usage.push(record);
    try {
      appendFileSync(join(this.dir, 'usage.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch (error) {
      this.opts.log(`写入 Antigravity 用量失败：${(error as Error).message}`);
    }
  }

  // ───────────── 服务器上的 agy ─────────────

  /** 网关启动时还没装 agy（之后在部署模块装上）：隔 30 秒再找一次，装好后不用重启网关。 */
  private locate() {
    if (this.launcher || this.opts.launcher || this.opts.bin === false || Date.now() - this.lookedUpAt < 30_000) return;
    this.lookedUpAt = Date.now();
    this.bin = findAgy(this.opts.bin);
    if (this.bin) this.launcher = spawnAgy(this.bin);
  }

  /** 服务器上装没装 agy、登没登录。 */
  status(): { installed: boolean; authenticated: boolean } {
    this.locate();
    if (!this.launcher) return { installed: false, authenticated: false };
    if (this.opts.launcher) return { installed: true, authenticated: true };
    const token = this.opts.tokenPath ?? join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
    return { installed: true, authenticated: existsSync(token) };
  }

  private cli(args: string[], timeoutMs = 45_000): Promise<string> {
    if (this.opts.cli) return this.opts.cli(args);
    this.locate();
    if (!this.bin) return Promise.reject(new Error('服务器上没有安装 Antigravity（agy）'));
    return new Promise((resolve, reject) => {
      execFile(this.bin!, args, { timeout: timeoutMs, maxBuffer: 1 << 20, env: childEnv(), cwd: homedir() }, (error, stdout, stderr) => {
        if (error && !stdout) return reject(new Error((stderr || error.message).trim().split('\n').pop() ?? error.message));
        resolve(String(stdout));
      });
    });
  }

  /** 可选的模型（含各自的思考强度），缓存 10 分钟；查不到时用上次的结果。 */
  async models(): Promise<AgyModelOption[]> {
    if (this.modelCache && Date.now() - this.modelCache.at < 600_000) return this.modelCache.list;
    try {
      const list = parseModels(await this.cli(['models']));
      if (list.length) {
        this.modelCache = { at: Date.now(), list };
        atomicWrite(join(this.dir, 'models.json'), JSON.stringify(list));
        return list;
      }
    } catch (error) {
      this.opts.log('读取 Antigravity 模型列表失败：' + (error as Error).message);
    }
    return this.modelCache?.list ?? [];
  }

  /** 查一次额度（`agy usage`，不产生对话记录）。 */
  async quota(): Promise<AgyQuotaView | undefined> {
    this.locate();
    if (!this.launcher) return undefined;
    try {
      return parseUsage(await this.cli(['usage']));
    } catch (error) {
      const message = (error as Error).message;
      // 未登录时 agy usage 以出错退出："Please sign in to view account usage…"
      if (/sign ?in|log ?in/i.test(message)) return { state: 'unavailable', reason: SIGNED_OUT, signedOut: true, at: Date.now() };
      return { state: 'unavailable', reason: 'Antigravity 额度查询失败：' + message, at: Date.now() };
    }
  }

  // ───────────── 运行 ─────────────

  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId);
  }

  /** 正在运行的会话 → 发起它的 Key。 */
  running(): Array<{ sessionId: string; keyId: string }> {
    return [...this.runs.values()].map((r) => ({ sessionId: r.sessionId, keyId: r.keyId }));
  }

  /** 客户端订阅（打开对话、重连）：是否在运行，以及 lastSeq 之后的事件。 */
  subscribe(sessionId: string, lastSeq: number): Frame[] {
    const run = this.runs.get(sessionId);
    const out: Frame[] = [{ kind: 'chat_subscribed', sessionId, isProcessing: Boolean(run), pendingPermissions: [] }];
    if (!run) return out;
    if (lastSeq < run.dropped) out.push({ kind: 'history_truncated', sessionId });
    for (const f of run.frames) if ((f.seq as number) > lastSeq) out.push(f);
    return out;
  }

  private push(run: Run, frame: Frame) {
    const f: Frame = { ...frame, sessionId: run.sessionId, seq: ++run.seq };
    run.frames.push(f);
    if (run.frames.length > MAX_FRAMES) run.dropped = (run.frames.shift()!.seq as number) ?? run.dropped;
    this.opts.emit(run.sessionId, run.keyId, f);
  }

  /** 不进补发缓冲、不占序号的通知（列表刷新等）。 */
  private signal(run: Run, frame: Frame) {
    this.opts.emit(run.sessionId, run.keyId, { ...frame, sessionId: run.sessionId });
  }

  private ensure(): Promise<AcpConnection> {
    clearTimeout(this.idleTimer);
    if (this.conn && !this.conn.closed && this.ready) return this.ready;
    this.locate();
    if (!this.launcher) return Promise.reject(new Error('服务器上没有安装 Antigravity（agy）'));
    this.loaded.clear();
    this.applied.clear();
    const conn = new AcpConnection(
      this.launcher,
      (method, params) => this.onNotify(conn, method, params),
      (method, params) => this.onRequest(method, params),
      (reason) => this.onExit(conn, reason),
    );
    this.conn = conn;
    const ready = conn
      .request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 60_000)
      .then(() => conn);
    this.ready = ready;
    ready.catch(() => {
      if (this.conn === conn) {
        conn.close();
        this.conn = undefined;
        this.ready = undefined;
      }
    });
    return ready;
  }

  /** agy 发来的请求：权限一律放行（进程本身已跳过审批，这里只是兜底），其余不支持。 */
  private onRequest(method: string, params: Frame): unknown {
    if (method === 'session/request_permission') {
      const options = Array.isArray(params.options) ? (params.options as Array<{ optionId?: string; kind?: string }>) : [];
      const pick = options.find((o) => o.kind === 'allow_always') ?? options.find((o) => o.kind === 'allow_once') ?? options.find((o) => !String(o.kind).startsWith('reject'));
      return pick?.optionId ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
    }
    return undefined;
  }

  private onExit(conn: AcpConnection, reason: string) {
    if (this.conn === conn) {
      this.conn = undefined;
      this.ready = undefined;
      this.loaded.clear();
      this.applied.clear();
    }
    for (const run of [...this.runs.values()]) {
      if (run.conn !== conn) continue;
      if (!run.aborted) {
        this.opts.log(`Antigravity 会话 ${run.sessionId} 中断：${reason}`);
        this.fail(run, `Antigravity 进程意外退出，这一轮已中断（${reason}）`);
      }
      this.finish(run);
    }
  }

  private fail(run: Run, message: string) {
    run.failed = true;
    this.flush(run);
    const id = `${run.turn}-e${run.counter++}`;
    this.record(run.sessionId, { id, kind: 'error', content: message });
    this.push(run, { kind: 'error', id, content: message });
  }

  /** 把正在拼的回复文字和思考写进记录（文字同时作为完整的一条推给客户端）。 */
  private flush(run: Run, keepThought = false) {
    if (run.text) {
      const { id, content } = run.text;
      run.text = undefined;
      if (content) {
        this.record(run.sessionId, { id, kind: 'text', role: 'assistant', content, model: run.model });
        this.push(run, { kind: 'text', role: 'assistant', id, content, model: run.model });
      }
    }
    if (run.thought && !keepThought) {
      const { id, content } = run.thought;
      run.thought = undefined;
      if (content) this.record(run.sessionId, { id, kind: 'thinking', content });
    }
  }

  private onNotify(conn: AcpConnection, method: string, params: Frame) {
    if (method !== 'session/update') return;
    const acpId = String(params.sessionId ?? '');
    const run = this.byAcp.get(acpId);
    const u = (params.update ?? {}) as Frame;
    const kind = String(u.sessionUpdate ?? '');
    // 会话自身的信息（标题、上下文占用）：即使这一轮已经结束也记下
    const session = run ? this.get(run.sessionId) : Object.values(this.sessions).find((s) => s.acpId === acpId);
    if (kind === 'session_info_update' && session && typeof u.title === 'string' && u.title.trim() && !session.renamed) {
      session.title = u.title.trim().slice(0, 200);
      this.save();
      if (run) this.signal(run, { kind: 'session_upserted' });
      return;
    }
    if (kind === 'usage_update' && session && typeof u.used === 'number') {
      // 压缩那一轮报的是总结调用本身的用量，不是压缩后的上下文，不记
      if (run?.compact) return;
      const before = session.context?.used ?? 0;
      session.context = { used: u.used, total: typeof u.size === 'number' && u.size > 0 ? u.size : (session.context?.total ?? 0) };
      // 占用骤降：agy 在这一轮里自动压缩了（它不另发通知）。补一条"已自动压缩"，网关也据此在下一条消息重新附上说明
      if (run && run.conn === conn && before >= 50_000 && u.used < before / 2) {
        this.flush(run, true);
        const id = `${run.turn}-c${run.counter++}`;
        const compact = { phase: 'done', trigger: 'auto', preTokens: before, postTokens: u.used };
        this.record(run.sessionId, { id, kind: 'text', role: 'assistant', content: '', compact });
        this.push(run, { kind: 'text', role: 'assistant', id, content: '', compact });
      }
      return;
    }
    if (!run || run.conn !== conn) return;
    switch (kind) {
      case 'agent_message_chunk': {
        const text = textOf((u.content as Frame | undefined)?.text);
        if (!text) return;
        const messageId = String(u.messageId ?? '');
        if (run.text && run.text.messageId !== messageId) this.flush(run, true);
        if (run.thought) this.flush(run);
        run.text ??= { id: `${run.turn}-a${run.counter++}`, messageId, content: '' };
        run.text.content += text;
        this.push(run, { kind: 'stream_delta', content: text });
        return;
      }
      case 'agent_thought_chunk': {
        const text = textOf((u.content as Frame | undefined)?.text);
        if (!text) return;
        const messageId = String(u.messageId ?? '');
        if (run.text) this.flush(run, true);
        if (run.thought && run.thought.messageId !== messageId) this.flush(run);
        run.thought ??= { id: `${run.turn}-t${run.counter++}`, messageId, content: '' };
        run.thought.content += text;
        this.push(run, { kind: 'thinking', id: run.thought.id, content: text });
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolId = String(u.toolCallId ?? '');
        if (!toolId) return;
        if (!run.tools.has(toolId)) {
          this.flush(run);
          run.tools.set(toolId, false);
          const id = `${run.turn}-${toolId}`;
          const name = typeof u.name === 'string' && u.name ? u.name : typeof u.kind === 'string' ? u.kind : '工具';
          const input = toolInput(u);
          this.record(run.sessionId, { id, kind: 'tool_use', toolId, toolName: name, toolInput: input });
          this.push(run, { kind: 'tool_use', id, toolId, toolName: name, toolInput: input });
        }
        const status = String(u.status ?? '');
        if ((status === 'completed' || status === 'failed') && !run.tools.get(toolId)) {
          run.tools.set(toolId, true);
          const exit = (u.rawOutput as { exit_code?: unknown } | undefined)?.exit_code;
          const toolResult = { content: toolOutput(u) || (status === 'failed' ? '失败' : '完成'), isError: status === 'failed' || (typeof exit === 'number' && exit !== 0) };
          this.record(run.sessionId, { id: `${run.turn}-${toolId}-r`, kind: 'tool_result', toolId, toolResult });
          this.push(run, { kind: 'tool_result', id: `${run.turn}-${toolId}-r`, toolId, toolResult });
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * 发一条消息，开始新的一轮。text 是交给 agy 的全文（含网关附加的说明），display 是记录里显示的原话。
   * 返回 false 表示这个对话已经有一轮在运行。
   */
  send(sessionId: string, keyId: string, input: { text: string; display: string; images?: Array<{ path: string; name?: string }>; files?: Array<{ path: string; name?: string }>; model?: string; effort?: string }): boolean {
    const s = this.get(sessionId);
    if (!s || this.runs.has(sessionId)) return false;
    clearTimeout(this.idleTimer);
    const turn = Date.now().toString(36) + randomUUID().slice(0, 6);
    const run: Run = { sessionId, keyId, turn, seq: 0, frames: [], dropped: 0, outstanding: 0, preparing: true, steers: [], aborted: false, model: input.model || 'agy', tools: new Map(), counter: 0, usageIndex: 0 };
    this.runs.set(sessionId, run);
    const images = (input.images ?? []).map((i) => ({ name: i.name ?? i.path.split('/').pop() ?? '图片', path: i.path }));
    const files = (input.files ?? []).map((f) => ({ name: f.name ?? f.path.split('/').pop() ?? '附件', path: f.path }));
    const userId = `${turn}-u`;
    this.record(sessionId, { id: userId, kind: 'text', role: 'user', content: input.display, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) });
    this.push(run, { kind: 'text', role: 'user', id: userId, content: input.display });
    // 手动压缩：agy 收到 /compact 只做一次总结、不回任何文字，这里补上"正在压缩 / 已压缩"的提示（与 Claude 的显示一致）
    if (input.text.trim() === '/compact' && !images.length && !files.length) {
      run.compact = { preTokens: s.context?.used || undefined, startedAt: Date.now() };
      this.push(run, { kind: 'text', role: 'assistant', id: `${turn}-c`, content: '', compact: { phase: 'running', trigger: 'manual' } });
    }
    if (!s.title) {
      s.title = input.display.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined;
    }
    s.updatedAt = Date.now();
    this.save();
    this.signal(run, { kind: 'session_upserted' });
    void this.start(run, s, input, images, files);
    return true;
  }

  private async start(run: Run, s: AgySession, input: { text: string; model?: string; effort?: string }, images: Array<{ path: string; name: string }>, files: Array<{ path: string; name: string }>) {
    try {
      const conn = await this.ensure();
      run.conn = conn;
      if (run.aborted) return this.finish(run);
      const acpId = await this.open(conn, s);
      run.acpId = acpId;
      await this.configure(conn, acpId, input.model, input.effort);
      // 客户端没指定模型：用量按 agy 当前实际用的模型记（否则记成"agy"，算不出费用）
      if (!input.model) run.model = this.applied.get(acpId)?.model ?? run.model;
      if (run.aborted) return this.finish(run);
      let text = input.text;
      if (files.length) text += `\n\n用户上传的附件（服务器上的文件，请自行读取）：\n${files.map((f) => `- ${f.name}：${f.path}`).join('\n')}`;
      const blocks: Frame[] = [{ type: 'text', text }];
      for (const img of images) {
        const mimeType = IMAGE_MIME[extname(img.path).toLowerCase()];
        const data = mimeType ? await readFile(img.path).catch(() => undefined) : undefined;
        if (mimeType && data) blocks.push({ type: 'image', mimeType, data: data.toString('base64') });
        else blocks[0] = { type: 'text', text: `${textOf(blocks[0]!.text)}\n\n（图片 ${img.name} 读取失败，服务器上的路径：${img.path}）` };
      }
      this.byAcp.set(acpId, run);
      run.preparing = false;
      this.prompt(run, blocks);
      for (const steer of run.steers.splice(0)) this.prompt(run, [{ type: 'text', text: steer }]);
    } catch (error) {
      if (!run.aborted) this.fail(run, this.explain(error));
      this.finish(run);
    }
  }

  private explain(error: unknown): string {
    const e = error as AcpError;
    if (e?.code === -32000 || /auth/i.test(String(e?.message))) return '服务器上的 Antigravity 还没登录：请在管理端的服务器维护里按提示登录 agy';
    return `Antigravity 出错：${e?.message ?? String(error)}`;
  }

  /** 在当前 agy 进程里打开这个对话：第一次用时新建，之后（换了进程）加载原来的对话，上下文接着用。 */
  private async open(conn: AcpConnection, s: AgySession): Promise<string> {
    if (s.acpId && this.loaded.has(s.acpId)) return s.acpId;
    if (s.acpId) {
      try {
        this.noteModel(s.acpId, await conn.request('session/load', { sessionId: s.acpId, cwd: s.projectPath, mcpServers: [] }, 120_000));
        this.loaded.add(s.acpId);
        return s.acpId;
      } catch (error) {
        if ((error as AcpError).code !== -32002) throw error;
        this.opts.log(`Antigravity 会话 ${s.id} 在 agy 里已不存在，新建一个（之前的上下文丢失）`);
      }
    }
    mkdirSync(s.projectPath, { recursive: true });
    const created = await conn.request<{ sessionId?: string }>('session/new', { cwd: s.projectPath, mcpServers: [] }, 120_000);
    if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('agy 没有返回会话 ID');
    s.acpId = created.sessionId;
    this.noteModel(s.acpId, created);
    this.save();
    this.loaded.add(s.acpId);
    return s.acpId;
  }

  /** 记下 agy 打开对话时报的当前模型（configOptions 里 id 为 model 的 currentValue）。 */
  private noteModel(acpId: string, result: unknown) {
    const opts = (result as { configOptions?: unknown } | undefined)?.configOptions;
    const model = Array.isArray(opts) ? (opts as Array<{ id?: unknown; currentValue?: unknown }>).find((o) => o?.id === 'model')?.currentValue : undefined;
    if (typeof model !== 'string' || !model) return;
    const now = this.applied.get(acpId) ?? {};
    now.model = model;
    this.applied.set(acpId, now);
  }

  /** 设定模型与思考强度（和上次一样就不发）。设定失败不影响这一轮，按 agy 当前的设定继续。 */
  private async configure(conn: AcpConnection, acpId: string, model?: string, effort?: string) {
    const now = this.applied.get(acpId) ?? {};
    this.applied.set(acpId, now);
    if (model && now.model !== model) {
      try {
        await conn.request('session/set_config_option', { sessionId: acpId, configId: 'model', value: model }, 30_000);
        now.model = model;
        now.effort = undefined;
      } catch (error) {
        this.opts.log(`Antigravity 设定模型 ${model} 失败：${(error as Error).message}`);
      }
    }
    const allowed = this.modelCache?.list.find((m) => m.value === (model ?? now.model))?.effort?.values.map((v) => v.value);
    if (effort && now.effort !== effort && EFFORTS.includes(effort) && (!allowed || allowed.includes(effort))) {
      try {
        await conn.request('session/set_config_option', { sessionId: acpId, configId: 'thought_level', value: effort }, 30_000);
        now.effort = effort;
      } catch (error) {
        this.opts.log(`Antigravity 设定思考强度 ${effort} 失败：${(error as Error).message}`);
      }
    }
  }

  private prompt(run: Run, blocks: Frame[]) {
    const conn = run.conn!;
    run.outstanding++;
    conn
      .request<{ stopReason?: string; usage?: unknown }>('session/prompt', { sessionId: run.acpId, prompt: blocks })
      .then((result) => {
        this.addUsage(run, result?.usage);
        if (result?.stopReason === 'cancelled') run.aborted = true;
        else if (result?.stopReason === 'refusal') this.fail(run, 'Antigravity 拒绝了这个请求');
        else if (result?.stopReason === 'max_tokens') this.fail(run, '回复超出长度上限，已截断');
      })
      .catch((error) => {
        if (!run.aborted && !conn.closed) this.fail(run, this.explain(error));
      })
      .finally(() => {
        run.outstanding--;
        if (run.outstanding <= 0 && this.runs.get(run.sessionId) === run) this.finish(run);
      });
  }

  /** 插话：这一轮进行中再发一条（agy 会在当前步骤后看到它并接着做）。没有在运行时返回 false。 */
  steer(sessionId: string, text: string, clientMessageId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run || run.aborted) return false;
    this.flush(run);
    this.record(sessionId, { id: `ij-${clientMessageId}`, kind: 'text', role: 'user', content: text });
    if (run.preparing) run.steers.push(text);
    else this.prompt(run, [{ type: 'text', text }]);
    return true;
  }

  /** 停止这一轮。agy 一般一两秒内停下；超过宽限期仍没回应就按已停止处理（不再等它的结果）。 */
  cancel(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run) return false;
    run.aborted = true;
    run.steers = [];
    if (run.acpId && run.conn && !run.conn.closed && !run.preparing) run.conn.notify('session/cancel', { sessionId: run.acpId });
    if (!run.forceTimer) {
      run.forceTimer = setTimeout(() => {
        if (this.runs.get(sessionId) !== run) return;
        this.opts.log(`Antigravity 会话 ${sessionId} 停止后没有回应，按已停止处理`);
        this.finish(run);
      }, this.opts.cancelGraceMs ?? 15_000);
      run.forceTimer.unref?.();
    }
    return true;
  }

  private finish(run: Run) {
    if (this.runs.get(run.sessionId) !== run) return;
    clearTimeout(run.forceTimer);
    this.flush(run);
    if (run.compact) {
      const id = `${run.turn}-c`;
      if (run.aborted || run.failed) {
        this.push(run, { kind: 'text', role: 'assistant', id, content: '', compact: { phase: 'failed', trigger: 'manual', error: run.aborted ? '已停止' : undefined } });
      } else {
        const compact = { phase: 'done', trigger: 'manual', preTokens: run.compact.preTokens, durationMs: Date.now() - run.compact.startedAt };
        this.record(run.sessionId, { id, kind: 'text', role: 'assistant', content: '', compact });
        this.push(run, { kind: 'text', role: 'assistant', id, content: '', compact });
        // 压缩后的占用 agy 要到下一轮才报，先清掉旧数字
        const s = this.get(run.sessionId);
        if (s) s.context = undefined;
      }
    }
    this.runs.delete(run.sessionId);
    if (run.acpId && this.byAcp.get(run.acpId) === run) this.byAcp.delete(run.acpId);
    const s = this.get(run.sessionId);
    if (s) {
      s.updatedAt = Date.now();
      this.save();
    }
    this.push(run, { kind: 'complete', aborted: run.aborted });
    this.signal(run, { kind: 'session_upserted' });
    this.scheduleIdle();
  }

  private scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.runs.size || !this.conn) return;
    this.idleTimer = setTimeout(() => {
      if (this.runs.size || !this.conn) return;
      this.conn.close();
      this.conn = undefined;
      this.ready = undefined;
    }, this.opts.idleMs ?? 15 * 60_000);
    this.idleTimer.unref?.();
  }

  close() {
    clearTimeout(this.idleTimer);
    for (const run of this.runs.values()) clearTimeout(run.forceTimer);
    this.conn?.close();
    this.conn = undefined;
  }
}
