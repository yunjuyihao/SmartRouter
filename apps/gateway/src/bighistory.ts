/**
 * 超大 Claude 对话的记录：网关自己从文件末尾往前读，不经过 CloudCLI。
 *
 * 客户端每次只要最后一页，但 CloudCLI 会先把整个 .jsonl 读进内存再截取，几百 MB 的对话会把它的内存撑爆，
 * 所有人正在跑的任务一起中断。记录文件只追加，所以这里只读末尾够用的一段，往上翻时再接着往前读；
 * 读过的部分（去掉图片等大块内容）留在内存里，下次只读新增的几行。
 *
 * 消息的字段、ID、隐藏规则照 CloudCLI 1.37（AGPL-3.0）的 claude-sessions.provider.js、message-unification.js 移植，
 * 小于阈值的对话仍由 CloudCLI 读取，两边的结果必须一致：升级 CloudCLI 后要拿同一份记录重新核对。
 * 客户端用不到的子代理时间线、工作流详情、toolUseResult 不返回。
 */
import { open, stat, type FileHandle } from 'node:fs/promises';

/** 记录文件到这个大小就由网关读取 */
export const BIG_TRANSCRIPT_BYTES = 128 * 1024 * 1024;

type Json = Record<string, unknown>;
type Part = Json & { type?: string };

/** 一行记录里显示要用到的部分 */
interface Row {
  /** 这一行在文件里的位置：图片不留在内存里，要显示时按位置重新读 */
  at: number;
  len: number;
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string;
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isSidechain?: boolean;
  leafUuid?: string;
  explicit?: boolean;
  /** queue-operation 的正文 */
  content?: string;
  compactMetadata?: Json;
  message?: { role?: string; model?: string; usage?: Json; content?: string | Part[] };
  /** 工具的结构化结果里会影响显示的几项 */
  result?: Json;
}

type Message = Json & { id: string; kind: string; toolId?: string; toolName?: string; toolInput?: unknown; toolResult?: { content: string; isError: boolean }; images?: unknown[] };

