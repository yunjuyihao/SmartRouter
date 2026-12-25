import type { Frame } from './types';

/** 用户消息里的附件：preview 是能直接显示的图片地址（本地预览或 data URL），path 是服务器上的文件（据此取缩略图） */
export type UserAttachment = { name: string; kind: 'image' | 'file'; preview?: string; path?: string };

/** 界面上的一条消息。历史记录与实时事件都归一到这几种。 */
export type ChatItem =
  | {
      type: 'user';
      id: string;
      text: string;
      pending?: boolean;
      clientMessageId?: string;
      attachments?: UserAttachment[];
      /** 插话：运行中补充的信息（pending 表示还没送到 Claude） */
      interject?: boolean;
      at?: number;
    }
  | { type: 'assistant'; id: string; text: string; model?: string; at?: number }
  | { type: 'thinking'; id: string; text: string }
  | { type: 'tool'; id: string; toolId?: string; name: string; input: unknown; result?: { content: string; isError: boolean } }
  | { type: 'notice'; id: string; text: string; level: 'info' | 'error' }
  /** 上下文压缩（/compact 或自动压缩）：进行中 / 完成 / 失败 */
  | { type: 'compact'; id: string; phase: 'running' | 'done' | 'failed'; trigger?: 'manual' | 'auto'; preTokens?: number; postTokens?: number; durationMs?: number; error?: string }
  /** 压缩后 Claude 接着用的摘要（CloudCLI 以助手消息形式给出） */
  | { type: 'summary'; id: string; text: string };

export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: unknown;
}

/** 这一轮结束后仍在运行的后台任务（后台命令、子代理、工作流）。 */
export interface BackgroundTask {
  taskId: string;
  taskType?: string;
  description?: string;
  workflowName?: string;
}

/** key = 自己的名额用完；server = 整台服务器这一类满了；memory = 服务器内存紧张 */
export interface QueueInfo {
  reason: 'key' | 'server' | 'memory';
  provider: string;
  active: number;
  max: number;
}

/** 排队提示：为什么在排、什么时候会开始 */
export function queueText(state: Pick<ChatState, 'queuePosition' | 'queue'>): string {
  const { queuePosition: n, queue: q } = state;
  if (n == null) return '';
  if (!q) return `排队第 ${n} 位，轮到后自动开始`;
  const name = q.provider === 'codex' ? 'Codex' : q.provider === 'agy' ? 'Antigravity' : 'Claude';
  if (q.reason === 'key') return `你已有 ${q.active} 个 ${name} 对话在运行（最多同时 ${q.max} 个），结束后自动开始`;
  if (q.reason === 'memory') return `服务器内存紧张，排队第 ${n} 位，内存降下来后自动开始`;
  return `服务器 ${name} 已满（${q.active}/${q.max}），排队第 ${n} 位，轮到后自动开始`;
}

export interface ChatState {
  items: ChatItem[];
  /** 正在流式生成、尚未定稿的助手文本 */
  streaming: string;
  running: boolean;
  queuePosition: number | null;
  /** 为什么在排（网关 0.43.0 起）；只在排队时有意义 */
  queue?: QueueInfo;
  permissions: PendingPermission[];
  /** 需要重新读取历史（例如重连时这一轮已经结束） */
  needsReload: boolean;
  tokenUsage?: { used?: number; total?: number };
  /** 仍在运行的后台任务：Claude Code 会在它们结束后自己再开一轮 */
  background: BackgroundTask[];
}

export const emptyChat = (): ChatState => ({ items: [], streaming: '', running: false, queuePosition: null, permissions: [], needsReload: false, background: [] });

const TASK_DONE = new Set(['completed', 'complete', 'failed', 'error', 'stopped', 'killed', 'cancelled', 'canceled']);

let counter = 0;
const localId = () => `local-${Date.now()}-${counter++}`;

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(textOf).join('\n');
  if (typeof value === 'object' && 'text' in (value as object)) return textOf((value as { text: unknown }).text);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toolResultOf(raw: unknown): { content: string; isError: boolean } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { content?: unknown; isError?: boolean };
  return { content: textOf(r.content), isError: Boolean(r.isError) };
}

