import { ArrowUpOutlined, BulbOutlined, CameraOutlined, ClockCircleOutlined, CloseOutlined, CompressOutlined, EyeInvisibleOutlined, ThunderboltOutlined, FileOutlined, FolderOpenOutlined, LoadingOutlined, PaperClipOutlined, PauseOutlined, PictureOutlined, ToolOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Input, Select, Spin } from 'antd';
import { memo, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { addUserMessage, applyFrame, emptyChat, fromHistory, keepPending, mergeInterjections, mergeTail, prependOlder, queueText, type ChatItem, type ChatState, type UserAttachment } from '@shared/chat';
import type { AppSettings, Attachment, ConnState, Frame, Interjection, ModelOption, Project, Provider, SendOptions } from '@shared/types';
import { CopyMenu } from '../rich/CopyMenu';
import { AttachmentThumb, rememberThumb } from './AttachmentThumb';
import { MessageContent, StreamingMarkdown } from '../rich/MessageContent';
import { matchesShortcut } from '@shared/shortcuts';
import { useSmoothText } from '../smooth';
import { useDraft, type PendingFile } from '../drafts';
import { ReplyImageSession } from '../rich/replyImages';
import { cleanError, shortJson, toolSummary } from '../util';
import { IconTip } from './IconTip';
import { PermissionCard } from './PermissionCard';
import { ScheduleBanner, SchedulePicker, useScheduled } from './Schedule';
import { BackgroundBar, Checklist, PlanRecord, QuestionRecord } from './SpecialTools';
import { UsageRing } from './UsageRing';

const cf = window.claudefans;

type Action =
  | { type: 'frame'; frame: Frame }
  /** fresh：这次重读新出现的记录 ID（用来认出已经送到的"发送中"消息） */
  | { type: 'history'; items: ChatItem[]; tokenUsage?: ChatState['tokenUsage']; fresh?: ReadonlySet<string> }
  | { type: 'user'; text: string; id: string; attachments?: UserAttachment[]; interject?: boolean }
  | { type: 'reloading' }
  | { type: 'background'; tasks: ChatState['background'] }
  /** 服务器说这一轮已经结束（漏掉了"完成"事件时自我校正） */
  | { type: 'settle'; background: ChatState['background'] };
type Pending = PendingFile;

/** 发出的附件在气泡里的样子；图片记下本地预览，换成对话记录里的同一张图时直接用，不必再向网关要 */
function bubbleAttachments(list: Pending[]): UserAttachment[] {
  return list.map((a) => {
    if (a.kind === 'image' && a.preview) rememberThumb(a.path, a.preview);
    return { name: a.name, kind: a.kind, preview: a.preview, ...(a.kind === 'image' ? { path: a.path } : {}) };
  });
}

function reducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case 'frame':
      return applyFrame(state, action.frame);
    case 'history':
      // 保留本地仍在发送中的消息（服务器历史里还没有）
      return { ...state, items: [...action.items, ...keepPending(state.items, action.items, action.fresh ?? new Set())], streaming: '', needsReload: false, tokenUsage: action.tokenUsage ?? state.tokenUsage };
    case 'user':
      return addUserMessage(state, action.text, action.id, action.attachments, action.interject);
    case 'background':
      return { ...state, background: action.tasks };
    case 'settle':
      return { ...state, running: false, streaming: '', queuePosition: null, permissions: [], background: action.background, needsReload: true };
    case 'reloading':
      return { ...state, needsReload: false };
  }
}

/** 已放回输入框的消息（取消通知可能来两次：当时一次、重连或切回对话后又一次） */
const restored = new Set<string>();

/**
 * 每次从服务器读取的记录条数（CloudCLI 的一条可能是一段回复、一次工具调用或其结果）。
 * 一次只渲染 60 条，多读的部分只是留着往前翻：取 80 条，比原来的 150 条少传一半，往前翻时再按需读取。
 */
const PAGE = 80;
/** 一次渲染的消息条数（照 smarttree：只渲染最近的一段，"加载更早的消息"再往前加） */
const WINDOW = 60;

// v3：默认 Opus · 推理强度 high · 完全放行
const PREFS_KEY = 'claudefans.composer.v3';
const DEFAULT_PREFS: SendOptions = { model: 'opus', effort: 'high', permissionMode: 'bypassPermissions' };
// Codex、Antigravity 各自单独记一份（模型名完全不同）；一律完全放行，没有权限确认
const CODEX_PREFS_KEY = 'claudefans.composer.codex.v1';
const AGY_PREFS_KEY = 'claudefans.composer.agy.v1';
const CODEX_PREFS: SendOptions = { permissionMode: 'bypassPermissions' };
const prefsKey = (provider: Provider) => (provider === 'codex' ? CODEX_PREFS_KEY : provider === 'agy' ? AGY_PREFS_KEY : PREFS_KEY);
function loadPrefs(provider: Provider): SendOptions {
  const base = provider === 'claude' ? DEFAULT_PREFS : CODEX_PREFS;
  try {
    const saved = { ...base, ...(JSON.parse(localStorage.getItem(prefsKey(provider)) ?? '{}') as SendOptions) };
    return provider === 'claude' ? saved : { ...saved, permissionMode: 'bypassPermissions' };
  } catch {
    return base;
  }
}