export interface HistoryPage {
  messages: Json[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number;
  tokenUsage: Json;
}

interface Window {
  ino: number;
  /** rows 覆盖的字节范围 [start, end)，两端都在行首 */
  start: number;
  end: number;
  /** end 之前的最后几个字节：文件被改写过就对不上，整段重读 */
  mark: Buffer;
  rows: Row[];
  weight: number;
  usedAt: number;
}

export interface BigHistoryOptions {
  /** 第一次往前读多少，不够再翻倍 */
  stepBytes?: number;
  /** 内存里最多留多少（所有对话合计，估算值） */
  keepBytes?: number;
  /** 多久没人看就丢掉 */
  keepMs?: number;
}

const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const text = (v: unknown): string => (typeof v === 'string' && v.trim() ? v : '');

const MAX_OUTPUT = 40_000;
/** 只留开头。V8 的 slice 会一直引用原来的整个字符串，所以要真正复制一份 */
function truncateOutput(value: string): string {
  if (value.length <= MAX_OUTPUT) return value;
  const head = Buffer.from(value.slice(0, MAX_OUTPUT), 'utf16le').toString('utf16le');
  return `${head}\n… ${value.length - MAX_OUTPUT} more characters`;
}

// ---------- 读取一行 ----------

const LINKED = new Set(['user', 'assistant', 'attachment', 'system', 'progress']);

function lightPart(p: Part): Part {
  switch (p?.type) {
    case 'text':
      return { type: 'text', text: p.text };
    case 'thinking':
      return { type: 'thinking', thinking: p.thinking };
    case 'tool_use':
      return { type: 'tool_use', id: p.id, name: p.name, input: p.input };
    case 'tool_result':
      return { type: 'tool_result', tool_use_id: p.tool_use_id, is_error: p.is_error, content: truncateOutput(typeof p.content === 'string' ? p.content : (JSON.stringify(p.content) ?? '')) };
    case 'image': {
      const s = obj(p.source);
      return { type: 'image', ok: s?.type === 'base64' && typeof s.data === 'string' };
    }
    default:
      return { type: p?.type };
  }
}

/** 解析一行，只留显示要用的；与显示、分支无关的行返回 undefined */
function lightRow(line: string, at: number, len: number, providerSessionId: string): Row | undefined {
  let d: Json;
  try {
    d = JSON.parse(line) as Json;
  } catch {
    return undefined; // 正在写的半行
  }
  if (!obj(d) || d.sessionId !== providerSessionId) return undefined;
  const type = str(d.type);
  // api-request-blob 之类的行也带 message，但不是对话内容
  if (d.message != null && type !== 'user' && type !== 'assistant') return undefined;
  const row: Row = { at, len, type, uuid: str(d.uuid), parentUuid: str(d.parentUuid), timestamp: str(d.timestamp) };
  if (d.isSidechain === true) row.isSidechain = true;
  if (type === 'last-prompt') return { ...row, leafUuid: str(d.leafUuid), explicit: d.explicit === true };
  if (type === 'queue-operation') return typeof d.content === 'string' ? { ...row, content: d.content } : undefined;
  if (!type || !LINKED.has(type)) return undefined;
  if (type === 'system') {
    row.subtype = str(d.subtype);
    if (row.subtype === 'compact_boundary') row.compactMetadata = obj(d.compactMetadata) ?? obj(d.compact_metadata);
    return row;
  }
  const m = obj(d.message);
  if (!m) return row;
  if (d.isMeta === true) row.isMeta = true;
  if (d.isCompactSummary === true) row.isCompactSummary = true;
  row.message = {
    role: str(m.role),
    content: typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? (m.content as Part[]).map(lightPart) : undefined,
    ...(type === 'assistant' ? { model: str(m.model), usage: obj(m.usage) } : {}),
  };
  const r = obj(d.toolUseResult);
  if (r) {
    const kept: Json = {};
    for (const k of ['agentId', 'status', 'backgroundTaskId', 'isAsync', 'answers', 'tasks', 'task']) if (r[k] !== undefined) kept[k] = r[k];
    if (Object.keys(kept).length) row.result = kept;
  }
  return row;
}

// ---------- 改过的消息：只留现在这条分支 ----------

function isUserPrompt(row: Row): boolean {
  if (row.type !== 'user' || row.isMeta || row.isCompactSummary) return false;
  const c = row.message?.content;
  return Array.isArray(c) ? c.some((p) => p.type === 'text' || p.type === 'image') : typeof c === 'string' && c.length > 0;
}

/** 下次续聊会走的那条链上的所有 uuid（与 Claude Code 自己的规则一致） */
function resumePath(rows: Row[]): Set<string> {
  const chat = new Map<string, Row>();
  const progress = new Map<string, string | undefined>();
  const parentOf = (row: Row) => (row.parentUuid && progress.has(row.parentUuid) ? progress.get(row.parentUuid) : row.parentUuid);
  let newest: string | undefined;
  let stamped: string | undefined;
  let explicit = false;
  for (const row of rows) {
    if (row.type === 'progress' && row.uuid) {
      progress.set(row.uuid, parentOf(row));
    } else if (row.uuid && (row.type === 'user' || row.type === 'assistant' || row.type === 'attachment' || row.type === 'system')) {
      chat.set(row.uuid, row);
      if (!row.isSidechain) {
        newest = row.uuid;
        explicit = false;
      }
      if (row.subtype === 'compact_boundary') {
        stamped = undefined;
        explicit = false;
      }
    } else if (row.type === 'last-prompt' && row.leafUuid) {
      explicit = row.explicit === true || (explicit && row.leafUuid === stamped);
      stamped = row.leafUuid;
    }
  }
  const chain = (leaf: string | undefined) => {
    const seen = new Set<string>();
    for (let at = leaf; at && chat.has(at) && !seen.has(at); at = parentOf(chat.get(at)!)) seen.add(at);
    return seen;
  };
  let leaf = stamped && chat.has(stamped) ? stamped : undefined;
  if (leaf && !explicit && newest && newest !== leaf && chain(newest).has(leaf)) leaf = newest;
  return chain(leaf ?? newest);
}

function dropSuperseded(rows: Row[]): Row[] {
  const siblings = new Map<string, Row[]>();
  for (const row of rows) {
    if (!row.parentUuid || !isUserPrompt(row)) continue;
    const list = siblings.get(row.parentUuid);
    if (list) list.push(row);
    else siblings.set(row.parentUuid, [row]);
  }
  const forks = [...siblings.values()].filter((s) => s.length > 1);
  if (!forks.length) return rows;
  const live = resumePath(rows);
  const newest = new Map<string, number>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!row.uuid) continue;
    const at = newest.get(row.uuid) ?? i;
    newest.set(row.uuid, at);
    if (row.parentUuid && (newest.get(row.parentUuid) ?? -1) < at) newest.set(row.parentUuid, at);
  }
  const at = (row: Row) => (row.uuid ? (newest.get(row.uuid) ?? -1) : -1);
  const dropped = new Set<string>();
  for (const fork of forks) {
    const keep = fork.find((r) => r.uuid && live.has(r.uuid)) ?? fork.reduce((a, b) => (at(b) > at(a) ? b : a));
    for (const row of fork) if (row !== keep && row.uuid) dropped.add(row.uuid);
  }
  if (!dropped.size) return rows;
  for (const row of rows) if (row.parentUuid && row.uuid && dropped.has(row.parentUuid)) dropped.add(row.uuid);
  return rows.filter((row) => !row.uuid || !dropped.has(row.uuid));
}

