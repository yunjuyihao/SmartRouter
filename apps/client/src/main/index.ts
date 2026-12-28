import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, dialog, ipcMain, nativeImage, powerMonitor, safeStorage, shell } from 'electron';
import type { Attachment, ConnState, Interjection, RunningReply, ScheduledMessage, SearchResult, HistoryPage, HostControlState, Me, ModelOption, PermissionAnswer, Project, Provider, ProviderOption, QuotaView, SendOptions, SessionSummary, UsageSummary } from '../shared/types';
import { runningList } from '../shared/types';
import { diagLog, diagPath, diagStartup, watchWindow } from './diag';
import { GatewayClient, GatewayHttpError } from './gateway';
import { HostBridge, type HostBridgeLike } from './hostbridge';
import { KeyStore, MAX_KEYS } from './keys';
import { approvedFolders, LinuxFolders } from './linux-folders';
import { LinuxHostBridge, normalizeLinuxFolder } from './linuxbridge';
import { keepLegacyDataDir, migrateUserData } from './migrate';
import { Settings } from './settings';
import { parseTicket, type Ticket } from './ticket';

let window: BrowserWindow | undefined;
let keys: KeyStore;
let client: GatewayClient | undefined;
let bridge: HostBridgeLike;
let host: HostControlState = { state: 'offline' };
let installing = false;
let hostHello: { publicKey?: string; alias?: string } | undefined;
let hostQueue = Promise.resolve();
let hostMessage: string | undefined;
let mountedFolderKey: string | undefined;
let settings: Settings;
let folderStore: LinuxFolders;
/** 这次启动是否开着显卡加速（改设置后要重启才生效） */
let gpu = true;
let tray: Tray | undefined;
/** 退出前已经通知网关停止任务，第二次 before-quit 直接放行 */
let quitting = false;
/** 对话标题（由界面同步过来），用于完成通知 */
const titles = new Map<string, string>();

/** 保存的 Key 用不了（例如网关升级前的旧格式）时的原因，显示在连接状态里 */
let keyError: string | undefined;
const idle = (): ConnState => ({ status: 'disconnected', keyId: null, attempts: 0, outbox: 0, host, error: keyError });
const send = (channel: string, payload: unknown) => window?.webContents.send(channel, payload);
const pushState = () => send('conn:state', client ? { ...client.state(), host } : idle());

function requireClient(): GatewayClient {
  if (!client) throw new Error('尚未连接服务器');
  return client;
}

const enc = encodeURIComponent;
const iconPath = () => join(__dirname, '../../resources/icon.png');
const isLinux = process.platform === 'linux';

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** 托盘图标从启动起就在，"隐藏到托盘"随时有地方回来。 */
function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(nativeImage.createFromPath(iconPath()).resize({ width: 16, height: 16 }));
    tray.setToolTip('SmartRouter Client');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showWindow },
      { type: 'separator' },
      // 界面卡死时窗口里什么都点不了，托盘菜单仍然可用
      gpu
        ? { label: '关闭显卡加速并重启（界面卡死时用）', click: () => relaunch(false) }
        : { label: '打开显卡加速并重启', click: () => relaunch(true) },
      { label: '打开诊断记录', click: () => openDiagnostics() },
      { type: 'separator' },
      { label: '退出 SmartRouter Client', click: () => app.quit() },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  } catch {
    tray = undefined;
  }
}

/** 一轮对话结束时，窗口不在前台（最小化、在托盘里或被别的窗口挡住）就弹系统通知。 */
function notifyDone(frame: { kind?: unknown; sessionId?: unknown; aborted?: unknown }) {
  if (frame.kind !== 'complete' || frame.aborted || typeof frame.sessionId !== 'string') return;
  if (!settings.get().notifyOnDone || !Notification.isSupported()) return;
  if (window && window.isVisible() && window.isFocused() && !window.isMinimized()) return;
  const sessionId = frame.sessionId;
  const n = new Notification({ title: 'Claude 已完成', body: titles.get(sessionId) ?? '一个对话已经回复完毕', icon: iconPath() });
  n.on('click', () => {
    showWindow();
    send('app:openSession', sessionId);
  });
  n.show();
}

/** 退出、睡眠、关机前通知网关停止这把 Key 的全部任务。 */
async function stopTasks(reason: string, timeoutMs = 1_500) {
  if (!client) return;
  try {
    await client.stopAll(timeoutMs);
  } catch (error) {
    console.error(`停止任务失败（${reason}）`, error);
  }
}

