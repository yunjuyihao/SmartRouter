import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_SEARCH_NANOS, CODEX_IMAGE_NANOS, CODEX_SEARCH_NANOS, modelKey, openAiModelKey, priceAgyNanos, priceNanos, priceOpenAiNanos, type Tokens } from './pricing.js';
import { TailIndex, type TailFile } from './tailindex.js';

export interface UsageRecord extends Tokens {
  /** API 消息 ID：同一条回复在记录里会写多行，按它去重 */
  id: string;
  ts: number;
  model: string;
  /** codex：Codex 的用量（按 OpenAI API 标准价折算）；agy：Antigravity 的用量；没有即 Claude */
  provider?: 'codex' | 'agy';
  /** 按次计费（纳美元）：有它时不按 token 计价（Codex 的图片生成、联网搜索，Claude 的 WebSearch） */
  fixedNanos?: number;
}

/** 用量面板"按模型"里这两项的名称 */
export const CODEX_IMAGE_MODEL = '图片生成';
export const CODEX_SEARCH_MODEL = '联网搜索';
/** Claude 用量里 WebSearch 的名称（和 Codex 的分开统计，不会混在一起） */
export const CLAUDE_SEARCH_MODEL = '联网搜索';

/** 一行记录里的工作目录；不是合法 JSON 或没有 cwd 时为空 */
function lineCwd(line: string): string | null {
  try {
    const d = JSON.parse(line) as { cwd?: unknown };
    return typeof d.cwd === 'string' && d.cwd ? d.cwd : null;
  } catch {
    return null;
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** Claude Code 对话记录目录名：项目路径里每个非字母数字字符换成 "-"。 */
export function encodeProjectDir(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, '-');
}

export function parseLine(line: string): UsageRecord | null {
  const search = line.includes('"searchCount"');
  if (!search && !line.includes('"usage"')) return null;
  let d: {
    type?: string;
    timestamp?: string;
    message?: { id?: string; model?: string; usage?: Record<string, unknown>; content?: unknown };
    toolUseResult?: { searchCount?: unknown };
  };
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (search && d.type === 'user') return parseSearch(d);
  const m = d.message;
  if (d.type !== 'assistant' || !m?.usage || !m.id || !m.model || m.model === '<synthetic>') return null;
  const u = m.usage;
  const cache = (u.cache_creation ?? {}) as Record<string, unknown>;
  return {
    id: m.id,
    ts: Date.parse(d.timestamp ?? '') || 0,
    model: m.model,
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    cacheWrite1h: num(cache.ephemeral_1h_input_tokens),
  };
}

/**
 * WebSearch 的工具结果：按工具调用 ID 去重（续聊、分叉时旧记录会被复制到新文件里），
 * 一次调用里搜了几次就按几次计费。
 */
function parseSearch(d: { timestamp?: string; message?: { content?: unknown }; toolUseResult?: { searchCount?: unknown } }): UsageRecord | null {
  const count = Math.floor(num(d.toolUseResult?.searchCount));
  const content = Array.isArray(d.message?.content) ? (d.message!.content as Array<{ tool_use_id?: unknown }>) : [];
  const toolUseId = content.find((c) => typeof c?.tool_use_id === 'string')?.tool_use_id as string | undefined;
  if (!count || !toolUseId) return null;
  return {
    id: 'claude-search:' + toolUseId,
    ts: Date.parse(d.timestamp ?? '') || 0,
    model: CLAUDE_SEARCH_MODEL,
    fixedNanos: count * CLAUDE_SEARCH_NANOS,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
  };
}

/** 目录名编码后超过这么长时，Claude Code 只留前 200 个字符，后面接一段哈希 */
const MAX_DIR_NAME = 200;

/** 从 ~/.claude/projects 下的对话记录统计用量。 */
export class UsageIndex extends TailIndex<TailFile> {
  constructor(root = join(homedir(), '.claude', 'projects'), store?: string, log?: (message: string) => void) {
    super(root, 4, store, log);
  }

  protected create(base: TailFile) {
    return base;
  }

  protected parse(f: TailFile, line: Buffer) {
    if (f.cwd === null && line.includes('"cwd"')) f.cwd = lineCwd(line.toString('utf8'));
    // 先在原始字节里找关键字，绝大多数行（工具输出、图片）不用解码
    if (!line.includes('"searchCount"') && !(line.includes('"usage"') && line.includes('"assistant"'))) return;
    const r = parseLine(line.toString('utf8'));
    if (r) this.put(f, r);
  }

  /** 这些项目的用量（已经读进来的部分；要最新的先 refresh）。 */
  records(projectPaths: string[]): UsageRecord[] {
    const out = new Map<string, UsageRecord>();
    const projects = projectPaths.map((path) => {
      const base = path.replace(/\/+$/, '') || path;
      const encoded = encodeProjectDir(base);
      return { base, encoded, prefix: encoded.slice(0, MAX_DIR_NAME) + '-' };
    });
    for (const f of this.files.values()) {
      const slash = f.name.indexOf('/');
      if (slash < 0) continue;
      const dir = f.name.slice(0, slash);
      // 在项目子目录里启动的 Claude（比如 Codex 在子目录里调用 claude -p）记在"项目路径-子目录"对应的目录下。
      // 目录名编码有歧义（/ 和 - 都变成 -，/w/p-other 也是这个前缀），按记录里的工作目录确认确实在项目里
      const mine = projects.some(({ base, encoded, prefix }) => dir === encoded || (dir.startsWith(prefix) && f.cwd !== null && (f.cwd === base || f.cwd.startsWith(base + '/'))));
      if (mine) for (const r of f.records.values()) out.set(r.id, r);
    }
    return [...out.values()];
  }
}

/**
 * Codex 的用量：~/.codex/sessions/年/月/日/rollout-*.jsonl，每个文件是一段对话（含子代理），
 * 第一行 session_meta 记着工作目录（CloudCLI 用项目路径启动 Codex），之后每次请求写一行 token_usage_record
 * （按 response_id 去重）；更早的版本只有 token_count 事件，取其中的 last_token_usage、按累计值去重。
 */
interface CodexFile extends TailFile {
  model: string;
  /** 有没有 token_usage_record：有的话不看旧版本的 token_count */
  exact: boolean;
  lastTotal: number;
  /** 最新一次请求占用的上下文（last_token_usage）与模型上下文窗口 */
  context: { used: number; total: number } | null;
}

/** 旧版本的 token_count 记下的用量，ID 以它开头（文件里没有 token_usage_record 时才用） */
const COUNT = 'codex-count:';

type CodexUsage = { input_tokens?: unknown; cached_input_tokens?: unknown; cache_write_input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown };

/** OpenAI 的 input_tokens 含缓存命中与缓存写入，拆开后与 Claude 的口径一致。 */
function codexTokens(u: CodexUsage): Tokens {
  const cacheRead = num(u.cached_input_tokens);
  const cacheWrite = num(u.cache_write_input_tokens);
  return { input: Math.max(0, num(u.input_tokens) - cacheRead - cacheWrite), output: num(u.output_tokens), cacheRead, cacheWrite, cacheWrite1h: 0 };
}

export class CodexUsageIndex extends TailIndex<CodexFile> {
  constructor(root = join(homedir(), '.codex', 'sessions'), store?: string, log?: (message: string) => void) {
    super(root, 4, store, log);
  }

  protected create(base: TailFile): CodexFile {
    return { ...base, model: 'codex', exact: false, lastTotal: 0, context: null };
  }

  protected override provider() {
    return 'codex' as const;
  }

  protected override restart(f: CodexFile) {
    Object.assign(f, { model: 'codex', lastTotal: 0 });
  }

  protected override extra(f: CodexFile) {
    return [f.model, f.exact ? 1 : 0, f.lastTotal, f.context?.used ?? 0, f.context?.total ?? 0];
  }

  protected override restore(f: CodexFile, extra: unknown) {
    const [model, exact, lastTotal, used, total] = extra as [string, number, number, number, number];
    Object.assign(f, { model, exact: exact === 1, lastTotal, context: used ? { used, total } : null });
  }

  protected parse(cache: CodexFile, raw: Buffer) {
    const file = cache.name;
    const tool = raw.includes('"item_completed"') && (raw.includes('"image_gen.generation"') || raw.includes('"web.search"'));
    if (!tool && !raw.includes('"session_meta"') && !raw.includes('"turn_context"') && !raw.includes('"token_')) return;
    let d: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      d = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    const p = d.payload ?? {};
    const ts = Date.parse(d.timestamp ?? '') || 0;
    if (d.type === 'session_meta') {
      // 续接的对话会再写一行较简略的 session_meta，只取第一行的工作目录
      if (cache.cwd === null && typeof p.cwd === 'string') cache.cwd = p.cwd;
    } else if (d.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model) cache.model = p.model;
    } else if (d.type === 'token_usage_record') {
      const usage = p.usage as CodexUsage | undefined;
      if (!usage || typeof usage !== 'object') return;
      const id = typeof p.response_id === 'string' && p.response_id ? p.response_id : `${file}:${ts}`;
      cache.exact = true;
      this.put(cache, { id: 'codex:' + id, ts, model: cache.model, provider: 'codex', ...codexTokens(usage) });
    } else if (d.type === 'event_msg' && p.type === 'item_completed') {
      // 图片生成和联网搜索是 Codex 的扩展工具，记录里没有 token 数，按次计费
      const it = p.item as { type?: unknown; kind?: unknown; id?: unknown; status?: unknown; failure?: unknown; generationId?: unknown } | undefined;
      if (it?.type !== 'Extension') return;
      const ref = (v: unknown) => (typeof v === 'string' && v ? v : `${file}:${ts}`);
      const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
      if (it.kind === 'image_gen.generation') {
        if (it.status !== 'completed' || it.failure) return;
        const id = 'codex-image:' + ref(it.generationId ?? it.id);
        this.put(cache, { id, ts, model: CODEX_IMAGE_MODEL, provider: 'codex', fixedNanos: CODEX_IMAGE_NANOS, ...zero });
      } else if (it.kind === 'web.search') {
        if (it.status !== undefined && it.status !== 'completed') return;
        const id = 'codex-search:' + ref(it.id);
        this.put(cache, { id, ts, model: CODEX_SEARCH_MODEL, provider: 'codex', fixedNanos: CODEX_SEARCH_NANOS, ...zero });
      }
    } else if (d.type === 'event_msg' && p.type === 'token_count') {
      const info = p.info as { total_token_usage?: CodexUsage; last_token_usage?: CodexUsage; model_context_window?: unknown } | null | undefined;
      // 当前上下文 = 最近一次请求的 token 数（与 Codex 自己的上下文提示一致）；total_token_usage 是整段对话的累计
      if (info?.last_token_usage) {
        const last = info.last_token_usage;
        const used = num(last.total_tokens) || num(last.input_tokens) + num(last.output_tokens);
        cache.context = { used, total: num(info.model_context_window) || cache.context?.total || 0 };
      }
      const total = num(info?.total_token_usage?.total_tokens);
      // 同一次请求的 token_count 可能写多遍：累计值没变就是重复
      if (!info?.last_token_usage || total <= cache.lastTotal) return;
      cache.lastTotal = total;
      if (cache.exact) return;
      const id = `${COUNT}${file}:${total}`;
      this.put(cache, { id, ts, model: cache.model, provider: 'codex', ...codexTokens(info.last_token_usage) });
    }
  }

  /**
   * 一段 Codex 对话当前占用的上下文：最近一次请求的 token 数与模型上下文窗口。
   * CloudCLI 报给客户端的是整段对话累计的 token 数，长对话会显示成上限的几十倍，用这个替换。
   */
  async context(threadId: string): Promise<{ used: number; total: number } | undefined> {
    if (!/^[\w-]{8,80}$/.test(threadId)) return undefined;
    const find = () => [...this.files.values()].find((f) => f.name.endsWith(`-${threadId}.jsonl`));
    let f = find();
    if (f) await Promise.race([this.update(f.name), new Promise((r) => setTimeout(r, CONTEXT_WAIT_MS))]);
    else {
      // 刚新建的对话，还没扫到
      await this.refresh(CONTEXT_WAIT_MS);
      f = find();
    }
    const c = f?.context;
    return c && c.used > 0 ? { ...c } : undefined;
  }

  /** 工作目录在这些项目（或其子目录）下的 Codex 用量（已经读进来的部分；要最新的先 refresh）。 */
  records(projectPaths: string[]): UsageRecord[] {
    if (!projectPaths.length) return [];
    const inside = (cwd: string) => projectPaths.some((p) => cwd === p || cwd.startsWith(p.endsWith('/') ? p : p + '/'));
    const out = new Map<string, UsageRecord>();
    for (const f of this.files.values()) {
      if (f.cwd === null || !inside(f.cwd)) continue;
      for (const r of f.records.values()) if (!f.exact || !r.id.startsWith(COUNT)) out.set(r.id, r);
    }
    return [...out.values()];
  }
}