/** CloudCLI 把压缩事件规整成带 compact 字段的助手消息，摘要带 isCompactSummary。 */
function special(m: Frame, id: string): ChatItem | undefined {
  if (m.kind !== 'text') return undefined;
  const c = m.compact as { phase?: string; trigger?: string; preTokens?: number; postTokens?: number; durationMs?: number; error?: string | null } | undefined;
  if (c && typeof c === 'object') {
    const phase = c.phase === 'running' || c.phase === 'failed' ? c.phase : 'done';
    return {
      type: 'compact',
      id,
      phase,
      trigger: c.trigger === 'manual' ? 'manual' : c.trigger === 'auto' ? 'auto' : undefined,
      preTokens: Number(c.preTokens) || undefined,
      postTokens: Number(c.postTokens) || undefined,
      durationMs: Number(c.durationMs) || undefined,
      error: typeof c.error === 'string' ? c.error : undefined,
    };
  }
  if (m.isCompactSummary === true) return { type: 'summary', id, text: textOf(m.content) };
  return undefined;
}

/**
 * 历史消息里的附件。图片：Claude 的记录里存着图片本身（data URL，一直能显示）；
 * Codex、Antigravity 只记服务器上的路径，界面按路径向网关要缩略图，图片到期清理后退回文件图标。
 */
function historyAttachments(list: unknown, kind: 'image' | 'file'): UserAttachment[] {
  return (Array.isArray(list) ? list : []).map((raw) => {
    const a = (raw ?? {}) as { name?: unknown; path?: unknown; data?: unknown };
    const path = typeof a.path === 'string' && a.path ? a.path : undefined;
    const name = typeof a.name === 'string' && a.name ? a.name : (path?.split(/[\\/]/).pop() ?? (kind === 'image' ? '图片' : '附件'));
    if (kind !== 'image') return { name, kind };
    const data = typeof a.data === 'string' && a.data.startsWith('data:image/') ? a.data : undefined;
    return { name, kind, ...(data ? { preview: data } : {}), ...(path ? { path } : {}) };
  });
}

/** 把 CloudCLI 历史消息转为界面条目。 */
export function fromHistory(messages: Frame[]): ChatItem[] {
  const items: ChatItem[] = [];
  for (const m of messages) {
    const id = String(m.id ?? localId());
    const at = typeof m.timestamp === 'string' ? Date.parse(m.timestamp) || undefined : typeof m.timestamp === 'number' ? m.timestamp : undefined;
    const sp = special(m, id);
    if (sp) {
      // 历史里不会留下"进行中"；万一有，同一段里后来的结果会替换它
      if (sp.type === 'compact' && sp.phase !== 'running') {
        const i = items.findIndex((x) => x.type === 'compact' && x.phase === 'running');
        if (i >= 0) items.splice(i, 1);
      }
      items.push(sp);
    } else if (m.kind === 'text' && m.role === 'user') {
      if (m.isLocalCommandStdout) continue;
      const attachments = [...historyAttachments(m.images, 'image'), ...historyAttachments(m.files, 'file')];
      items.push({ type: 'user', id, text: textOf(m.displayText ?? m.content), at, ...(attachments.length ? { attachments } : {}) });
    } else if (m.kind === 'text') items.push({ type: 'assistant', id, text: textOf(m.content), model: m.model as string | undefined, at });
    else if (m.kind === 'thinking') items.push({ type: 'thinking', id, text: textOf(m.content) });
    else if (m.kind === 'tool_use') {
      items.push({ type: 'tool', id, toolId: m.toolId as string | undefined, name: String(m.toolName ?? '工具'), input: m.toolInput, result: toolResultOf(m.toolResult) });
    } else if (m.kind === 'tool_result') {
      const tool = [...items].reverse().find((i) => i.type === 'tool' && i.toolId === m.toolId);
      if (tool && tool.type === 'tool') tool.result = toolResultOf(m.toolResult ?? m) ?? { content: textOf(m.content), isError: Boolean(m.isError) };
    } else if (m.kind === 'error') items.push({ type: 'notice', id, text: textOf(m.content), level: 'error' });
  }
  return items;
}