// ---------- 后台任务：结果合并到启动它的那次工具调用 ----------

const tagged = (s: string, tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(s)?.[1];

function notificationTexts(row: Row): string[] {
  if (row.type === 'queue-operation') return row.content === undefined ? [] : [row.content];
  if (row.message?.role !== 'user') return [];
  const c = row.message.content;
  if (typeof c === 'string') return [c];
  return Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => String(p.text ?? '')) : [];
}

/** 工具结果要换成的内容（按行）、要隐藏的行。atStart：rows 是从文件开头起的完整记录 */
function foldBackground(rows: Row[], atStart: boolean): { replace: Map<Row, string>; hide: Set<string> } {
  const notes = new Map<string, { uuids: string[]; answer: string }>();
  for (const row of rows) {
    for (const t of notificationTexts(row)) {
      if (!t.trimStart().startsWith('<task-notification>')) continue;
      const id = tagged(t, 'tool-use-id')?.trim();
      if (!id) continue;
      const uuids = notes.get(id)?.uuids ?? [];
      if (row.uuid) uuids.push(row.uuid);
      notes.set(id, { uuids, answer: tagged(t, 'result')?.trim() || tagged(t, 'summary')?.trim() || '' });
    }
  }
  const replace = new Map<Row, string>();
  const hide = new Set<string>();
  const calls = new Set<string>();
  for (const row of rows) {
    const c = row.message?.content;
    const r = row.result;
    if (!Array.isArray(c)) continue;
    const toolUseId = c.find((p) => p.type === 'tool_result' && typeof p.tool_use_id === 'string')?.tool_use_id as string | undefined;
    if (toolUseId) calls.add(toolUseId);
    if (!r) continue;
    const launch = r.agentId ? 'agent' : r.status === 'async_launched' ? 'workflow' : str(r.backgroundTaskId) ? 'bash' : undefined;
    if (!launch) continue;
    const note = toolUseId ? notes.get(toolUseId) : undefined;
    if (note) {
      replace.set(row, note.answer);
      for (const u of note.uuids) hide.add(u);
    } else if (launch !== 'bash' && (launch !== 'agent' || r.isAsync === true)) replace.set(row, ''); // 启动回执是内部信息，不给用户看
  }
  // 启动它的那次调用在更早、还没读到的部分：通知同样不该单独显示
  if (!atStart) for (const [id, note] of notes) if (!calls.has(id)) for (const u of note.uuids) hide.add(u);
  return { replace, hide };
}

// ---------- 一行记录 → 界面消息 ----------

const INTERNAL = ['<system-reminder>', 'Caveat:', '[Request interrupted', 'Base directory for this skill:'];
const isInternal = (s: string) => INTERNAL.some((p) => s.startsWith(p));

function unwrapPasted(s: string): string {
  let hit = false;
  const out = s.replace(/<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>/g, (_m, _id, body: string) => {
    hit = true;
    return body;
  });
  return hit ? out.replace(/^[\r\n]+|[\r\n]+$/g, '') : s;
}