/** 打开对话时最多等这么久；没读到就先用 CloudCLI 给的数 */
const CONTEXT_WAIT_MS = 2_000;

export interface UsageTotals extends Tokens {
  requests: number;
  costUsd: number;
  costCny: number;
}

export interface UsageSummary {
  rate: number;
  days: number;
  totals: UsageTotals;
  today: UsageTotals;
  last7: UsageTotals;
  byModel: Array<UsageTotals & { model: string; priced: boolean }>;
  byDay: Array<UsageTotals & { date: string }>;
  unpricedModels: string[];
}

const empty = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, requests: 0, costUsd: 0, costCny: 0 });

function add(t: UsageTotals, r: UsageRecord, nanos: number, rate: number) {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.cacheWrite1h += r.cacheWrite1h;
  t.requests += 1;
  t.costUsd += nanos / 1e9;
  t.costCny += (nanos / 1e9) * rate;
}

/** 日期按客户端时区划分（tzOffsetMinutes 与 Date#getTimezoneOffset 同号，北京时间为 -480）。 */
export function summarize(records: UsageRecord[], opts: { days: number; rate: number; tzOffsetMinutes: number; now?: number }): UsageSummary {
  const now = opts.now ?? Date.now();
  const shift = -opts.tzOffsetMinutes * 60_000;
  const dayOf = (ts: number) => new Date(ts + shift).toISOString().slice(0, 10);
  const today = dayOf(now);
  const since = now - opts.days * 86_400_000;
  const since7 = now - 7 * 86_400_000;
  const totals = empty();
  const t1 = empty();
  const t7 = empty();
  const models = new Map<string, UsageTotals & { model: string; priced: boolean }>();
  const days = new Map<string, UsageTotals & { date: string }>();
  for (let i = opts.days - 1; i >= 0; i--) {
    const date = dayOf(now - i * 86_400_000);
    days.set(date, { ...empty(), date });
  }
  const unpriced = new Set<string>();
  for (const r of records) {
    if (r.ts < since) continue;
    // Codex 实际用的是 ChatGPT 订阅；这里按 OpenAI API 标准价折算，便于和 Claude 对比
    const nanos = r.fixedNanos ?? (r.provider === 'codex' ? priceOpenAiNanos(r.model, r) : r.provider === 'agy' ? priceAgyNanos(r.model, r) : priceNanos(r.model, r));
    if (nanos === null) unpriced.add(r.model);
    const cost = nanos ?? 0;
    add(totals, r, cost, opts.rate);
    if (r.ts >= since7) add(t7, r, cost, opts.rate);
    if (dayOf(r.ts) === today) add(t1, r, cost, opts.rate);
    const key = r.provider === 'codex' ? openAiModelKey(r.model) : modelKey(r.model);
    if (!models.has(key)) models.set(key, { ...empty(), model: key, priced: nanos !== null });
    add(models.get(key)!, r, cost, opts.rate);
    const d = days.get(dayOf(r.ts));
    if (d) add(d, r, cost, opts.rate);
  }
  return {
    rate: opts.rate,
    days: opts.days,
    totals,
    today: t1,
    last7: t7,
    byModel: [...models.values()].sort((a, b) => b.costUsd - a.costUsd),
    byDay: [...days.values()],
    unpricedModels: [...unpriced],
  };
}
