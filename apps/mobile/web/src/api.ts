// 手机版 window.claudefans：与电脑客户端 preload 暴露的接口一致（ClientApi），这样界面代码可以直接复用。
import { DEFAULT_SETTINGS, normalizeSettings } from '@shared/settings';
import type {
  AppSettings,
  Attachment,
  ClientApi,
  ConnState,
  Frame,
  HistoryPage,
  Interjection,
  Me,
  ModelOption,
  Project,
  ProviderOption,
  QuotaView,
  RunningReply,
  ScheduledMessage,
  SearchResult,
  SessionSummary,
  UsageSummary,
} from '@shared/types';
import { fetchReplyImage, runningList } from '@shared/types';
import { GatewayHttpError, MobileGateway } from './gateway';
import { PhoneKeys } from './keys';
import { call, keepsAliveInBackground } from './native';
import { parseTicket, type Ticket } from './ticket';

const enc = encodeURIComponent;
const SETTINGS = 'smartrouter.settings';
const FONT_MIGRATED = 'smartrouter.mobileFont';
/** 手机屏幕小：默认字号比电脑小 2 号 */
const MOBILE_DEFAULTS: AppSettings = { ...DEFAULT_SETTINGS, fontSize: DEFAULT_SETTINGS.fontSize - 2 };

let client: MobileGateway | undefined;
const stateListeners = new Set<(s: ConnState) => void>();
const frameListeners = new Set<(f: Frame) => void>();
/** 保存的 Key 用不了（例如网关升级前的旧格式）时的原因，显示在连接状态里 */
let keyError: string | undefined;
const idle = (): ConnState => ({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0, error: keyError });
const pushState = () => {
  const s = client ? client.state() : idle();
  for (const fn of stateListeners) fn(s);
};

function requireClient(): MobileGateway {
  if (!client) throw new Error('尚未连接服务器');
  return client;
}

/** 保存的 Key（最多三把）：安卓由原生层用 Keystore 加密保存，界面只拿到名称与地址。 */
const saved = new PhoneKeys({
  get: (name) => call<string | null>('secureGet', { name }),
  set: (name, value) => void call('secureSet', { name, value }),
  remove: (name) => void call('secureRemove', { name }),
});

/** 每次连接、断开加一：连接前要先读 Key（异步），读完发现又切换过，就不再连这一把 */
let turn = 0;

function connect(ticket: Ticket) {
  turn++;
  client?.stop();
  const c = new MobileGateway(ticket);
  client = c;
  c.onState(() => pushState());
  c.onFrame((f) => {
    // 切换 Key 后，上一把 Key 晚到的消息不再交给界面
    if (client !== c) return;
    for (const fn of frameListeners) fn(f);
  });
  c.start();
  pushState();
}

function disconnect(error?: string) {
  turn++;
  client?.stop();
  client = undefined;
  keyError = error;
  pushState();
}

async function connectSaved() {
  const mine = ++turn;
  let ticket: Ticket | null;
  try {
    ticket = await saved.ticket();
  } catch (error) {
    if (mine === turn) disconnect((error as Error).message);
    return;
  }
  if (mine !== turn || !ticket) return;
  try {
    connect(ticket);
    keyError = undefined;
  } catch (error) {
    disconnect((error as Error).message);
  }
}

/**
 * 手机上选文件：用隐藏的 <input type=file>（WebView 的文件选择由原生层接管）。
 * files：系统文件选择器；images：直接打开相册（原生层看到只要图片就打开图库）；camera：直接打开相机。
 * 取消（包括在相册里直接按返回）时返回空数组：优先用浏览器的 cancel 事件；
 * 不支持该事件的系统，回到页面后稍等仍没有文件就当作取消。
 */
function pickFiles(mode: 'files' | 'images' | 'camera' = 'files'): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    if (mode === 'camera') {
      input.accept = 'image/*';
      input.setAttribute('capture', 'environment');
    } else {
      input.multiple = true;
      if (mode === 'images') input.accept = 'image/*';
    }
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (files: File[]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onBack);
      input.remove();
      resolve(files);
    };
    const onBack = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      timer = setTimeout(() => finish([...(input.files ?? [])]), 1500);
    };
    input.addEventListener('change', () => finish([...(input.files ?? [])]));
    input.addEventListener('cancel', () => finish([]));
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onBack);
    document.body.appendChild(input);
    input.click();
  });
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
const MB = 1024 * 1024;
/** 单个文件从读取、压缩到上传完成的时间上限 */
const FILE_LIMIT_MS = 15_000;