const settlePending = (items: ChatItem[]) => items.map((i) => (i.type === 'user' && i.pending ? { ...i, pending: false } : i));

/** 处理一条实时事件。纯函数：返回新状态。 */
export function applyFrame(state: ChatState, f: Frame): ChatState {
  const s: ChatState = { ...state, items: state.items };
  // 正在运行的一轮既可能出现在历史记录里，又会被订阅补发：按消息 ID 去重
  const push = (item: ChatItem) => {
    if (!item.id.startsWith('local-') && s.items.some((i) => i.id === item.id)) return;
    s.items = [...s.items, item];
  };
  const id = String(f.id ?? localId());
  switch (f.kind) {
    case 'cf_queued':
      return { ...withQueued(s, f), running: false, queuePosition: Number(f.position) || 1, queue: queueOf(f) };
    case 'cf_user_message':
      // 别的设备在这个对话里发了一条：立即显示，这一轮随后开始。refused 表示它没能发出去
      if (f.refused === true) return { ...s, items: s.items.filter((i) => !(i.type === 'user' && i.clientMessageId && i.clientMessageId === f.clientMessageId)) };
      return { ...withQueued(s, f), queuePosition: null, running: true };
    case 'cf_not_queued':
      // 断线期间已经轮到它了（或已结束）：去掉排队提示，内容以服务器记录为准
      return s.queuePosition == null ? s : { ...s, queuePosition: null, running: false, needsReload: true, items: settlePending(s.items) };
    case 'cf_dispatched':
      return { ...s, queuePosition: null, running: true };
    case 'task_status': {
      // 后台任务的实时状态（CloudCLI 把 task_started / progress / updated / notification 统一成 task_status）
      const taskId = typeof f.taskId === 'string' ? f.taskId : '';
      if (!taskId) return s;
      const others = s.background.filter((t) => t.taskId !== taskId);
      const prev = s.background.find((t) => t.taskId === taskId);
      if (f.event === 'notification' || (f.event === 'updated' && TASK_DONE.has(String(f.status)))) return { ...s, background: others };
      if (f.event === 'started' || f.event === 'progress' || prev) {
        const task: BackgroundTask = {
          taskId,
          taskType: (f.taskType as string | undefined) ?? prev?.taskType,
          description: (f.description as string | undefined) ?? (f.summary as string | undefined) ?? prev?.description,
          workflowName: (f.workflowName as string | undefined) ?? prev?.workflowName,
        };
        return { ...s, background: prev ? s.background.map((t) => (t.taskId === taskId ? task : t)) : [...s.background, task] };
      }
      return s;
    }
    case 'cf_interject_delivered':
    case 'cf_interject_fallback': {
      // delivered：Claude 已在这一轮中看到；fallback：这一轮已结束，改作下一条消息发出（回显后去掉"发送中"）
      const ids = new Set(Array.isArray(f.clientMessageIds) ? (f.clientMessageIds as unknown[]).map(String) : []);
      const delivered = f.kind === 'cf_interject_delivered';
      // 别的设备发的插话：送达后在这里也显示出来（ID 与历史记录里的一致，重读后不会重复）
      const others = (delivered && Array.isArray(f.items) ? (f.items as Array<Record<string, unknown>>) : [])
        .filter((x) => !s.items.some((i) => i.type === 'user' && (i.clientMessageId === x.clientMessageId || i.id === `ij-${String(x.id)}`)))
        .map((x): ChatItem => ({ type: 'user', id: `ij-${String(x.id)}`, text: textOf(x.text), interject: true }));
      return {
        ...s,
        items: [...s.items.map((i) => (i.type === 'user' && i.interject && i.clientMessageId && ids.has(i.clientMessageId) ? (delivered ? { ...i, pending: false } : { ...i, interject: false }) : i)), ...others],
      };
    }
    case 'cf_stop_status': {
      // 停止兜底的进度：只在需要用户知道时提示（强制停止、失败、无法确认）
      const text =
        f.state === 'forcing' ? '服务器上的任务没有按时停下，正在强制结束…' : f.state === 'failed' || f.state === 'unknown' ? `停止失败：${textOf(f.error) || '原因未知'}` : '';
      if (!text) return s;
      const nid = `stop-${String(f.state)}-${s.items.length}`;
      if (f.state === 'forcing' && s.items.some((i) => i.type === 'notice' && i.text === text)) return s;
      return { ...s, items: [...s.items, { type: 'notice', id: nid, text, level: f.state === 'forcing' ? 'info' : 'error' }] };
    }
    case 'cf_canceled':
      // 带 restore 的是排队被取消：消息没有发出去，从对话里拿掉（界面按 restore 决定要不要放回输入框）
      if (typeof f.restore === 'boolean') s.items = s.items.filter((i) => !(i.type === 'user' && i.clientMessageId && i.clientMessageId === f.clientMessageId));
      return { ...s, queuePosition: null, running: false, items: settlePending(s.items) };
    case 'chat_subscribed': {
      const permissions = Array.isArray(f.pendingPermissions)
        ? (f.pendingPermissions as Frame[]).map((p) => ({ requestId: String(p.requestId), toolName: String(p.toolName ?? p._toolName ?? ''), input: p.input ?? p._input }))
        : s.permissions;
      // 刚发出的消息还在路上：发送时的重新订阅会先于这条消息到达 CloudCLI，回答必然是"没在运行"，
      // 这不代表这一轮已经结束——不能因此把状态改成空闲、去重读历史（否则这条消息会显示两遍）
      if (!f.isProcessing && s.items.some((i) => i.type === 'user' && i.pending && !i.interject)) return { ...s, permissions };
      // 重连时这一轮已经结束：完整结果只能从历史记录读取
      const finishedWhileAway = state.running && !f.isProcessing;
      return { ...s, running: Boolean(f.isProcessing), permissions, needsReload: s.needsReload || finishedWhileAway };
    }
    case 'stream_delta':
      return { ...s, running: true, streaming: s.streaming + textOf(f.content) };
    case 'stream_end':
      return s;
    case 'text':
      if (f.role === 'user') {
        // 实时回显的用户消息：已有本地乐观条目则只去掉"发送中"标记（还在等待送达的插话不算）
        const pending = s.items.findIndex((i) => i.type === 'user' && i.pending && !i.interject);
        if (pending >= 0) return { ...s, items: s.items.map((i, n) => (n === pending ? { ...i, pending: false } : i)) };
        push({ type: 'user', id, text: textOf(f.content) });
        return s;
      }
      {
        const sp = special(f, id);
        if (sp?.type === 'compact') {
          // 完成或失败时替换掉"正在压缩"那一行
          if (sp.phase !== 'running') s.items = s.items.filter((i) => !(i.type === 'compact' && i.phase === 'running'));
          push(sp);
          return { ...s, streaming: '', running: true, items: settlePending(s.items) };
        }
        if (sp) {
          push(sp);
          return { ...s, streaming: '', items: settlePending(s.items) };
        }
      }
      push({ type: 'assistant', id, text: textOf(f.content), model: f.model as string | undefined });
      return { ...s, streaming: '', running: true, items: settlePending(s.items) };
    case 'thinking': {
      const last = s.items[s.items.length - 1];
      if (last?.type === 'thinking' && last.id === id) return { ...s, items: [...s.items.slice(0, -1), { ...last, text: last.text + textOf(f.content) }] };
      push({ type: 'thinking', id, text: textOf(f.content) });
      return { ...s, running: true };
    }
    case 'tool_use':
      push({ type: 'tool', id, toolId: f.toolId as string | undefined, name: String(f.toolName ?? '工具'), input: f.toolInput, result: toolResultOf(f.toolResult) });
      return { ...s, running: true, streaming: '' };
    case 'tool_result': {
      const result = toolResultOf(f.toolResult) ?? { content: textOf(f.content), isError: Boolean(f.isError) };
      return { ...s, items: s.items.map((i) => (i.type === 'tool' && i.toolId === f.toolId ? { ...i, result } : i)) };
    }
    case 'permission_request':
      if (s.permissions.some((p) => p.requestId === f.requestId)) return s;
      return { ...s, permissions: [...s.permissions, { requestId: String(f.requestId), toolName: String(f.toolName ?? ''), input: f.input }] };
    case 'permission_resolved':
    case 'permission_cancelled':
      return { ...s, permissions: s.permissions.filter((p) => p.requestId !== f.requestId) };
    case 'error':
      push({ type: 'notice', id, text: textOf(f.content ?? f.error) || '运行出错', level: 'error' });
      return s;
    case 'protocol_error':
      // 要停的后台任务已经不在了（刚好自己结束，或已被停掉）：去掉它的显示即可，不算出错，也不影响正在进行的这一轮
      if (f.code === 'NO_SUCH_TASK') return typeof f.taskId === 'string' ? { ...s, background: s.background.filter((t) => t.taskId !== f.taskId) } : s;
      // 没发出去的那条消息从对话里拿掉（界面会把它放回输入框），不留一个看似发出去了的气泡
      if (typeof f.clientMessageId === 'string') s.items = s.items.filter((i) => !(i.type === 'user' && i.clientMessageId === f.clientMessageId));
      push({ type: 'notice', id, text: protocolErrorText(f), level: 'error' });
      return { ...s, queuePosition: null, running: f.code === 'RUN_IN_PROGRESS' ? s.running : false, items: settlePending(s.items) };
    case 'complete':
      // 一轮结束：以服务器历史记录为准重新读取，保证显示与实际记录一致
      // 用户停止（aborted）时进程已被结束，后台任务也随之停止
      return { ...s, running: false, streaming: '', queuePosition: null, permissions: [], needsReload: true, background: f.aborted ? [] : s.background };
    case 'history_truncated':
      return { ...s, needsReload: true };
    case 'session_upserted':
      // 对话记录在服务器上有了变化（别的设备或 CloudCLI 网页发的消息、定时消息）：
      // 本机没在跟这一轮的实时输出时重读历史，保证各端看到的内容一致（很快结束、没来得及推过来的一轮也能补上）
      return s.running || s.queuePosition != null ? s : { ...s, needsReload: true };
    default:
      return s;
  }
}