/** 模型选择里的名称缩写：Fable→F、Opus→O、Sonnet→S、Haiku→H（后面紧跟版本号时连写，如 Fable 5 → F5） */
const shortModelName = (label: string) =>
  label.replace(/(?<![\w-])(Fable|Opus|Sonnet|Haiku)(?![\w-])(\s+(?=\d))?/gi, (name: string) => name.trim()[0]!.toUpperCase());

const MODES: Array<{ value: NonNullable<SendOptions['permissionMode']>; label: string }> = [
  { value: 'bypassPermissions', label: '完全放行' },
  { value: 'acceptEdits', label: '自动接受编辑' },
  { value: 'default', label: '每次询问' },
  { value: 'plan', label: '计划模式' },
];

type ChatProps = { sessionId: string; project?: Project; conn: ConnState; shortcuts: AppSettings['shortcuts']; onChanged(): void };

/** 先弄清这段对话是 Claude、Codex 还是 Antigravity（对话列表里有就直接用，没有再问网关），再显示对话 */
export function ChatView(props: ChatProps) {
  const listed = props.project?.sessions?.find((s) => s.id === props.sessionId)?.provider;
  const [fetched, setFetched] = useState<Provider>();
  const provider: Provider | undefined = listed ? (listed === 'codex' || listed === 'agy' ? listed : 'claude') : fetched;
  const online = props.conn.status === 'connected';
  useEffect(() => {
    if (provider || !online) return;
    let cancelled = false;
    // 问不到（如网关太旧）按 Claude 处理：Codex 支持之前的对话都是 Claude
    cf.api.sessionProvider(props.sessionId).then(
      (p) => !cancelled && setFetched(p),
      () => !cancelled && setFetched('claude'),
    );
    return () => {
      cancelled = true;
    };
  }, [provider, online, props.sessionId]);
  if (!provider) return <Spin style={{ display: 'block', margin: '40px auto' }} />;
  return <ChatBody {...props} provider={provider} />;
}