function parseFiles(s: string): { text: string; files: Array<{ path: string; name?: string }> } {
  if (!s.includes('<files_input>')) return { text: s, files: [] };
  const last = [...s.matchAll(/\s*<files_input>([\s\S]*?)<\/files_input>\s*/g)].at(-1);
  if (!last) return { text: s, files: [] };
  const files: Array<{ path: string; name?: string }> = [];
  for (const m of last[1]!.matchAll(/\d+\.\s+(.+?)(?=\s+\d+\.\s+|\s*$)/g)) {
    let entry = m[1]!.trim();
    const named = /\(original name: ([^)]*)\)\s*$/.exec(entry);
    if (named) entry = entry.slice(0, named.index).trim();
    const path = entry.replace(/\\/g, '/');
    const name = named?.[1]!.trim();
    if (path) files.push(name ? { path, name } : { path });
  }
  return { text: (s.slice(0, last.index) + '\n' + s.slice(last.index + last[0].length)).trim(), files };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[ -/]*[0-~]/g;

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : `${n}`);
const duration = (ms: number) => {
  const s = Math.round(ms / 1_000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

function compactMessage(row: Row): Json {
  const d = row.compactMetadata ?? {};
  const n = (a: string, b: string) => Number(d[a] ?? d[b]) || 0;
  const trigger = d.trigger === 'manual' ? 'manual' : 'auto';
  const [preTokens, postTokens, durationMs] = [n('pre_tokens', 'preTokens'), n('post_tokens', 'postTokens'), n('duration_ms', 'durationMs')];
  const said = ['Compacted', trigger];
  if (preTokens) said.push(postTokens ? `${tokens(preTokens)} → ${tokens(postTokens)} tokens` : `${tokens(preTokens)} tokens`);
  if (durationMs) said.push(duration(durationMs));
  return { kind: 'text', role: 'assistant', content: said.join(' · '), compact: { phase: 'done', trigger, preTokens, postTokens, durationMs } };
}

/** replaced：这一行的工具结果要换成的内容（后台任务） */
function messagesOf(row: Row, replaced: string | undefined): Message[] {
  const base = row.uuid ?? `claude_${row.at}`;
  const out: Message[] = [];
  const add = (id: string, fields: Json) => {
    const m = { ...fields, id, timestamp: row.timestamp ?? new Date(0).toISOString(), provider: 'claude' } as Json as Message;
    if (m.role === 'user') {
      m.content = unwrapPasted(String(m.content ?? ''));
      if (row.uuid) m.transcriptAnchorId = row.uuid;
    }
    out.push(m);
  };
  if (row.type === 'system') {
    if (row.subtype === 'compact_boundary') add(`${base}_compact`, compactMessage(row));
    return out;
  }
  const role = row.message?.role;
  const c = row.message?.content;
  if (!c) return out;
  if (role === 'user' && !row.isMeta) {
    if (Array.isArray(c)) {
      // 图片先占位，取到这一页时再按位置读出来
      const images = c.filter((p) => p.type === 'image' && p.ok).map(() => null);
      let imagesDone = !images.length;
      let filesDone = false;
      c.forEach((p, i) => {
        if (p.type === 'tool_result') add(`${base}_tr_${String(p.tool_use_id)}`, { kind: 'tool_result', toolId: p.tool_use_id, content: replaced ?? p.content, isError: Boolean(p.is_error) });
        else if (p.type === 'text') {
          const { text: said, files } = parseFiles(String(p.text || ''));
          if ((!said && !files.length) || isInternal(said)) return;
          add(`${base}_text_${i}`, { kind: 'text', role: 'user', content: said, ...(imagesDone ? {} : { images }), ...(!filesDone && files.length ? { files } : {}) });
          imagesDone = true;
          filesDone ||= files.length > 0;
        }
      });
      if (!imagesDone) add(`${base}_images`, { kind: 'text', role: 'user', content: '', images });
      return out;
    }
    if (row.isCompactSummary && c.trim()) {
      add(base, { kind: 'text', role: 'assistant', content: c, isCompactSummary: true });
      return out;
    }
    const [name, message, args] = [tagged(c, 'command-name'), tagged(c, 'command-message'), tagged(c, 'command-args')];
    if (name !== undefined || message !== undefined || args !== undefined) {
      const command = name?.trim() || message?.trim();
      const shown = command && args?.trim() ? `${command} ${args.trim()}` : command;
      if (shown) add(base, { kind: 'text', role: 'user', content: shown, commandName: name ?? '', commandMessage: message ?? '', commandArgs: args ?? '', isLocalCommand: true });
      return out;
    }
    const stdout = tagged(c, 'local-command-stdout');
    if (stdout !== undefined) {
      const shown = stdout.replace(ANSI, '').trim();
      if (shown) add(base, { kind: 'text', role: 'assistant', content: shown, isLocalCommandStdout: true });
      return out;
    }
    const { text: said, files } = parseFiles(c);
    if ((said || files.length) && !isInternal(said)) add(base, { kind: 'text', role: 'user', content: said, ...(files.length ? { files } : {}) });
    return out;
  }
  if (role === 'assistant') {
    const named = row.message!.model?.trim();
    const model = named && !(named.startsWith('<') && named.endsWith('>')) ? { model: named } : {};
    if (typeof c === 'string') {
      add(base, { kind: 'text', role: 'assistant', content: c, ...model });
      return out;
    }
    c.forEach((p, i) => {
      if (p.type === 'text' && p.text) add(`${base}_${i}`, { kind: 'text', role: 'assistant', content: p.text, ...model });
      else if (p.type === 'tool_use') add(`${base}_${i}`, { kind: 'tool_use', toolName: p.name, toolInput: p.input, toolId: p.id });
      else if (p.type === 'thinking' && p.thinking) add(`${base}_${i}`, { kind: 'thinking', content: p.thinking });
    });
  }
  return out;
}

// ---------- 待办清单与提问：换成界面认得的统一形式 ----------

const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

function answerText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(', ');
  const r = obj(v);
  return r ? answerText(r.answers) : '';
}

function unifyAsk(m: Message, result: Json | undefined) {
  const input = obj(m.toolInput);
  if (!input || !Array.isArray(input.questions)) return;
  let raw = obj(result?.answers);
  const content = m.toolResult?.content ?? '';
  if (!raw && content.trim().startsWith('{')) {
    try {
      raw = obj(obj(JSON.parse(content.trim()))?.answers);
    } catch {
      /* 不是 JSON */
    }
  }
  if (!raw && content.includes('questions have been answered')) {
    const said = [...content.matchAll(/"([^"]+)"\s*=\s*"([^"]*)"/g)].map((x) => [x[1]!, x[2]!]);
    if (said.length) raw = Object.fromEntries(said);
  }
  if (!raw) return;
  const byId = new Map((input.questions as unknown[]).map((q) => [text(obj(q)?.id), text(obj(q)?.question)]));
  const answers: Json = {};
  for (const [k, v] of Object.entries(raw)) {
    const labels = answerText(v);
    if (labels) answers[byId.get(k) || k] = labels;
  }
  m.toolInput = { ...input, answers };
}

interface Task {
  id: string;
  content: string;
  status: string;
  activeForm?: string;
}
const taskStatus = (v: unknown) => (v === 'in_progress' || v === 'completed' ? v : 'pending');

class Checklist {
  private entries = new Map<string, Task>();
  /** partial：前面还有没读到的记录，更早建的任务只知道编号 */
  private readonly partial: boolean;
  constructor(partial: boolean) {
    this.partial = partial;
  }

  apply(m: Message, result: Json | undefined): Task[] {
    const input = obj(m.toolInput) ?? {};
    const listed = result?.tasks;
    const single = obj(result?.task);
    if (Array.isArray(listed)) {
      const known = this.entries;
      this.entries = new Map();
      for (const t of listed) this.put(obj(t), '', known.get(text(obj(t)?.id))?.activeForm ?? '');
    } else if (single) this.put(single, text(input.subject), text(input.activeForm));
    else {
      const id = text(input.taskId) || text(m.toolId);
      if (id) {
        const old = this.entries.get(id);
        this.entries.set(id, {
          id,
          content: text(input.subject) || old?.content || (this.partial ? `任务 #${id}` : id),
          status: input.status === undefined ? (old?.status ?? 'pending') : taskStatus(input.status),
          activeForm: text(input.activeForm) || old?.activeForm,
        });
      }
    }
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  private put(task: Json | undefined, content: string, activeForm: string) {
    const id = text(task?.id);
    if (!task || !id) return;
    const old = this.entries.get(id);
    this.entries.set(id, {
      id,
      content: text(task.subject) || content || old?.content || id,
      status: task.status === undefined ? (old?.status ?? 'pending') : taskStatus(task.status),
      activeForm: activeForm || old?.activeForm,
    });
  }
}

const checklistSignature = (m: Message) => {
  const todos = obj(m.toolInput)?.todos;
  return Array.isArray(todos) ? JSON.stringify(todos.map((t) => [text(obj(t)?.content), taskStatus(obj(t)?.status)])) : '';
};

/** 一段记录 → 界面上显示的全部消息，按时间先后。imageRows：带图片的消息来自哪一行 */
function transcript(all: Row[], atStart: boolean): { messages: Message[]; imageRows: Map<Message, Row> } {
  const rows = dropSuperseded(all);
  const { replace, hide } = foldBackground(rows, atStart);
  const time = (r: Row) => new Date(r.timestamp || 0).getTime();
  const shown = rows.filter((r) => (r.message || r.subtype === 'compact_boundary') && !hide.has(r.uuid ?? '')).sort((a, b) => time(a) - time(b));
  const imageRows = new Map<Message, Row>();
  const results = new Map<string, { content: string; isError: boolean; result?: Json }>();
  const list: Message[] = [];
  for (const row of shown) {
    const replaced = replace.get(row);
    if (row.message?.role === 'user' && Array.isArray(row.message.content)) {
      for (const p of row.message.content) if (p.type === 'tool_result' && p.tool_use_id) results.set(String(p.tool_use_id), { content: replaced === undefined ? String(p.content) : truncateOutput(replaced), isError: Boolean(p.is_error), result: row.result });
    }
    for (const m of messagesOf(row, replaced)) {
      if (m.images) imageRows.set(m, row);
      list.push(m);
    }
  }
  const checklist = new Checklist(!atStart);
  for (const m of list) {
    if (m.kind !== 'tool_use') continue;
    const r = m.toolId ? results.get(m.toolId) : undefined;
    if (r) m.toolResult = { content: r.content, isError: r.isError };
    if (m.toolName === 'AskUserQuestion') unifyAsk(m, r?.result);
    else if (m.toolName && TASK_TOOLS.has(m.toolName)) {
      m.toolInput = { todos: checklist.apply(m, r?.result) };
      m.toolName = 'TodoWrite';
    }
  }
  // 连着几次更新清单只留最后一次；和上次显示的一样就不再显示
  const superseded = new Set<Message>();
  let last: Message | undefined;
  let kept: string | undefined;
  for (const m of list) {
    if (m.kind === 'tool_result') continue;
    if (m.kind !== 'tool_use' || m.toolName !== 'TodoWrite') {
      last = undefined;
      continue;
    }
    const signature = checklistSignature(m);
    if (signature === kept) {
      superseded.add(m);
      continue;
    }
    if (last) superseded.add(last);
    last = m;
    kept = signature;
  }
  return { messages: list.filter((m) => !superseded.has(m) && !(m.kind === 'tool_result' && m.toolId)), imageRows };
}

/** 最近一次请求占用的上下文（子代理的不算） */
function usageOf(rows: Row[], contextWindow: (model: string | undefined) => number): Json {
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  let [input, output, cacheRead, cacheCreation] = [0, 0, 0, 0];
  let model: string | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { type, isSidechain, message } = rows[i]!;
    const u = type === 'assistant' && !isSidechain ? message?.usage : undefined;
    if (!u) continue;
    const [read, creation] = [n(u.cache_read_input_tokens), n(u.cache_creation_input_tokens)];
    const [i0, o0] = [n(u.input_tokens) + read + creation, n(u.output_tokens)];
    if (!i0 && !o0) continue;
    [input, output, cacheRead, cacheCreation, model] = [i0, o0, read, creation, message!.model];
    break;
  }
  return { used: input + output, total: contextWindow(model), inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: cacheCreation, cacheTokens: cacheRead + cacheCreation, breakdown: { input, output } };
}

// ---------- 读文件 ----------

/** 多读这么多条才认为够一页：窗口最前面的几条可能缺上文（例如连续的清单还没合并） */
const EDGE = 20;
const MAX_STEP = 32 * 1024 * 1024;
const MARK = 64;
/** 连续解析这么多就让出一次，别的请求不用干等 */
const SLICE = 2 * 1024 * 1024;

async function readAt(file: FileHandle, from: number, to: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(to - from);
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await file.read(buf, got, buf.length - got, from + got);
    if (!bytesRead) throw new Error('对话记录在读取时变短了');
    got += bytesRead;
  }
  return buf;
}