function protocolErrorText(f: Frame): string {
  const map: Record<string, string> = {
    RUN_IN_PROGRESS: '这个对话还在运行，等它结束或先停止再发送。',
    QUEUE_REJECTED: String(f.error ?? '排队已满'),
    SESSION_NOT_OWNED: '这个对话不属于当前 Key。',
    OFFLINE: String(f.error ?? '尚未连接服务器'),
    NO_ACTIVE_RUN: '当前没有正在运行的任务。',
    FOLDER_REQUIRED: '这个项目还没有绑定本机文件夹，绑定后才能发送消息。',
    STOP_FAILED: String(f.error ?? '没能停下正在运行的任务，这条消息没有发送'),
  };
  return map[String(f.code)] ?? String(f.error ?? f.code ?? '网关错误');
}

/**
 * 重读历史后，本地还在"发送中"的消息里哪些仍要显示：服务器记录里新出现了同样内容的用户消息，
 * 说明它已经送到，再显示就成了一亮一暗两个气泡。fresh 是这次重读新出现的记录 ID；
 * 服务器上的内容可能在后面附了说明，所以按"包含"比较。还没送达的插话不进对话记录，照旧保留。
 */
export function keepPending(local: ChatItem[], history: ChatItem[], fresh: ReadonlySet<string>): ChatItem[] {
  const arrived = history.flatMap((i) => (i.type === 'user' && fresh.has(i.id) ? [i.text.trim()] : []));
  return local.filter((i) => {
    if (i.type !== 'user' || !i.pending) return false;
    if (i.interject) return true;
    const text = i.text.trim();
    const at = arrived.findIndex((h) => h.includes(text));
    if (at < 0) return true;
    arrived.splice(at, 1);
    return false;
  });
}