function ChatBody({ sessionId, project, conn, shortcuts, onChanged, provider }: ChatProps & { provider: Provider }) {
  const { message } = AntApp.useApp();
  const codex = provider === 'codex';
  const agy = provider === 'agy';
  /** 不是 Claude：没有权限模式，模型表来自对应的 CLI（/compact 只有 Codex 不支持） */
  const other = provider !== 'claude';
  const [state, dispatch] = useReducer(reducer, undefined, emptyChat);
  const [focus, toggleFocus] = useFocusMode();
  const [loading, setLoading] = useState(true);
  // 没发出去的文字和附件按对话保留，切走再回来还在
  const { text: draft, setText: setDraft, files: attachments, setFiles: setAttachments, uploading, setUploading } = useDraft(sessionId);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [prefs, setPrefs] = useState<SendOptions>(() => loadPrefs(provider));
  const [dragging, setDragging] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** 用户最近一次主动往上翻（滚轮、触摸、按键）的时间：翻动过程中不能再被"贴底"拉回去 */
  const upAt = useRef(0);
  const touchY = useRef<number | null>(null);
  const goingUp = () => {
    upAt.current = Date.now();
    stick.current = false;
  };
  const online = conn.status === 'connected';
  const streaming = useSmoothText(state.streaming);
  const schedule = useScheduled(sessionId);

  /** 最近一次收到这个对话实时事件的时间（自我校正时用来避免误判） */
  const lastFrameAt = useRef(Date.now());
  /** 已加载的原始记录（服务器上整段记录的最新一截，按时间正序） */
  const raw = useRef<Frame[]>([]);
  const interjections = useRef<Interjection[]>([]);
  /** 服务器上是否还有更早的记录、共有多少条 */
  const [older, setOlder] = useState<{ hasMore: boolean; total: number }>({ hasMore: false, total: 0 });
  const [visible, setVisible] = useState(WINDOW);
  const [loadingOlder, setLoadingOlder] = useState(false);
  /** 往前加载后保持视线位置：记下距底部的距离，渲染后恢复 */
  const anchor = useRef<number | null>(null);
  const rebuild = (tokenUsage?: ChatState['tokenUsage'], fresh?: ReadonlySet<string>) =>
    // 插话不在 CloudCLI 的对话记录里：由网关记下，按送达时间插回去
    dispatch({ type: 'history', items: mergeInterjections(fromHistory(raw.current), interjections.current), tokenUsage, fresh });

  /** 发出但还没被网关接受的消息：被拒（停不下来、排队已满、对话正忙）时放回输入框，不让它悄悄消失 */
  const outgoing = useRef(new Map<string, { text: string; attachments: Pending[] }>());
  const remember = (id: string, text: string, files: Pending[] = []) => {
    const map = outgoing.current;
    map.set(id, { text, attachments: files });
    if (map.size > 30) map.delete(map.keys().next().value!);
  };
  /** frame：网关带回的排队消息内容，切换过对话、本机已不记得时用它 */
  const restore = (id: string, note = '这条消息没有发出去，已放回输入框', frame?: Frame) => {
    if (restored.has(id)) return;
    const sent = outgoing.current.get(id) ?? (typeof frame?.content === 'string' ? { text: frame.content, attachments: (Array.isArray(frame.attachments) ? frame.attachments : []) as Pending[] } : undefined);
    if (!sent) return;
    restored.add(id);
    outgoing.current.delete(id);
    if (!sent.text && !sent.attachments.length) return;
    // 草稿会一直留着：同一条的通知再来一次时不重复添加
    setDraft((d) => (sent.text && d.includes(sent.text) ? d : d.trim() ? `${sent.text}\n\n${d}` : sent.text));
    if (sent.attachments.length) setAttachments((list) => [...sent.attachments, ...list]);
    message.warning(note);
  };

  /** 后台任务以网关（CloudCLI 的运行列表）为准校准；实时变化由 task_status 事件推送。 */
  const syncBackground = async () => {
    try {
      const entry = (await cf.api.running()).find((r) => r.sessionId === sessionId);
      dispatch({ type: 'background', tasks: entry?.tasks ?? [] });
    } catch {
      /* 读不到就保留现有显示 */
    }
  };

  /** 打开对话或一轮结束：只读最新一页，接到已加载的记录后面。 */
  const loadHistory = async () => {
    try {
      const [page, ij] = await Promise.all([cf.api.history(sessionId, { limit: PAGE, offset: 0 }), cf.api.interjections(sessionId).catch(() => interjections.current)]);
      const before = new Set(raw.current.map((m) => String(m.id)));
      const merged = mergeTail(raw.current, page.messages ?? []);
      raw.current = merged.raw;
      const fresh = new Set(merged.raw.map((m) => String(m.id)).filter((id) => !before.has(id)));
      interjections.current = ij;
      setOlder((o) => ({ hasMore: merged.reset ? Boolean(page.hasMore) : o.hasMore, total: page.total ?? raw.current.length }));
      rebuild(page.tokenUsage, fresh);
      void syncBackground();
    } catch (e) {
      message.error('读取对话记录失败：' + cleanError(e));
    } finally {
      setLoading(false);
    }
  };

  /** 加载更早的消息：先显示已加载但没渲染的，用完了再向服务器要上一页。 */
  const loadOlder = async () => {
    const el = scroller.current;
    const keep = () => {
      stick.current = false;
      if (el) anchor.current = el.scrollHeight - el.scrollTop;
    };
    if (state.items.length > visible) {
      keep();
      setVisible((v) => v + WINDOW);
      return;
    }
    if (!older.hasMore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await cf.api.history(sessionId, { limit: PAGE, offset: raw.current.length });
      keep();
      raw.current = prependOlder(raw.current, page.messages ?? []);
      setOlder({ hasMore: Boolean(page.hasMore), total: page.total ?? raw.current.length });
      setVisible((v) => v + WINDOW);
      rebuild();
    } catch (e) {
      message.error('读取更早的记录失败：' + cleanError(e));
    } finally {
      setLoadingOlder(false);
    }
  };

  // 打开会话：先订阅实时事件，再读历史；重复的消息按 ID 去重
  useEffect(() => {
    const off = cf.chat.onFrame((frame) => {
      if (frame.sessionId === sessionId) lastFrameAt.current = Date.now();
      if (frame.sessionId === sessionId || (frame.sessionId == null && frame.kind === 'protocol_error')) dispatch({ type: 'frame', frame });
      // 派发后 CloudCLI 仍可能以"已有一轮在运行"拒绝，所以派发了也先记着（只留最近 30 条）
      if (frame.kind === 'protocol_error' && typeof frame.clientMessageId === 'string') restore(frame.clientMessageId);
      if (frame.kind === 'cf_canceled' && frame.sessionId === sessionId && frame.restore === true && typeof frame.clientMessageId === 'string') {
        restore(frame.clientMessageId, frame.reason ? `排队已取消（${String(frame.reason)}），消息已放回输入框` : '已取消排队，消息已放回输入框', frame);
      }
    });
    cf.chat.watch(sessionId);
    void loadHistory();
    return () => {
      off();
      cf.chat.unwatch(sessionId);
    };
  }, [sessionId]);

  // 一轮结束或错过结果时重读历史（重连后的重新订阅由主进程负责）
  useEffect(() => {
    if (state.needsReload) {
      dispatch({ type: 'reloading' });
      void loadHistory();
      onChanged();
    }
  }, [state.needsReload]);

  useEffect(() => {
    if (online) void cf.api.models(provider).then(setModels).catch(() => undefined);
  }, [online, provider]);
  // Codex、Antigravity：记住的模型不在列表里（第一次用，或服务器换了模型表）时选第一个
  useEffect(() => {
    const first = models[0];
    if (other && first && !models.some((m) => m.value === prefs.model)) setPrefs((p) => ({ ...p, model: first.value, effort: first.effort?.default }));
  }, [models]);

  // 以服务器为准自我校正：客户端认为还在运行（或有后台任务）时，每 8 秒问一次网关这个对话是否真的还在跑。
  // 有些"完成"不会以事件送到（例如后台任务结束后 Claude Code 自动续上的那一轮），CloudCLI 网页也是靠这个列表判断的。
  // 连续两次查不到、且 15 秒内没有收到新事件，才判定已结束（刚发出的消息可能还没出现在列表里）。
  const working = state.running || state.background.length > 0;
  const live = useRef(state);
  live.current = state;

  /**
   * 停止后台任务（不指定 taskId 时停止全部）。停止通常一两秒内生效：
   * 之后每秒和服务器核对一次，停掉的立刻从任务栏去掉，不用等实时事件或 8 秒一次的校准（最多核对 10 次）。
   */
  const stopBackground = (taskId?: string) => {
    const ids = state.background.filter((t) => !taskId || t.taskId === taskId).map((t) => t.taskId);
    for (const id of ids) cf.chat.stopTask(sessionId, id);
    let n = 0;
    const check = async () => {
      await syncBackground();
      if (++n < 10 && live.current.background.some((t) => ids.includes(t.taskId))) setTimeout(() => void check(), 1_000);
    };
    setTimeout(() => void check(), 800);
  };
  useEffect(() => {
    if (!working || !online) return;
    let misses = 0;
    const timer = setInterval(async () => {
      let entry;
      try {
        entry = (await cf.api.running()).find((r) => r.sessionId === sessionId);
      } catch {
        return;
      }
      const now = live.current;
      if (entry?.background) {
        misses = 0;
        // 这一轮已结束、只剩后台任务
        if (now.running && Date.now() - lastFrameAt.current > 15_000) dispatch({ type: 'settle', background: entry.tasks });
        else dispatch({ type: 'background', tasks: entry.tasks });
        return;
      }
      if (entry) {
        misses = 0;
        return;
      }
      misses++;
      // 只剩后台任务、而服务器上已经没有这个对话在运行：任务都结束了，直接清掉
      if (!now.running && now.queuePosition == null && now.background.length) return dispatch({ type: 'background', tasks: [] });
      if (misses >= 2 && Date.now() - lastFrameAt.current > 15_000 && now.queuePosition == null) dispatch({ type: 'settle', background: [] });
    }, 8_000);
    return () => clearInterval(timer);
  }, [working, online, sessionId]);

  useEffect(() => {
    try {
      localStorage.setItem(prefsKey(provider), JSON.stringify(prefs));
    } catch {
      /* 本地偏好保存失败不影响使用 */
    }
  }, [prefs]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (anchor.current != null) {
      // 往前加载了更早的消息：保持原来看到的位置不跳动
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = null;
      return;
    }
    if (stick.current) el.scrollTop = el.scrollHeight;
  }, [state.items, streaming, state.permissions, state.running, visible]);

  // 消息渲染完后高度还会变（代码高亮、图片加载完）：停在底部时跟着留在底部，不出现"先停在半截再跳下去"
  useEffect(() => {
    const el = scroller.current;
    const column = el?.firstElementChild;
    if (!el || !column || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current && anchor.current == null) el.scrollTop = el.scrollHeight;
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  const folder = project?.localFolder ?? null;
  /** 手机没有本机远程控制，不要求绑定文件夹 */
  const mobile = cf.platform === 'mobile';
  const ready = mobile || Boolean(folder);
  const chooseFolder = async () => {
    if (!project) return;
    try {
      const picked = await cf.api.pickFolder();
      if (!picked) return;
      await cf.api.setFolder(project.projectId, picked);
      message.success('已绑定本机文件夹');
      onChanged();
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  /** 上传一组本机文件（粘贴或拖入）。图片在本地生成预览。 */
  const uploadFiles = async (files: File[]) => {
    for (const file of files.slice(0, 10)) {
      if (file.size > 10 * 1024 * 1024) {
        message.warning(`${file.name || '附件'} 超过 10 MB，无法上传`);
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const name = file.name || `粘贴的图片-${Date.now()}.png`;
        const a = await cf.api.uploadBytes(name, file.type || 'application/octet-stream', new Uint8Array(await file.arrayBuffer()));
        setAttachments((list) => [...list, { ...a, preview: a.kind === 'image' ? URL.createObjectURL(file) : undefined }]);
      } catch (e) {
        message.error(cleanError(e));
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };
  /**
   * 选择并上传附件。手机上只在选好文件、真正开始上传后才显示"上传中"：
   * 在相册或文件选择里直接返回不会留下一个一直转圈的"上传中"。电脑版选文件的对话框本身是模态的，照旧一开始就显示。
   */
  const upload = async (pick: (onUpload: () => void) => Promise<Array<Attachment & { preview?: string }>>) => {
    let counted = false;
    const begin = () => {
      if (counted) return;
      counted = true;
      setUploading((n) => n + 1);
    };
    if (!mobile) begin();
    try {
      const list = await pick(begin);
      setAttachments((cur) => [...cur, ...list]);
    } catch (e) {
      // 部分文件失败：成功的那些照样加上
      const done = (e as { attachments?: Array<Attachment & { preview?: string }> }).attachments;
      if (done?.length) setAttachments((cur) => [...cur, ...done]);
      message.error(cleanError(e));
    } finally {
      if (counted) setUploading((n) => n - 1);
    }
  };
  /** 手机：拍照或从相册选图作为附件 */
  const addPhotos = (pick?: (onUpload: () => void) => Promise<Array<Attachment & { preview?: string }>>) => (pick ? upload(pick) : Promise.resolve());
  const pickFiles = () => upload((onUpload) => cf.api.pickAndUpload(onUpload));

  /** 运行中补充信息（插话）：下一次工具调用后送达 Claude；这一轮先结束了就作为下一条消息发出 */
  const interject = async () => {
    const text = draft.trim();
    if (!text || !ready) return;
    try {
      const id = await cf.chat.interject(sessionId, text);
      remember(id, text);
      dispatch({ type: 'user', text, id, interject: true });
      setDraft('');
      stick.current = true;
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  /** 上一条消息还在排队、没有开始 */
  const queued = state.queuePosition != null;

  /** 立即发送：先停下 Claude 正在做的事（这一轮和后台任务），确认停了再发这条消息。 */
  const sendNow = async () => {
    const text = draft.trim();
    if ((!text && !attachments.length) || !ready || uploading) return;
    const plain = ({ path, name, size, mimeType }: Pending) => ({ path, name, size, mimeType });
    const options: SendOptions = {
      ...prefs,
      images: attachments.filter((a) => a.kind === 'image').map(plain),
      files: attachments.filter((a) => a.kind === 'file').map(plain),
    };
    const content = text || '请查看附件。';
    try {
      const id = await cf.chat.sendNow(sessionId, content, options);
      remember(id, text, attachments);
      dispatch({ type: 'user', text: content, id, attachments: bubbleAttachments(attachments) });
      setDraft('');
      setAttachments([]);
      stick.current = true;
      message.info('正在停止当前任务，停下后发送这条消息');
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const send = async () => {
    if (queued) return void message.info('上一条还在排队，开始后才能再发；想改内容可以先点“取消排队”');
    // Claude 还在工作（包括这一轮结束后只剩后台任务）：作为插话送达，不打断任何任务
    if (state.running || state.background.length > 0) return interject();
    const text = draft.trim();
    if ((!text && !attachments.length) || !ready || uploading) return;
    const plain = ({ path, name, size, mimeType }: Pending) => ({ path, name, size, mimeType });
    const options: SendOptions = {
      ...prefs,
      images: attachments.filter((a) => a.kind === 'image').map(plain),
      files: attachments.filter((a) => a.kind === 'file').map(plain),
    };
    const content = text || '请查看附件。';
    try {
      const id = await cf.chat.send(sessionId, content, options);
      remember(id, text, attachments);
      dispatch({ type: 'user', text: content, id, attachments: bubbleAttachments(attachments) });
      setDraft('');
      setAttachments([]);
      stick.current = true;
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const model = models.find((m) => m.value === prefs.model);
  const efforts = model?.effort?.values ?? [];
  const usage = state.tokenUsage;
  const busy = state.running || state.queuePosition != null || state.background.length > 0;
  const compact = () => {
    if (busy || !ready) return;
    void cf.chat.send(sessionId, '/compact', prefs).then((id) => dispatch({ type: 'user', text: '/compact', id }), (e) => message.error(cleanError(e)));
  };
  const last = state.items[state.items.length - 1];
  const waiting = state.running && !streaming && state.queuePosition == null && last?.type !== 'tool' && state.permissions.length === 0;

  // 模型、推理强度、权限模式：电脑上与按钮排在一行；手机上单独一行、三个平分宽度
  const selects = (
    <>
      <Select size="small" variant="filled" style={{ width: 150 }} value={prefs.model} options={models.map((m) => ({ value: m.value, label: shortModelName(m.label) }))} onChange={(value) => setPrefs((p) => ({ ...p, model: value, effort: models.find((m) => m.value === value)?.effort?.values?.some((e) => e.value === p.effort) ? p.effort : undefined }))} />
      {efforts.length > 0 && (
        <Select size="small" variant="filled" style={{ width: 104 }} prefix={<BulbOutlined />} value={prefs.effort} placeholder="推理" options={efforts.map((e) => ({ value: e.value, label: e.value }))} onChange={(value) => setPrefs((p) => ({ ...p, effort: value }))} />
      )}
      {!other && <Select size="small" variant="filled" style={{ width: 124 }} value={prefs.permissionMode} options={MODES} onChange={(value) => setPrefs((p) => ({ ...p, permissionMode: value }))} />}
    </>
  );
  return (
    <ReplyImageSession.Provider value={sessionId}>
      <div className="chat-body">
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          // 滚轮是平滑滚动，刚开始上翻的几帧仍离底部不到 80px：这时若算作"贴底"，
          // 内容一变高（输出中、或上方消息刚渲染出真实高度）就会被拉回底部，来回抖动翻不上去
          if (!near) stick.current = false;
          else if (Date.now() - upAt.current > 400) stick.current = true;
        }}
        onWheel={(e) => {
          if (e.deltaY < 0) goingUp();
        }}
        onKeyDown={(e) => {
          if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) goingUp();
        }}
        onTouchStart={(e) => (touchY.current = e.touches[0]?.clientY ?? null)}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY;
          if (y == null || touchY.current == null) return;
          // 手指往下拖 = 内容往上翻
          if (y > touchY.current + 2) goingUp();
          touchY.current = y;
        }}
      >
        <div className="chat-column">
          {loading && <Spin style={{ display: 'block', margin: '40px auto' }} />}
          {!loading && state.items.length === 0 && !busy && (
            <div className="empty-hint">
              <div className="big">今天想做点什么？</div>
              <div>{project ? `在“${project.displayName}”里开始一段新对话。` : ''}</div>
            </div>
          )}
          {(() => {
            const from = Math.max(0, state.items.length - visible);
            const remaining = Math.max(0, older.total - raw.current.length);
            return (
              <>
                {(from > 0 || older.hasMore) && (
                  <div className="load-older">
                    <Button size="small" loading={loadingOlder} onClick={() => void loadOlder()}>
                      {from > 0 ? `加载更早的消息（还有 ${from} 条）` : `加载更早的消息${remaining ? `（服务器上还有约 ${remaining} 条记录）` : ''}`}
                    </Button>
                  </div>
                )}
                {focus
                  ? foldProcess(state.items.slice(from), from).map((row) =>
                      row.kind === 'item' ? <Item key={row.item.id} item={row.item} index={row.index} /> : <ProcessGroup key={`g-${row.items[0]!.item.id}`} items={row.items} />,
                    )
                  : state.items.slice(from).map((item, i) => <Item key={item.id} item={item} index={from + i} />)}
              </>
            );
          })()}
          {streaming && (
            <div className="msg-assistant streaming-caret">
              <StreamingMarkdown text={streaming} />
            </div>
          )}
          {waiting && (
            <div className="typing" aria-label="正在思考">
              <i />
              <i />
              <i />
            </div>
          )}
          {queued && (
            <div className="queue-notice" role="status">
              <ClockCircleOutlined />
              <span className="qn-text">{queueText(state)}</span>
              <Button size="small" disabled={!online} onClick={() => cf.chat.abort(sessionId)}>取消排队</Button>
            </div>
          )}
          {state.permissions.map((p) => (
            <PermissionCard key={p.requestId} permission={p} disabled={!online} />
          ))}
          {conn.status === 'reconnecting' && <Alert className="notice" type="warning" showIcon message={mobile ? '与服务器的连接中断，正在重连。正在运行的任务不受影响，连上后自动补上错过的内容。' : '与服务器的连接中断，正在重连。45 秒内连回来，任务照常继续并补上错过的内容；超过 45 秒仍未连上，服务器会停止这把 Key 的任务（手机还连着时不会停）。'} />}
        </div>
      </div>
      <MessageNavigation scroller={scroller} onBottom={() => (stick.current = true)} focus={focus} onFocus={toggleFocus} />
      </div>
      <div className="composer">
        <div className="composer-box">
          {!ready && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 10, borderRadius: 12 }}
              message="这个项目还没有绑定本机文件夹，绑定后才能发送消息。"
              action={<Button size="small" type="primary" icon={<FolderOpenOutlined />} onClick={() => void chooseFolder()}>选择文件夹</Button>}
            />
          )}
          <BackgroundBar
            tasks={state.background}
            online={online}
            onStop={(taskId) => stopBackground(taskId)}
          />
          <ScheduleBanner sessionId={sessionId} list={schedule.list} reload={schedule.reload} />
          {folder && !mobile && (
            <IconTip title="点击更换本机文件夹" placement="top">
              <div className="composer-folder" onClick={() => void chooseFolder()}>
                <FolderOpenOutlined /> <span className="path">{folder}</span>
              </div>
            </IconTip>
          )}
          <div
            className={`composer-card${dragging ? ' dragging' : ''}`}
            onDragOver={(e) => {
              if (!ready) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (ready) void uploadFiles([...e.dataTransfer.files]);
            }}
          >
            {(attachments.length > 0 || uploading > 0) && (
              <div className="attach-row">
                {attachments.map((a, i) => (
                  <div className="attach-chip" key={a.path}>
                    {a.preview ? <img src={a.preview} alt="" /> : <FileOutlined />}
                    <span className="attach-name">{a.name}</span>
                    <CloseOutlined className="attach-x" onClick={() => setAttachments((list) => list.filter((_, n) => n !== i))} />
                  </div>
                ))}
                {uploading > 0 && <div className="attach-chip"><LoadingOutlined /> 上传中…</div>}
              </div>
            )}
            <Input.TextArea
              onPaste={(e) => {
                const files = [...e.clipboardData.files];
                if (files.length && ready) {
                  e.preventDefault();
                  void uploadFiles(files);
                }
              }}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoSize={{ minRows: 1, maxRows: 10 }}
              disabled={!ready}
              placeholder={!ready ? '请先选择本机文件夹' : !online ? '未连接服务器（断线期间发送的消息会在重连后自动送出）' : queued ? '排队中，轮到后自动开始；可以先写好下一条，开始后再发' : state.running ? '正在工作：输入补充信息，发送后会在下一步时看到（插话）' : busy ? '后台任务运行中：发送的内容会作为插话，等接着工作时送到，不会打断任务' : '发消息…'}
              onKeyDown={(e) => {
                // 手机软键盘：回车就是换行，用发送按钮发送
                if (e.nativeEvent.isComposing || mobile) return;
                if (matchesShortcut(e, shortcuts.send)) {
                  e.preventDefault();
                  void send();
                } else if (matchesShortcut(e, shortcuts.newline) && (e.ctrlKey || e.altKey)) {
                  // Shift+Enter 由输入框自己换行；Ctrl/Alt 组合需要手动插入换行
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const next = draft.slice(0, start) + '\n' + draft.slice(el.selectionEnd);
                  setDraft(next);
                  requestAnimationFrame(() => el.setSelectionRange(start + 1, start + 1));
                }
              }}
            />
            {mobile && <div className="composer-selects">{selects}</div>}
            <div className="composer-tools">
              <IconTip title={cf.api.pickImages ? '发送文件' : '添加图片或文件（也可以直接粘贴或拖进来）'}>
                <Button size="small" type="text" icon={<PaperClipOutlined />} disabled={!ready} onClick={() => void pickFiles()} />
              </IconTip>
              {cf.api.pickImages && (
                <IconTip title="从相册选图片">
                  <Button size="small" type="text" icon={<PictureOutlined />} disabled={!ready} onClick={() => void addPhotos(cf.api.pickImages)} />
                </IconTip>
              )}
              {cf.api.capturePhoto && (
                <IconTip title="拍照">
                  <Button size="small" type="text" icon={<CameraOutlined />} disabled={!ready} onClick={() => void addPhotos(cf.api.capturePhoto)} />
                </IconTip>
              )}
              {/* Antigravity 对话由网关直接驱动，暂不支持定时消息 */}
              {!agy && (
                <SchedulePicker
                  sessionId={sessionId}
                  draft={draft}
                  options={prefs}
                  disabled={!ready || !online}
                  onScheduled={() => {
                    setDraft('');
                    schedule.reload();
                  }}
                />
              )}
              {!mobile && selects}
              <span style={{ flex: 1 }} />
              {usage?.total ? <UsageRing used={usage.used ?? 0} limit={usage.total} onCompact={codex || busy || !ready || !online ? undefined : compact} note={codex ? 'Codex 会在上下文快满时自动压缩' : agy ? '到 300k 时会自动压缩' : undefined} /> : null}
              {queued ? (
                <IconTip title="取消排队，消息放回输入框">
                  <Button className="send-btn" danger type="primary" icon={<PauseOutlined />} onClick={() => cf.chat.abort(sessionId)} disabled={!online} />
                </IconTip>
              ) : busy ? (
                <>
                  <IconTip title="插话：把补充信息交给正在进行的工作，不打断它">
                    <Button className="send-btn" icon={<ArrowUpOutlined />} onClick={() => void interject()} disabled={!draft.trim() || !ready} />
                  </IconTip>
                  <IconTip title="立即发送：先停下当前任务（包括后台任务），再发这条消息">
                    <Button className="send-btn" icon={<ThunderboltOutlined />} onClick={() => void sendNow()} disabled={(!draft.trim() && !attachments.length) || !ready || uploading > 0 || !online} />
                  </IconTip>
                  <IconTip title="停止">
                    <Button className="send-btn" danger type="primary" icon={<PauseOutlined />} onClick={() => {
                      // 只剩后台任务时没有"正在运行的一轮"可停：逐个停止后台任务
                      if (state.running) cf.chat.abort(sessionId);
                      else stopBackground();
                    }} disabled={!online} />
                  </IconTip>
                </>
              ) : (
                <Button className="send-btn" type="primary" icon={<ArrowUpOutlined />} onClick={() => void send()} disabled={(!draft.trim() && !attachments.length) || uploading > 0 || !conn.keyId || !ready} />
              )}
            </div>
          </div>
          {!mobile && (
            <div className="composer-hint">
              {queued ? '' : busy ? `${shortcuts.send} 插话 · ` : `${shortcuts.send} 发送 · `}
              {shortcuts.newline} 换行
            </div>
          )}
        </div>
      </div>
    </ReplyImageSession.Provider>
  );
}

const tokens = (n?: number) => (n === undefined ? '' : n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));

function compactText(c: Extract<ChatItem, { type: 'compact' }>): string {
  if (c.phase === 'running') return '正在压缩上下文…';
  if (c.phase === 'failed') return `上下文压缩失败${c.error ? `：${c.error}` : ''}`;
  const parts = [c.trigger === 'auto' ? '已自动压缩上下文' : '已压缩上下文'];
  if (c.preTokens) parts.push(c.postTokens ? `${tokens(c.preTokens)} → ${tokens(c.postTokens)} tokens` : `${tokens(c.preTokens)} tokens`);
  if (c.durationMs) parts.push(`${Math.round(c.durationMs / 1000)} 秒`);
  return parts.join(' · ');
}

const FOCUS_KEY = 'claudefans.focusMode';
/** 专注模式：所有对话共用，记在本机 */
function useFocusMode(): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(FOCUS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggle = () =>
    setOn((v) => {
      try {
        localStorage.setItem(FOCUS_KEY, v ? '0' : '1');
      } catch {
        /* 本机存储不可用：只在这次生效 */
      }
      return !v;
    });
  return [on, toggle];
}

/** 专注模式下折起来的条目：普通工具调用和思考过程（提问、待办清单、计划这几种照常显示） */
const KEEP_TOOLS = new Set(['AskUserQuestion', 'TodoWrite', 'ExitPlanMode']);
const foldable = (item: ChatItem) => item.type === 'thinking' || (item.type === 'tool' && !KEEP_TOOLS.has(item.name));
type Row = { kind: 'item'; item: ChatItem; index: number } | { kind: 'group'; items: Array<{ item: ChatItem; index: number }> };

/** 把连在一起的工具调用、思考过程并成一组（只有一条的照常显示）。 */
function foldProcess(items: ChatItem[], from: number): Row[] {
  const rows: Row[] = [];
  let run: Array<{ item: ChatItem; index: number }> = [];
  const close = () => {
    if (run.length === 1) rows.push({ kind: 'item', ...run[0]! });
    else if (run.length) rows.push({ kind: 'group', items: run });
    run = [];
  };
  items.forEach((item, i) => {
    if (foldable(item)) run.push({ item, index: from + i });
    else {
      close();
      rows.push({ kind: 'item', item, index: from + i });
    }
  });
  close();
  return rows;
}

/** 折起来的一组：一行写"N 个工具调用"和最后一步在做什么，点开看每一步。 */
function ProcessGroup({ items }: { items: Array<{ item: ChatItem; index: number }> }) {
  const tools = items.map((x) => x.item).filter((i): i is Extract<ChatItem, { type: 'tool' }> => i.type === 'tool');
  const thoughts = items.length - tools.length;
  const last = tools[tools.length - 1];
  const state = tools.some((t) => !t.result) ? 'run' : tools.some((t) => t.result?.isError) ? 'err' : 'ok';
  const label = [tools.length ? `${tools.length} 个工具调用` : '', thoughts ? `${thoughts} 段思考` : ''].filter(Boolean).join('、');
  return (
    <details className="msg tool tool-group">
      <summary>
        <span className={`badge-dot ${tools.length ? state : 'ok'}`} />
        <ToolOutlined />
        <span className="tool-name">{label}</span>
        <span className="tool-desc">{last ? `${last.name} ${toolSummary(last.name, last.input)}` : ''}</span>
      </summary>
      <div className="tool-group-body">
        {items.map((x) => (
          <Item key={x.item.id} item={x.item} index={x.index} />
        ))}
      </div>
    </details>
  );
}

/** 右侧按钮：专注模式、上一条消息、下一条消息、跳到最下方（后三个照搬 smarttree）。 */
function MessageNavigation({ scroller, onBottom, focus, onFocus }: { scroller: React.RefObject<HTMLDivElement | null>; onBottom(): void; focus: boolean; onFocus(): void }) {
  const jump = (dir: -1 | 1) => {
    const container = scroller.current;
    if (!container) return;
    const msgs = [...container.querySelectorAll<HTMLElement>('[data-msg-index]')];
    const top = container.scrollTop;
    const target = dir < 0 ? msgs.reverse().find((el) => el.offsetTop < top - 2) : msgs.find((el) => el.offsetTop > top + 2);
    if (target) container.scrollTo({ top: target.offsetTop, behavior: 'instant' });
  };
  return (
    <div className="message-navigation">
      <button
        type="button"
        className={focus ? 'on' : undefined}
        title={focus ? '专注模式已开：工具调用和思考过程折叠成一行（点一下展开全部）' : '专注模式：把工具调用和思考过程折叠成一行'}
        aria-label="专注模式"
        aria-pressed={focus}
        onClick={onFocus}
      >
        <EyeInvisibleOutlined style={{ fontSize: 15 }} />
      </button>
      <button type="button" title="上一条消息" aria-label="上一条消息" onClick={() => jump(-1)}>↑</button>
      <button type="button" title="下一条消息" aria-label="下一条消息" onClick={() => jump(1)}>↓</button>
      <button
        type="button"
        title="跳到最下方"
        aria-label="跳到最下方"
        onClick={() => {
          onBottom();
          requestAnimationFrame(() => {
            const container = scroller.current;
            if (container) container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
          });
        }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M8 2v8M4 7l4 4 4-4M3 14h10" /></svg>
      </button>
    </div>
  );
}

const Item = memo(function Item({ item, index }: { item: ChatItem; index: number }) {
  switch (item.type) {
    case 'user':
      return (
        <CopyMenu className="msg msg-user" index={index} markdown={item.text}>
          <div className={`bubble${item.pending ? ' pending' : ''}${item.interject ? ' interject' : ''}`}>
            {item.interject && <div className="interject-tag">{item.pending ? '插话 · 等待下一步时送达' : '插话'}</div>}
            {item.attachments && item.attachments.length > 0 && (
              <div className="bubble-attachments">
                {item.attachments.map((a, i) => (
                  <AttachmentThumb key={`${i}:${a.path ?? ''}`} attachment={a} />
                ))}
              </div>
            )}
            <MessageContent copyable content={item.text} />
          </div>
        </CopyMenu>
      );
    case 'assistant':
      return (
        <CopyMenu className="msg" index={index} markdown={item.text}>
          <MessageContent copyable className="msg-assistant" content={item.text} />
        </CopyMenu>
      );
    case 'thinking':
      return (
        <details className="msg thinking">
          <summary><BulbOutlined /> 思考过程</summary>
          <div className="thinking-body">{item.text}</div>
        </details>
      );
    case 'tool':
      if (item.name === 'AskUserQuestion') return <QuestionRecord input={item.input} result={item.result} />;
      if (item.name === 'TodoWrite') return <Checklist input={item.input} />;
      if (item.name === 'ExitPlanMode') return <PlanRecord input={item.input} result={item.result} />;
      return (
        <details className="msg tool">
          <summary>
            <span className={`badge-dot ${item.result ? (item.result.isError ? 'err' : 'ok') : 'run'}`} />
            <ToolOutlined />
            <span className="tool-name">{item.name}</span>
            <span className="tool-desc">{toolSummary(item.name, item.input)}</span>
          </summary>
          <pre>{shortJson(item.input)}</pre>
          {item.result && <pre className={item.result.isError ? 'error' : undefined}>{shortJson(item.result.content)}</pre>}
        </details>
      );
    case 'notice':
      return <Alert className="msg notice" type={item.level === 'error' ? 'error' : 'info'} showIcon message={item.text} />;
    case 'compact':
      return (
        <div className={`msg compact-line ${item.phase}`}>
          <span>
            {item.phase === 'running' ? <LoadingOutlined /> : <CompressOutlined />} {compactText(item)}
          </span>
        </div>
      );
    case 'summary':
      return (
        <details className="msg thinking compact-summary">
          <summary><CompressOutlined /> 压缩后的上下文摘要</summary>
          <div className="thinking-body"><MessageContent content={item.text} /></div>
        </details>
      );
  }
});