async function parseLines(buf: Buffer, base: number, providerSessionId: string): Promise<{ rows: Row[]; weight: number }> {
  const rows: Row[] = [];
  let weight = 0;
  let since = 0;
  for (let from = 0; from < buf.length; ) {
    let to = buf.indexOf(10, from);
    if (to < 0) to = buf.length;
    const len = to - from;
    if (len > 1) {
      const row = lightRow(buf.toString('utf8', from, to), base + from, len, providerSessionId);
      if (row) {
        rows.push(row);
        weight += 300 + (len < 50_000 ? len : JSON.stringify(row).length);
      }
    }
    from = to + 1;
    since += len;
    if (since > SLICE) {
      since = 0;
      await new Promise((r) => setImmediate(r));
    }
  }
  return { rows, weight };
}

export class BigHistory {
  private readonly windows = new Map<string, Window>();
  /** 一次只读一个文件：多台设备同时打开也不会叠加内存 */
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private readonly step: number;
  private readonly keepBytes: number;
  private readonly keepMs: number;

  constructor(opts: BigHistoryOptions = {}) {
    this.step = opts.stepBytes ?? 4 * 1024 * 1024;
    this.keepBytes = opts.keepBytes ?? 48 * 1024 * 1024;
    this.keepMs = opts.keepMs ?? 10 * 60_000;
  }