function withLimit<T>(work: Promise<T>, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} 上传超时（超过 ${FILE_LIMIT_MS / 1000} 秒），已放弃。请检查网络或换个小一点的文件`)), FILE_LIMIT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * 逐个上传选中的文件：每个文件有时间上限，失败的跳过、其余照常上传。
 * 全部失败时抛出第一个错误；部分失败时抛出的错误带上已上传成功的附件（attachments），界面照样加上它们。
 */
async function uploadEach<T>(files: File[], one: (f: File) => Promise<T>): Promise<T[]> {
  const out: T[] = [];
  const errors: string[] = [];
  for (const f of files) {
    try {
      out.push(await withLimit(one(f), f.name || '文件'));
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  if (errors.length) throw Object.assign(new Error(errors.join('；')), { attachments: out });
  return out;
}

/** 读取手机上的文件；先看大小，免得把超大文件整个读进内存（云盘里的文件可能要先下载，读取也受时间上限约束）。 */
async function readFile(f: File, maxBytes = 10 * MB): Promise<Uint8Array> {
  const name = f.name || '文件';
  if (f.size > maxBytes) throw new Error(`${name} 超过 ${Math.round(maxBytes / MB)} MB，无法上传`);
  return new Uint8Array(await f.arrayBuffer());
}

/** 压缩并上传一张照片，带上本地预览。 */
async function uploadPhoto(to: MobileGateway, file: File, name: string): Promise<Attachment & { preview?: string }> {
  // 原图最多 40 MB（压缩后通常不到 1 MB）
  if (file.size > 40 * MB) throw new Error(`${name} 超过 40 MB，无法上传`);
  const photo = await compressPhoto(file);
  const uploaded = await uploadBytes(to, name, photo.type, photo.data);
  return { ...uploaded, preview: URL.createObjectURL(new Blob([photo.data as unknown as ArrayBuffer], { type: photo.type })) };
}

/**
 * 手机照片常有 5–10 MB：上传前按长边 2560 像素缩小并转成 JPEG（通常不到 1 MB），
 * 并按照片里的方向信息转正。读不了（例如格式不支持）就原样上传。
 */
async function compressPhoto(file: File): Promise<{ data: Uint8Array; type: string }> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (blob) return { data: new Uint8Array(await blob.arrayBuffer()), type: 'image/jpeg' };
  } catch {
    /* 原样上传 */
  }
  return { data: await readFile(file), type: file.type || 'image/jpeg' };
}

/** to：开始选文件时连着的那把 Key。一次传多个文件时中途切换了 Key，剩下的不会传到另一把 Key 名下。 */
const uploadBytes = (to: MobileGateway, name: string, type: string, data: Uint8Array) => {
  if (data.length > 10 * MB) throw new Error(`${name} 超过 10 MB，无法上传`);
  if (to !== client && to.ticket.id !== client?.ticket.id) throw new Error('连接已断开或切换了 Key，上传取消');
  return to.upload<Attachment>(`/v1/assets?name=${enc(name.slice(0, 200))}&type=${enc(type.slice(0, 100))}`, data);
};

const http = <T>(method: string, path: string, body?: unknown, timeoutMs?: number) => requireClient().http<T>(method, path, body, timeoutMs);

export const api: ClientApi = {
  platform: 'mobile',
  background: keepsAliveInBackground
    ? {
        allowed: () => call<boolean>('bgAllowed'),
        request: () => void call('bgRequest'),
        settings: () => void call('bgSettings'),
      }
    : undefined,
  keys: {
    current: () => saved.current(),
    list: () => saved.list(),
    set: async (raw, name) => {
      const ticket = await parseTicket(raw);
      await saved.checkRoom(ticket.id);
      // 先用新 Key 实际连一次，成功后才保存并切换过去
      const probe = new MobileGateway(ticket);
      try {
        await probe.http('GET', '/v1/me');
      } catch (error) {
        throw new Error('无法用这把 Key 连接网关：' + (error as Error).message);
      }
      const key = await saved.set(raw, name);
      await connectSaved();
      return key;
    },
    // 切换 Key：断开当前的，连上另一把（同一时间只连一把）
    use: async (id) => {
      if ((await saved.use(id)) || !client) await connectSaved();
    },
    remove: async (id) => {
      if (!(await saved.remove(id))) return;
      // 删的是当前 Key：断开，改连剩下的另一把（没有了就保持未连接）
      disconnect();
      await connectSaved();
    },
  },
  conn: {
    connect: () => connectSaved(),
    installHostControl: () => Promise.reject(new Error('手机不需要本机远程控制')),
    disconnect: async () => disconnect(),
    state: async () => (client ? client.state() : idle()),
    onState: (listener) => {
      stateListeners.add(listener);
      return () => void stateListeners.delete(listener);
    },
  },
  api: {
    me: () => http<Me>('GET', '/v1/me'),
    projects: async () => (await http<{ projects: Project[] }>('GET', '/v1/projects')).projects,
    createProject: async (name, folder) => (await http<{ project: Project }>('POST', '/v1/projects', folder ? { name, folder } : { name })).project,
    setFolder: () => Promise.reject(new Error('手机上不能绑定本机文件夹，请在电脑客户端上操作')),
    renameProject: async (projectId, displayName) => void (await http('PUT', `/v1/projects/${enc(projectId)}`, { displayName })),
    deleteProject: async (projectId) => void (await http('DELETE', `/v1/projects/${enc(projectId)}`)),
    usage: (days) => http<UsageSummary>('GET', `/v1/usage?days=${days}&tz=${new Date().getTimezoneOffset()}`, undefined, 60_000),
    quota: (refresh) => http<QuotaView>('GET', `/v1/quota${refresh ? '?refresh=1' : ''}`, undefined, 60_000),
    refreshQuota: () => http<QuotaView>('POST', '/v1/quota/refresh', undefined, 90_000),
    pickAndUpload: async (onUpload) => {
      const to = requireClient();
      const files = (await pickFiles()).slice(0, 10);
      if (!files.length) return [];
      onUpload?.(files.length);
      return uploadEach(files, async (f) => uploadBytes(to, f.name || '附件', f.type || 'application/octet-stream', await readFile(f)));
    },
    uploadBytes: async (name, type, data) => uploadBytes(requireClient(), String(name), String(type), data),
    // 聊天记录里图片的缩略图：图片已清理（或网关太旧）时为 null，界面改显示文件图标
    assetImage: (path) =>
      http<{ dataUrl?: unknown }>('GET', `/v1/assets/image?path=${enc(path)}`, undefined, 60_000).then(
        (r) => (typeof r?.dataUrl === 'string' && r.dataUrl.startsWith('data:image/') ? r.dataUrl : null),
        (e) => (e instanceof GatewayHttpError && e.status === 404 ? null : Promise.reject(e)),
      ),
    replyImage: (sessionId, path, known) => fetchReplyImage((p) => http('GET', p, undefined, 90_000), sessionId, path, known),
    capturePhoto: async (onUpload) => {
      const to = requireClient();
      const [file] = await pickFiles('camera');
      if (!file) return [];
      onUpload?.(1);
      return uploadEach([file], (f) => uploadPhoto(to, f, `照片-${stamp()}.jpg`));
    },
    pickImages: async (onUpload) => {
      const to = requireClient();
      const files = (await pickFiles('images')).slice(0, 9);
      if (!files.length) return [];
      onUpload?.(files.length);
      return uploadEach(files, async (f) =>
        // GIF 压缩会丢掉动画：原样上传；其他图片缩小后以 JPEG 上传
        f.type === 'image/gif' ? uploadBytes(to, f.name || '图片.gif', f.type, await readFile(f)) : uploadPhoto(to, f, (f.name || `图片-${stamp()}`).replace(/\.[^.]*$/, '') + '.jpg'),
      );
    },
    pickFolder: async () => null,
    sessions: (projectId, offset = 0) => http<{ sessions: SessionSummary[]; hasMore?: boolean; total?: number }>('GET', `/v1/projects/${enc(projectId)}/sessions?limit=50&offset=${offset}`),
    createSession: (projectId, provider) => http<{ sessionId: string }>('POST', '/v1/sessions', provider && provider !== 'claude' ? { projectId, provider } : { projectId }),
    sessionProvider: async (sessionId) => {
      const { provider } = await http<{ provider?: string }>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
      return provider === 'codex' || provider === 'agy' ? provider : 'claude';
    },
    providers: async () => {
      try {
        return (await http<{ providers: ProviderOption[] }>('GET', '/v1/providers?agy=1')).providers;
      } catch (error) {
        // 网关 0.24.0 以前只有 Claude
        if ((error as { status?: number }).status === 404) return [{ id: 'claude', label: 'Claude Code', ready: true }];
        throw error;
      }
    },
    history: (sessionId, page) => {
      const limit = Math.min(500, Math.max(1, Math.floor(Number(page?.limit) || 150)));
      const offset = Math.max(0, Math.floor(Number(page?.offset) || 0));
      return http<HistoryPage>('GET', `/v1/sessions/${enc(sessionId)}/messages?limit=${limit}&offset=${offset}`, undefined, 60_000);
    },
    renameSession: async (sessionId, summary) => void (await http('PUT', `/v1/sessions/${enc(sessionId)}`, { summary })),
    archiveSession: async (sessionId) => void (await http('DELETE', `/v1/sessions/${enc(sessionId)}`)),
    models: async (provider) => (await http<{ models?: { OPTIONS?: ModelOption[] } }>('GET', provider && provider !== 'claude' ? `/v1/models?provider=${provider}` : '/v1/models')).models?.OPTIONS ?? [],
    search: async (q) => (await http<{ results: SearchResult[] }>('GET', `/v1/search?q=${enc(String(q).slice(0, 200))}`, undefined, 30_000)).results,
    running: async () => runningList(await http<RunningReply>('GET', '/v1/running')),
    interjections: async (sessionId) => (await http<{ interjections: Interjection[] }>('GET', `/v1/sessions/${enc(sessionId)}/interjections`)).interjections,
    scheduled: async (sessionId) => (await http<{ scheduled: ScheduledMessage[] }>('GET', sessionId ? `/v1/sessions/${enc(sessionId)}/scheduled` : '/v1/scheduled')).scheduled,
    schedule: async (sessionId, content, scheduledFor, options) => (await http<{ scheduled: ScheduledMessage }>('POST', `/v1/sessions/${enc(sessionId)}/scheduled`, { content, scheduledFor, options })).scheduled,
    cancelScheduled: async (sessionId, id) => void (await http('DELETE', `/v1/sessions/${enc(sessionId)}/scheduled/${enc(id)}`)),
  },
  settings: {
    get: async () => {
      try {
        const raw = JSON.parse(localStorage.getItem(SETTINGS) ?? 'null') as Partial<AppSettings> | null;
        // 手机默认字号比电脑小 2 号。以前存下的还是旧默认值（15）的，一次性改成新默认值
        if (raw && raw.fontSize === DEFAULT_SETTINGS.fontSize && !localStorage.getItem(FONT_MIGRATED)) {
          raw.fontSize = MOBILE_DEFAULTS.fontSize;
          localStorage.setItem(SETTINGS, JSON.stringify(raw));
        }
        localStorage.setItem(FONT_MIGRATED, '1');
        return normalizeSettings(raw, MOBILE_DEFAULTS);
      } catch {
        return { ...MOBILE_DEFAULTS };
      }
    },
    set: async (patch) => {
      const current = await api.settings.get();
      const next: AppSettings = normalizeSettings({ ...current, ...patch, shortcuts: { ...current.shortcuts, ...(patch.shortcuts ?? {}) } }, current);
      try {
        localStorage.setItem(SETTINGS, JSON.stringify(next));
      } catch {
        /* 存不下也不影响使用 */
      }
      return next;
    },
  },
  app: {
    hideToTray: async () => false,
    onOpenSession: () => () => undefined,
    setTitles: () => undefined,
    writeRichClipboard: async ({ text, html }) => void call('copy', { text, html }),
  },
  chat: {
    watch: (sessionId) => client?.watch(sessionId),
    unwatch: (sessionId) => client?.unwatch(sessionId),
    send: async (sessionId, content, options) => requireClient().send(sessionId, content, options),
    abort: (sessionId) => client?.abort(sessionId),
    stopTask: (sessionId, taskId) => client?.stopTask(sessionId, taskId),
    answer: (a) => client?.answer(a.requestId, a.allow, a.updatedInput, a.message),
    sendNow: async (sessionId, content, options) => requireClient().sendNow(sessionId, content, options),
    interject: async (sessionId, content) => requireClient().interject(sessionId, String(content).slice(0, 20_000)),
    onFrame: (listener) => {
      frameListeners.add(listener);
      return () => void frameListeners.delete(listener);
    },
  },
};

/** 网络恢复、从后台回到前台：立即重连。 */
export function installLifecycle() {
  window.addEventListener('online', () => client?.nudge());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') client?.nudge(true);
  });
  // 已保存 Key 时启动即连接
  void connectSaved().catch(() => undefined);
}