const queueOf = (f: Frame): QueueInfo | undefined =>
  f.reason === 'key' || f.reason === 'server' || f.reason === 'memory' ? { reason: f.reason, provider: String(f.provider ?? 'claude'), active: Number(f.active) || 0, max: Number(f.max) || 0 } : undefined;

/** 排队中的消息还不在对话记录里：切回来、重连，或在另一台设备上打开时，由网关带来，补上它的气泡 */
function withQueued(s: ChatState, f: Frame): ChatState {
  const id = f.clientMessageId;
  if (typeof id !== 'string' || typeof f.content !== 'string') return s;
  if (s.items.some((i) => i.type === 'user' && i.clientMessageId === id)) return s;
  // 插话改作下一条消息时，气泡已经在了，只是 ID 不同：认领它
  const text = f.content.trim();
  const same = s.items.findIndex((i) => i.type === 'user' && i.pending && !i.interject && i.text.trim() === text);
  if (same >= 0) return { ...s, items: s.items.map((i, n) => (n === same ? { ...i, clientMessageId: id } as ChatItem : i)) };
  const list = Array.isArray(f.attachments) ? (f.attachments as Array<Record<string, unknown>>) : [];
  const attachments = [...historyAttachments(list.filter((a) => a.kind === 'image'), 'image'), ...historyAttachments(list.filter((a) => a.kind !== 'image'), 'file')];
  return { ...s, items: [...s.items, { type: 'user', id, text: f.content, pending: true, clientMessageId: id, ...(attachments.length ? { attachments } : {}) }] };
}