/** 重启客户端；传入 hardwareAcceleration 时先改设置。界面卡死时也能用：不经过窗口关闭流程，直接退出再启动。 */
function relaunch(hardwareAcceleration?: boolean) {
  if (hardwareAcceleration !== undefined) settings.set({ hardwareAcceleration });
  diagLog(hardwareAcceleration === undefined ? '重启客户端' : `显卡加速改为${hardwareAcceleration ? '开' : '关'}，重启客户端`);
  quitting = true;
  void stopTasks('重启').finally(async () => {
    client?.stop();
    await bridge?.close?.();
    app.relaunch();
    app.exit(0);
  });
}

function openDiagnostics() {
  diagLog('打开诊断记录');
  shell.showItemInFolder(diagPath());
}

/** 打包后 OpenSSH 安装包在 resources 目录；开发时在 apps/client/resources。 */
function opensshPayload(): string {
  const packaged = join(process.resourcesPath ?? '', 'openssh', 'OpenSSH-Win64.zip');
  return existsSync(packaged) ? packaged : join(app.getAppPath(), 'resources', 'openssh', 'OpenSSH-Win64.zip');
}

// 中文名时期（SmartRouter客户端）的数据目录照旧用；更早改名前（claudefans 客户端）保存的 Key 与设置复制过来
keepLegacyDataDir('SmartRouter客户端');
migrateUserData('claudefans 客户端', 'keys.json');

if (!app.requestSingleInstanceLock()) app.quit();
else {
  // 显卡加速必须在 ready 之前决定，所以设置在这里就读
  settings = new Settings(app.getPath('userData'));
  gpu = settings.get().hardwareAcceleration;
  if (!gpu) app.disableHardwareAcceleration();
  diagStartup(gpu);
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 560,
    title: 'SmartRouter Client',
    icon: join(__dirname, '../../resources/icon.png'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#faf9f5',
    // 一体式标题栏：系统的最小化/最大化/关闭按钮叠在界面右上角，颜色随主题切换
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#f3f1ea', symbolColor: '#6f6a5e', height: 36 },
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.once('ready-to-show', () => window?.show());
  // 卡死、界面进程或显卡进程崩溃时记录诊断信息并提示（可一键关闭显卡加速重启）
  watchWindow(window, { gpu, disableGpuAndRelaunch: () => relaunch(false) });
  // Windows 注销或关机：尽量在进程被结束前通知网关停止任务（来不及也有网关的掉线宽限期兜底）
  window.on('query-session-end', () => void stopTasks('关机'));
  window.on('session-end', () => void stopTasks('关机', 800));
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(__dirname, '../renderer/index.html'));
  window.on('closed', () => (window = undefined));
}

function setHost(next: HostControlState) {
  host = next;
  pushState();
}

/**
 * Linux 的本机授权以 linux-folders.json 为准；网关的 localFolder 只用来保持说明一致。
 * 只有两边都指向同一个路径时才挂载，服务器不能单方面把某个项目改成另一个本机路径。
 */
function approvedLocalFolder(project: Project, keyId: string): string | null {
  return folderStore.approved(keyId, project.path, project.localFolder) ?? null;
}

const folderKey = (folders: string[]): string => [...new Set(folders)].sort().join('\0');

/** Linux 客户端只挂载本机批准、且服务器当前仍指向同一路径的项目文件夹。 */
async function localFolders(c: GatewayClient): Promise<string[]> {
  if (!isLinux) return [];
  const { projects } = await c.http<{ projects: Project[] }>('GET', '/v1/projects');
  const keyId = c.ticket.id;
  return approvedFolders(projects, keyId, folderStore);
}

/**
 * Linux 的目录绑定、文件选择器都会走到这里。路径必须真实存在，不能是系统目录或整个主目录；
 * 解析后的路径再保存到网关，本机沙箱和服务端说明使用同一份。
 */
async function localFolder(folder: string): Promise<string> {
  return isLinux ? normalizeLinuxFolder(folder) : folder;
}

