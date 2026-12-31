import { join } from 'node:path';
import { BrowserWindow, app, clipboard, ipcMain, powerMonitor, shell } from 'electron';
import type { AppInfo, CloudCliCredentials, GatewayLimits, KeyPatch, KeyProvider, NewServerInput, RefreshTask } from '@shared/types';
import { Fleet } from './fleet';
import { GatewayService } from './gateways';
import { OpsService, type DeployStep } from './ops';
import { keepLegacyDataDir, migrateUserData } from './migrate';
import { FileHostKeyStore, ServerStore, TicketStore } from './store';

const AUTHOR = '云居一号';
let fleet: Fleet | undefined;
let window: BrowserWindow | undefined;

// 中文名时期（SmartRouter管理端）的数据目录照旧用；更早改名前（claudefans）保存的服务器与指纹复制过来
keepLegacyDataDir('SmartRouter管理端');
migrateUserData('claudefans', 'servers.json');

if (!app.requestSingleInstanceLock()) {
  // 两个实例同时写配置、同时连接同一批服务器会互相干扰。
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.whenReady().then(start).catch((error) => {
    console.error(error);
    app.quit();
  });
}

function createWindow() {
  window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    title: 'SmartRouter Manager',
    icon: join(__dirname, '../../resources/icon.png'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f5f5f7',
    // 一体式标题栏：系统的最小化/最大化/关闭按钮叠在界面右上角
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#ffffff', symbolColor: '#555555', height: 36 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.once('ready-to-show', () => window?.show());
  // 外部链接用系统浏览器打开，应用窗口内不导航到任何外部页面。
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(__dirname, '../renderer/index.html'));
  window.on('closed', () => (window = undefined));
}

async function start() {
  const dataDir = app.getPath('userData');
  fleet = new Fleet(new ServerStore(dataDir), new FileHostKeyStore(dataDir));
  fleet.on('servers', (views) => window?.webContents.send('fleet:servers', views));

  const handle = <A extends unknown[], R>(channel: string, fn: (...args: A) => R) =>
    ipcMain.handle(channel, (_event, ...args) => fn(...(args as A)));
  handle('app:info', (): AppInfo => ({ name: 'SmartRouter', version: app.getVersion(), author: AUTHOR }));
  handle('fleet:list', () => fleet!.views());
  handle('fleet:add', (input: NewServerInput) => fleet!.add(input));
  handle('fleet:remove', async (id: string) => {
    await fleet!.remove(id);
    // 服务器移除后，本机保存的它的 Key 一并删除
    tickets.removeServer(id);
  });
  handle('fleet:updateLogin', (id: string, input: NewServerInput) => fleet!.updateLogin(id, input));
  handle('fleet:trust', (id: string, fingerprint: string) => fleet!.trust(id, fingerprint));
  handle('fleet:reconnect', (id: string) => fleet!.reconnect(id));
  handle('fleet:refresh', (id: string, task: RefreshTask) => fleet!.refresh(id, task));
  ipcMain.on('fleet:networkOnline', () => fleet?.networkOnline());

  const ops = new OpsService(fleet!);
  ops.on('job', (id: string, job: unknown) => window?.webContents.send('ops:job', id, job));
  handle('ops:inspect', (id: string) => ops.inspect(id));
  handle('ops:job', (id: string) => ops.job(id));
  handle('ops:deploy', (id: string, step: DeployStep, options?: Record<string, unknown>) => ops.deploy(id, step, options));
  handle('ops:deployAll', (id: string, steps: Array<{ step: DeployStep; options?: Record<string, unknown> }>) => ops.deployAll(id, steps));
  handle('ops:changeAccount', (id: string, options: { username?: string; password?: string; hostname?: string }) => ops.changeAccount(id, options));
  handle('ops:rdp', (id: string) => ops.rdp(id));
  handle('ops:openCloud', (id: string) => ops.openCloud(id));
  handle('ops:cloudLogin', (id: string) => ops.cloudLogin(id));
  handle('ops:ipPolicy', (id: string, policy: { ingressIp: string; egressIp: string; lockIngress: boolean; lockEgress: boolean }) => ops.ipPolicy(id, policy));

  const tickets = new TicketStore(dataDir);
  const gateways = new GatewayService(fleet!, tickets);
  handle('gateway:status', (id: string) => gateways.status(id));
  handle('gateway:install', (id: string, cloudcli?: CloudCliCredentials) => gateways.install(id, cloudcli));
  handle('gateway:issue', (id: string, note: string, name: string) => gateways.issue(id, note, name));
  handle('gateway:updateKey', (id: string, keyId: string, patch: KeyPatch) => gateways.updateKey(id, keyId, patch));
  handle('gateway:deleteKey', (id: string, keyId: string) => gateways.deleteKey(id, keyId));
  handle('gateway:resetUsage', (id: string, keyId: string, provider?: KeyProvider) => gateways.resetUsage(id, keyId, provider));
  // 由主进程直接写剪贴板，凭证原文不经过界面
  handle('gateway:copyKey', async (id: string, keyId: string) => {
    const ticket = await gateways.savedTicket(id, keyId);
    if (!ticket) throw new Error('本机没有保存这把 Key（它是以前或在别的电脑上签发的），需要时请重新签发');
    clipboard.writeText(ticket);
  });
  handle('gateway:projects', (id: string) => gateways.projects(id));
  handle('gateway:assign', (id: string, keyId: string, path: string) => gateways.assign(id, keyId, path));
  handle('gateway:unassign', (id: string, keyId: string, path: string) => gateways.unassign(id, keyId, path));
  handle('gateway:setLimits', (id: string, limits: GatewayLimits) => gateways.setLimits(id, limits));
  handle('gateway:usage', (id: string, days: number) => gateways.usage(id, days));

  powerMonitor.on('resume', () => fleet?.networkOnline());
  powerMonitor.on('unlock-screen', () => fleet?.networkOnline());

  createWindow();
}

app.on('window-all-closed', async () => {
  await fleet?.shutdown();
  app.quit();
});