/** 本地乐观添加用户消息。 */
export function addUserMessage(state: ChatState, text: string, clientMessageId: string, attachments?: UserAttachment[], interject = false): ChatState {
  // 网关的排队通知可能先到，已经补过这条
  if (state.items.some((i) => i.type === 'user' && i.clientMessageId === clientMessageId)) return state;
  const item: ChatItem = { type: 'user', id: clientMessageId, text, pending: true, clientMessageId, ...(attachments?.length ? { attachments } : {}), ...(interject ? { interject: true } : {}) };
  return { ...state, items: [...state.items, item], running: interject ? state.running : true };
}

/** 把已送达的插话按时间插回历史记录（插话不在 CloudCLI 的对话记录里，由网关记下）。 */
export function mergeInterjections(items: ChatItem[], list: Array<{ id: string; text: string; deliveredAt: number }>): ChatItem[] {
  const out = [...items];
  for (const ij of [...list].sort((a, b) => a.deliveredAt - b.deliveredAt)) {
    const item: ChatItem = { type: 'user', id: 'ij-' + ij.id, text: ij.text, interject: true, at: ij.deliveredAt };
    const index = out.findIndex((i) => 'at' in i && typeof i.at === 'number' && i.at > ij.deliveredAt);
    if (index < 0) out.push(item);
    else out.splice(index, 0, item);
  }
  return out;
}

/**
 * 分页读取历史（CloudCLI 的分页从最新往前数：offset=0 是最新的 limit 条）。
 *
 * 一轮结束后只重新读最新一页，与已经加载的较早记录拼接：最新页的第一条在已加载记录里找得到就从那里接上；
 * 找不到说明这一轮产生的记录超过一页、中间有缺口，只保留最新一页（reset），用户需要时再往前加载。
 */
export function mergeTail(loaded: Frame[], page: Frame[]): { raw: Frame[]; reset: boolean } {
  if (!loaded.length || !page.length) return { raw: page, reset: true };
  const first = page[0]!.id;
  const at = first == null ? -1 : loaded.findIndex((m) => m.id === first);
  if (at >= 0) return { raw: [...loaded.slice(0, at), ...page], reset: false };
  return { raw: page, reset: true };
}

/** 往前加载的一页接到已加载记录前面（两页可能重叠，按 ID 去重）。 */
export function prependOlder(loaded: Frame[], older: Frame[]): Frame[] {
  const ids = new Set(loaded.map((m) => m.id).filter((id) => id != null));
  return [...older.filter((m) => m.id == null || !ids.has(m.id)), ...loaded];
}