async function prepareHostNow(c: GatewayClient, info: { publicKey?: string; alias?: string }): Promise<void> {
  if (!info.publicKey || installing) return;
  setHost({ state: 'preparing', alias: info.alias });
  let status: Awaited<ReturnType<HostBridgeLike['status']>>;
  let mountFolders: string[] = [];
  try {
    mountFolders = await localFolders(c);
    if (client !== c) return;
    status = await bridge.status(mountFolders);
  } catch (error) {
    const message = '读取本机文件夹失败：' + (error as Error).message;
    hostMessage = message;
    setHost({ state: 'failed', message, alias: info.alias });
    return;
  }
  if (status.state !== 'ready') {
    mountedFolderKey = undefined;
    hostMessage = status.message;
    setHost({ state: status.state === 'failed' ? 'failed' : 'needs-install', message: status.message, alias: info.alias });
    return;
  }
  try {
    bridge.authorize(info.publicKey);
  } catch (error) {
    mountedFolderKey = undefined;
    const message = '写入网关公钥失败：' + (error as Error).message;
    hostMessage = message;
    setHost({ state: 'failed', message, alias: info.alias });
    return;
  }
  hostMessage = status.message;
  if (client !== c) return;
  mountedFolderKey = folderKey(mountFolders);
  c.registerHost(status);
}

/**
 * 本机远程控制（始终开启）：网关每次握手后，确认本机 sshd 就绪、写入网关公钥、登记到网关。
 * Windows 未安装时由界面提示用户点一次“安装”；Linux 使用临时 sshd + bubblewrap，不修改系统 SSH 配置。
 */
function prepareHost(c: GatewayClient, info: unknown): Promise<void> {
  const h = (info ?? {}) as { publicKey?: string; alias?: string };
  hostHello = h;
  if (!h.publicKey) {
    setHost({ state: 'failed', message: '网关不支持本机远程控制，请在管理端更新网关' });
    return Promise.resolve();
  }
  const run = hostQueue.then(() => prepareHostNow(c, h));
  hostQueue = run.catch(() => undefined);
  return run;
}

function refreshHost(): Promise<void> {
  if (!client || !hostHello) return Promise.resolve();
  return prepareHost(client, hostHello);
}

/** 绑定/删除 Linux 项目文件夹后，让本机沙箱只保留当前仍在使用的目录。 */
async function refreshHostAfterFolderChange(): Promise<void> {
  if (!isLinux || !client) return;
  try {
    await refreshHost();
  } catch (error) {
    diagLog('刷新本机远程控制失败：' + (error as Error).message);
  }
}

function connect() {
  client?.stop();
  hostHello = undefined;
  hostMessage = undefined;
  mountedFolderKey = undefined;
  let ticket: Ticket;
  try {
    ticket = keys.ticket();
    keyError = undefined;
  } catch (error) {
    client = undefined;
    keyError = (error as Error).message;
    pushState();
    return;
  }
  const c = new GatewayClient(ticket);
  client = c;
  c.on('state', () => pushState());
  c.on('frame', (frame) => {
    send('chat:frame', frame);
    notifyDone(frame);
  });
  c.on('host-hello', (info) => void prepareHost(c, info));
  c.on('host-ready', (frame: { alias?: string }) => setHost({ state: 'ready', alias: frame.alias, message: hostMessage }));
  c.start();
  setHost({ state: 'offline' });
}