  /** 从最新一条往前跳过 offset 条，取 limit 条（与 CloudCLI 的翻页方式一致） */
  page(path: string, ids: { sessionId: string; providerSessionId: string }, limit: number, offset: number, contextWindow: (model: string | undefined) => number): Promise<HistoryPage> {
    const run = this.queue.then(() => this.read(path, ids, limit, offset, contextWindow));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async read(path: string, ids: { sessionId: string; providerSessionId: string }, limit: number, offset: number, contextWindow: (model: string | undefined) => number): Promise<HistoryPage> {
    const file = await open(path, 'r');
    try {
      const w = await this.windowOf(path, file, ids.providerSessionId);
      let t = transcript(w.rows, w.start === 0);
      for (let step = this.step; w.start > 0 && t.messages.length < offset + limit + EDGE; step = Math.min(step * 2, MAX_STEP)) {
        await this.extendHead(w, file, step, ids.providerSessionId);
        t = transcript(w.rows, w.start === 0);
      }
      const end = Math.max(0, t.messages.length - offset);
      const start = Math.max(0, end - limit);
      const messages: Json[] = [];
      for (const m of t.messages.slice(start, end)) {
        const row = t.imageRows.get(m);
        messages.push({ ...m, sessionId: ids.sessionId, ...(row ? { images: await this.imagesOf(file, row) } : {}) });
      }
      const hasMore = start > 0 || w.start > 0;
      // 没读完就不知道一共多少条：报已给出的条数，客户端只显示"加载更早的消息"，不显示剩余条数
      return { messages, total: w.start === 0 ? t.messages.length : offset + messages.length, hasMore, offset, limit, tokenUsage: usageOf(w.rows, contextWindow) };
    } catch (error) {
      this.windows.delete(path); // 可能只读了一半，下次重新来
      throw error;
    } finally {
      await file.close();
      this.evict();
    }
  }

  /** 已读过的部分接上新增的几行；没读过、或文件被改写过就从末尾重新开始 */
  private async windowOf(path: string, file: FileHandle, providerSessionId: string): Promise<Window> {
    const { ino, size } = await file.stat();
    let w = this.windows.get(path);
    if (w && (w.ino !== ino || size < w.end || size - w.end > MAX_STEP || !(await readAt(file, w.end - w.mark.length, w.end)).equals(w.mark))) w = undefined;
    if (!w) w = { ino, start: size, end: size, mark: Buffer.alloc(0), rows: [], weight: 0, usedAt: 0 };
    this.windows.set(path, w);
    w.usedAt = Date.now();
    if (w.rows.length === 0 && w.start === size) {
      // 第一次：最后一行可能还没写完，只认到最后一个换行；整行已经完整但没有换行的也算
      await this.extendHead(w, file, this.step, providerSessionId);
      if (w.end > 0) w.mark = await readAt(file, Math.max(0, w.end - MARK), w.end);
      return w;
    }
    if (size > w.end) {
      const buf = await readAt(file, w.end, size);
      const used = completeLength(buf);
      const { rows, weight } = await parseLines(buf.subarray(0, used), w.end, providerSessionId);
      for (const r of rows) w.rows.push(r);
      w.weight += weight;
      w.end += used;
      w.mark = await readAt(file, Math.max(0, w.end - MARK), w.end);
    }
    return w;
  }

  /** 再往前读至少一整行，最多 step 字节（一行比 step 还长就加倍） */
  private async extendHead(w: Window, file: FileHandle, step: number, providerSessionId: string): Promise<void> {
    const first = w.start === w.end && w.rows.length === 0;
    for (let size = step; w.start > 0; size *= 2) {
      const from = Math.max(0, w.start - size);
      let buf = await readAt(file, from, w.start);
      if (first) {
        // 只有这一次会碰到文件末尾没写完的行
        const used = completeLength(buf);
        if (used < buf.length) {
          buf = buf.subarray(0, used);
          if (!buf.length && from > 0) continue;
          w.end = from + used;
        }
      }
      const cut = from === 0 ? 0 : buf.indexOf(10) + 1;
      // cut 为 0：这一段里连一个换行都没有；等于长度：只有末尾一个换行，整行的开头还在前面
      if (from > 0 && (cut === 0 || cut === buf.length)) continue;
      const { rows, weight } = await parseLines(buf.subarray(cut), from + cut, providerSessionId);
      w.rows = rows.concat(w.rows);
      w.weight += weight;
      w.start = from + cut;
      return;
    }
  }

  private async imagesOf(file: FileHandle, row: Row): Promise<unknown[]> {
    const line = JSON.parse((await readAt(file, row.at, row.at + row.len)).toString('utf8')) as { message?: { content?: Part[] } };
    const out: unknown[] = [];
    for (const p of line.message?.content ?? []) {
      const s = p?.type === 'image' ? obj(p.source) : undefined;
      if (s?.type === 'base64' && typeof s.data === 'string') out.push({ data: `data:${typeof s.media_type === 'string' ? s.media_type : 'image/png'};base64,${s.data}` });
    }
    return out;
  }

  private evict() {
    clearTimeout(this.timer);
    const now = Date.now();
    let total = 0;
    for (const [path, w] of [...this.windows].sort((a, b) => b[1].usedAt - a[1].usedAt)) {
      total += w.weight;
      if (total > this.keepBytes || now - w.usedAt > this.keepMs) this.windows.delete(path);
    }
    if (this.windows.size) this.timer = setTimeout(() => this.evict(), this.keepMs + 1000).unref();
  }
}

/** 到最后一个完整行为止的长度：末尾没有换行、但已经是完整 JSON 的那一行也算 */
function completeLength(buf: Buffer): number {
  const nl = buf.lastIndexOf(10) + 1;
  if (nl === buf.length) return nl;
  try {
    JSON.parse(buf.toString('utf8', nl));
    return buf.length;
  } catch {
    return nl;
  }
}

/** 文件大小；不存在返回 0 */
export const sizeOf = (path: string): Promise<number> => stat(path).then((s) => (s.isFile() ? s.size : 0), () => 0);