async function start() {
  // NixOS 等没有桌面密钥环的 Linux 上 safeStorage 默认不可用；用 Electron 的 basic_text 存储，
  // 文件权限 0600。它不是真正的系统级加密，界面上不要把它当成 DPAPI/Keychain。
  if (isLinux && (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    if (!safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true);
    diagLog('Linux 上没有可用的系统密钥环，Key 仅由文件权限保护');
  }
  keys = new KeyStore(app.getPath('userData'));
  folderStore = new LinuxFolders(app.getPath('userData'));
  app.setAppUserModelId('io.github.claudefans.client');
  bridge = isLinux ? new LinuxHostBridge() : new HostBridge(opensshPayload(), join(app.getPath('userData'), 'hostbridge'));
  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) => ipcMain.handle(channel, (_e, ...args) => fn(...(args as A)));

  handle('keys:current', () => keys.current());
  handle('keys:list', () => keys.list());
  handle('keys:set', async (ticket: string, name?: string) => {
    // 先用新 Key 实际连一次，成功后才保存并切换过去
    const parsed = parseTicket(ticket);
    const { keys: kept } = keys.list();
    if (kept.length >= MAX_KEYS && !kept.some((k) => k.id === parsed.id)) throw new Error(`最多保存 ${MAX_KEYS} 把 Key，请先删除一把`);
    const probe = new GatewayClient(parsed);
    try {
      await probe.http('GET', '/v1/me');
    } catch (error) {
      throw new Error('无法用这把 Key 连接网关：' + (error as Error).message);
    }
    const saved = keys.set(ticket, name);
    connect();
    return saved;
  });
  // 切换 Key：断开当前的，连上另一把（同一时间只连一把）
  handle('keys:use', (id: string) => {
    const before = keys.current()?.id;
    keys.use(String(id));
    if (before !== id || !client) connect();
  });
  handle('keys:remove', (id?: string) => {
    const before = keys.current()?.id;
    const target = typeof id === 'string' ? id : before;
    if (!target) return;
    const next = keys.remove(target);
    if (target !== before) return;
    // 删的是当前 Key：断开，改连剩下的另一把（没有了就保持未连接）
    client?.stop();
    client = undefined;
    keyError = undefined;
    setHost({ state: 'offline' });
    if (next) connect();
  });

  handle('conn:connect', () => connect());
  handle('conn:disconnect', () => {
    client?.stop();
    client = undefined;
    setHost({ state: 'offline' });
  });
  handle('conn:state', () => (client ? { ...client.state(), host } : idle()));
  handle('conn:installHostControl', async () => {
    if (installing) return;
    installing = true;
    setHost({ ...host, state: 'installing', message: '请在弹出的窗口中确认管理员授权…' });
    try {
      await bridge.install();
      installing = false;
      // 安装后重新握手，走一遍正常的登记流程
      if (client) connect();
    } catch (error) {
      installing = false;
      diagLog('本机远程控制安装失败：' + (error as Error).message);
      setHost({ ...host, state: 'needs-install', message: (error as Error).message });
      throw error;
    }
  });

  handle('api:me', () => requireClient().http<Me>('GET', '/v1/me'));
  handle('api:projects', async () => {
    const { projects } = await requireClient().http<{ projects: Project[] }>('GET', '/v1/projects');
    if (!isLinux) return projects;
    const keyId = requireClient().ticket.id;
    const approved = approvedFolders(projects, keyId, folderStore);
    // 别的设备或服务器删项目、改文件夹时，列表刷新会走到这里；本机沙箱也要及时撤销不再批准/不再匹配的目录。
    if (mountedFolderKey !== undefined && folderKey(approved) !== mountedFolderKey) void refreshHostAfterFolderChange();
    return projects.map((project) => ({ ...project, localFolder: approvedLocalFolder(project, keyId) }));
  });
  handle('api:createProject', async (name: string, folder: string) => {
    const keyId = requireClient().ticket.id;
    const chosen = await localFolder(folder);
    const project = (await requireClient().http<{ project: Project }>('POST', '/v1/projects', { name, folder: chosen })).project;
    if (isLinux) folderStore.set(keyId, project.path, chosen);
    await refreshHostAfterFolderChange();
    return isLinux ? { ...project, localFolder: chosen } : project;
  });
  handle('api:setFolder', async (projectId: string, folder: string) => {
    const keyId = requireClient().ticket.id;
    const chosen = await localFolder(folder);
    const project = (await requireClient().http<{ project: Project }>('PUT', `/v1/projects/${enc(projectId)}/folder`, { folder: chosen })).project;
    if (isLinux) folderStore.set(keyId, project.path, chosen);
    await refreshHostAfterFolderChange();
    return isLinux ? { ...project, localFolder: chosen } : project;
  });
  handle('api:renameProject', (projectId: string, displayName: string) => requireClient().http('PUT', `/v1/projects/${enc(projectId)}`, { displayName }));
  handle('api:deleteProject', async (projectId: string) => {
    const result = await requireClient().http('DELETE', `/v1/projects/${enc(projectId)}`);
    await refreshHostAfterFolderChange();
    return result;
  });
  handle('api:usage', (days: number) => requireClient().http<UsageSummary>('GET', `/v1/usage?days=${days}&tz=${new Date().getTimezoneOffset()}`, undefined, 60_000));
  handle('api:quota', (refresh?: boolean) => requireClient().http<QuotaView>('GET', `/v1/quota${refresh ? '?refresh=1' : ''}`, undefined, 60_000));
  handle('api:refreshQuota', () => requireClient().http<QuotaView>('POST', '/v1/quota/refresh', undefined, 90_000));
  const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv' };
  const uploadBuffer = (name: string, type: string, data: Buffer) => {
    if (data.length > 10 * 1024 * 1024) throw new Error(`${name} 超过 10 MB，无法上传`);
    return requireClient().upload<Attachment>(`/v1/assets?name=${enc(name)}&type=${enc(type)}`, data);
  };
  handle('api:pickAndUpload', async () => {
    const r = await dialog.showOpenDialog(window!, { title: '选择要发送的文件', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    const out: Attachment[] = [];
    const failed: Error[] = [];
    for (const file of r.filePaths.slice(0, 10)) {
      try {
        if (statSync(file).size > 10 * 1024 * 1024) throw new Error(`${basename(file)} 超过 10 MB，无法上传`);
        out.push(await uploadBuffer(basename(file), MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', readFileSync(file)));
      } catch (e) {
        failed.push(e instanceof Error ? e : new Error(String(e)));
      }
    }
    // 个别文件失败不影响其他已经传好的（与手机一致）
    if (failed.length && !out.length) throw failed[0]!;
    if (failed.length) void dialog.showMessageBox(window!, { type: 'warning', message: `有 ${failed.length} 个文件没有上传成功`, detail: failed.map((e) => e.message).join('\n') });
    return out;
  });
  handle('api:uploadBytes', (name: string, type: string, data: Uint8Array) => uploadBuffer(String(name).slice(0, 200), String(type).slice(0, 100), Buffer.from(data)));
  // 聊天记录里图片的缩略图：图片已清理（或网关太旧没有这个接口）时返回 null，界面改显示文件图标
  handle('api:assetImage', (path: string) =>
    requireClient()
      .http<{ dataUrl?: unknown }>('GET', `/v1/assets/image?path=${encodeURIComponent(String(path))}`, undefined, 60_000)
      .then(
        (r) => (typeof r?.dataUrl === 'string' && r.dataUrl.startsWith('data:image/') ? r.dataUrl : null),
        (e) => (e instanceof GatewayHttpError && e.status === 404 ? null : Promise.reject(e)),
      ),
  );
  handle('api:pickFolder', async () => {
    const result = await dialog.showOpenDialog(window!, { title: '选择这个项目在本机的文件夹', properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  handle('api:sessions', (projectId: string, offset = 0) =>
    requireClient().http<{ sessions: SessionSummary[]; hasMore?: boolean; total?: number }>('GET', `/v1/projects/${enc(projectId)}/sessions?limit=50&offset=${offset}`));
  handle('api:createSession', (projectId: string, provider?: Provider) =>
    requireClient().http<{ sessionId: string }>('POST', '/v1/sessions', provider && provider !== 'claude' ? { projectId, provider } : { projectId }));
  handle('api:sessionProvider', async (sessionId: string): Promise<Provider> => {
    const { provider } = await requireClient().http<{ provider?: string }>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
    return provider === 'codex' || provider === 'agy' ? provider : 'claude';
  });
  handle('api:providers', async () => {
    try {
      return (await requireClient().http<{ providers: ProviderOption[] }>('GET', '/v1/providers?agy=1')).providers;
    } catch (error) {
      // 网关 0.24.0 以前只有 Claude
      if (error instanceof GatewayHttpError && error.status === 404) return [{ id: 'claude', label: 'Claude Code', ready: true }] satisfies ProviderOption[];
      throw error;
    }
  });
  handle('api:history', (sessionId: string, page?: { limit?: number; offset?: number }) => {
    const limit = Math.min(500, Math.max(1, Math.floor(Number(page?.limit) || 150)));
    const offset = Math.max(0, Math.floor(Number(page?.offset) || 0));
    return requireClient().http<HistoryPage>('GET', `/v1/sessions/${enc(sessionId)}/messages?limit=${limit}&offset=${offset}`, undefined, 60_000);
  });
  handle('api:renameSession', (sessionId: string, summary: string) => requireClient().http('PUT', `/v1/sessions/${enc(sessionId)}`, { summary }));
  handle('api:archiveSession', (sessionId: string) => requireClient().http('DELETE', `/v1/sessions/${enc(sessionId)}`));
  handle('api:search', async (q: string) => (await requireClient().http<{ results: SearchResult[] }>('GET', `/v1/search?q=${enc(String(q).slice(0, 200))}`, undefined, 30_000)).results);
  handle('api:models', async (provider?: Provider) => {
    const data = await requireClient().http<{ models?: { OPTIONS?: ModelOption[] } }>('GET', provider && provider !== 'claude' ? `/v1/models?provider=${provider}` : '/v1/models');
    return data.models?.OPTIONS ?? [];
  });

  ipcMain.on('chat:watch', (_e, sessionId: string) => client?.watch(sessionId));
  ipcMain.on('chat:unwatch', (_e, sessionId: string) => client?.unwatch(sessionId));
  handle('chat:send', (sessionId: string, content: string, options: SendOptions) => requireClient().send(sessionId, content, options));
  ipcMain.on('chat:abort', (_e, sessionId: string) => client?.abort(sessionId));
  ipcMain.on('chat:stopTask', (_e, sessionId: string, taskId: string) => client?.stopTask(String(sessionId), String(taskId)));
  handle('api:running', async () => runningList(await requireClient().http<RunningReply>('GET', '/v1/running')));
  handle('chat:sendNow', (sessionId: string, content: string, options: SendOptions) => requireClient().sendNow(sessionId, content, options));
  handle('chat:interject', (sessionId: string, content: string) => requireClient().interject(sessionId, String(content).slice(0, 20_000)));
  handle('api:scheduled', async (sessionId?: string) =>
    (await requireClient().http<{ scheduled: ScheduledMessage[] }>('GET', sessionId ? `/v1/sessions/${enc(sessionId)}/scheduled` : '/v1/scheduled')).scheduled);
  handle('api:schedule', async (sessionId: string, content: string, scheduledFor: string, options: SendOptions) =>
    (await requireClient().http<{ scheduled: ScheduledMessage }>('POST', `/v1/sessions/${enc(sessionId)}/scheduled`, { content, scheduledFor, options })).scheduled);
  handle('api:cancelScheduled', (sessionId: string, id: string) => requireClient().http('DELETE', `/v1/sessions/${enc(sessionId)}/scheduled/${enc(id)}`));
  handle('api:interjections', async (sessionId: string) => (await requireClient().http<{ interjections: Interjection[] }>('GET', `/v1/sessions/${enc(sessionId)}/interjections`)).interjections);
  ipcMain.on('chat:answer', (_e, a: PermissionAnswer) => client?.answer(a.requestId, a.allow, a.updatedInput, a.message));

  // 睡眠前停止任务；唤醒后只重新连上，不自动继续
  powerMonitor.on('suspend', () => void stopTasks('睡眠'));
  powerMonitor.on('shutdown', () => void stopTasks('关机', 800));
  powerMonitor.on('resume', () => client?.nudge(true));
  powerMonitor.on('unlock-screen', () => client?.nudge());
  ipcMain.on('net:online', () => client?.nudge());
  ipcMain.on('window:chrome', (_e, colors: { color: string; symbol: string; bg: string }) => {
    if (!window || !/^#[0-9a-f]{6}$/i.test(colors.color) || !/^#[0-9a-f]{6}$/i.test(colors.symbol)) return;
    try {
      window.setTitleBarOverlay({ color: colors.color, symbolColor: colors.symbol, height: 36 });
      window.setBackgroundColor(colors.bg);
    } catch {
      /* 非 Windows 平台没有标题栏叠加层 */
    }
  });

  handle('settings:get', () => settings.get());
  handle('settings:set', (patch: unknown) => settings.set(patch));
  handle('app:openDiagnostics', () => openDiagnostics());
  handle('app:relaunch', () => relaunch());
  handle('window:hideToTray', () => {
    if (!window || !tray) return false;
    window.hide();
    return true;
  });
  ipcMain.on('chat:titles', (_e, list: unknown) => {
    if (!Array.isArray(list)) return;
    titles.clear();
    for (const item of list.slice(0, 5000)) {
      const [id, title] = Array.isArray(item) ? item : [];
      if (typeof id === 'string' && typeof title === 'string') titles.set(id, title.slice(0, 120));
    }
  });
  // 复制消息：纯文本给普通输入框，HTML（含 Word 公式）给 Word，一次写入
  handle('clipboard:writeRich', (payload: unknown) => {
    const { text, html } = (payload ?? {}) as { text?: unknown; html?: unknown };
    if (typeof text !== 'string' || typeof html !== 'string') throw new Error('剪贴板数据无效');
    if (Buffer.byteLength(text) + Buffer.byteLength(html) > 32 * 1024 * 1024) throw new Error('复制内容过大，请缩小选区后重试');
    clipboard.write({ text, html });
  });

  setupTray();
  createWindow();
  // 已保存 Key 时启动即连接
  if (keys.current()) connect();
}

// 退出前先请网关停止任务（最多等 1.5 秒），再真正退出
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void stopTasks('退出').finally(async () => {
    client?.stop();
    await bridge?.close?.();
    app.quit();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});
