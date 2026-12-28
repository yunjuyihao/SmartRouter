import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import { BrowserWindow, app, dialog, screen, shell } from 'electron';

/**
 * 诊断记录：界面卡死、界面进程或显卡进程崩溃时写一行到 userData/diagnostics.log（超过 512 KB 轮换成 .old），
 * 卡死时附上界面当时正在执行的 JS 调用栈。用户把这个文件发过来就能看出卡在哪里。
 */
const MAX_BYTES = 512 * 1024;

export function diagPath(): string {
  return join(app.getPath('userData'), 'diagnostics.log');
}

export function diagLog(line: string): void {
  try {
    const file = diagPath();
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, file + '.old');
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 写不了诊断记录不影响使用 */
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);

/** 启动时记一行环境信息；显卡信息要等 ready 之后才能读 */
export function diagStartup(gpu: boolean): void {
  diagLog(`启动 客户端 ${app.getVersion()} · Electron ${process.versions.electron} · ${process.platform} ${release()} · 显卡加速${gpu ? '开' : '关'}`);
  void app.whenReady().then(async () => {
    try {
      const d = screen.getPrimaryDisplay();
      diagLog(`屏幕 ${d.size.width}x${d.size.height} 缩放 ${d.scaleFactor}`);
      diagLog('显卡功能 ' + JSON.stringify(app.getGPUFeatureStatus()));
      const info = (await withTimeout(app.getGPUInfo('basic'), 5000)) as { gpuDevice?: Array<Record<string, unknown>> } | undefined;
      const devices = (info?.gpuDevice ?? []).map((g) => [g.vendorString || g.vendorId, g.deviceString || g.deviceId, g.driverVersion, g.active ? '使用中' : ''].filter(Boolean).join(' '));
      diagLog('显卡 ' + (devices.join(' | ') || '未知'));
    } catch (error) {
      diagLog('读取显卡信息失败：' + (error as Error).message);
    }
  });
}

/** 界面卡住时，界面进程正在执行的 JS 调用栈（取不到时说明原因） */
async function jsStack(win: BrowserWindow): Promise<string> {
  try {
    const stack = await withTimeout<string | void>(win.webContents.mainFrame.collectJavaScriptCallStack(), 3000);
    return typeof stack === 'string' && stack.trim() ? stack.trim() : '（没有取到：当时没有在执行 JS，或者等不到界面进程）';
  } catch (error) {
    return '（取调用栈失败：' + (error as Error).message + '）';
  }
}

export interface WatchOptions {
  /** 这次启动是否开着显卡加速 */
  gpu: boolean;
  /** 关闭显卡加速并重启客户端 */
  disableGpuAndRelaunch(): void;
}

/**
 * 监视主窗口：界面无响应（含 15 秒没回应心跳，不点也能发现）、界面进程崩溃、显卡进程崩溃时记录并提示。
 * 开着显卡加速时，提示里给出"关闭显卡加速并重启"；已经关了就给"重新加载界面"。同一类提示 10 分钟内最多一次。
 */
export function watchWindow(win: BrowserWindow, opts: WatchOptions): void {
  const startedAt = Date.now();
  let hungSince = 0;
  let lastPrompt = 0;
  const since = () => `启动后 ${Math.round((Date.now() - startedAt) / 1000)} 秒`;

  const prompt = async (title: string, detail: string) => {
    if (win.isDestroyed() || Date.now() - lastPrompt < 10 * 60_000) return;
    lastPrompt = Date.now();
    const buttons = opts.gpu ? ['关闭显卡加速并重启', '继续等待', '打开诊断记录'] : ['重新加载界面', '继续等待', '打开诊断记录'];
    const tail = opts.gpu
      ? '\n\n如果这台电脑经常这样，多半是显卡驱动与界面的显卡加速不兼容，关闭后一般就正常了（以后可以在“设置 → 高级”或托盘菜单里再打开）。'
      : '\n\n显卡加速已经是关闭的。可以重新加载界面试试；如果反复出现，请把诊断记录发给管理员。';
    const { response } = await dialog.showMessageBox(win, { type: 'warning', title, message: title, detail: detail + tail, buttons, defaultId: 0, cancelId: 1, noLink: true });
    if (response === 0) {
      diagLog(opts.gpu ? '用户选择：关闭显卡加速并重启' : '用户选择：重新加载界面');
      if (opts.gpu) opts.disableGpuAndRelaunch();
      else if (!win.isDestroyed()) win.webContents.reload();
    } else if (response === 2) shell.showItemInFolder(diagPath());
  };

  const hang = async (how: string) => {
    if (hungSince) return;
    hungSince = Date.now();
    diagLog(`界面无响应（${how}，${since()}）`);
    diagLog('界面 JS 调用栈：\n' + (await jsStack(win)));
    void prompt('界面没有响应', `SmartRouter Client 的界面卡住了，诊断记录已保存（${diagPath()}）。`);
  };
  const recover = () => {
    if (!hungSince) return;
    diagLog(`界面恢复响应（卡了 ${Math.round((Date.now() - hungSince) / 1000)} 秒）`);
    hungSince = 0;
  };

  win.webContents.on('unresponsive', () => void hang('系统判定无响应'));
  win.webContents.on('responsive', recover);
  win.webContents.on('render-process-gone', (_e, d) => {
    diagLog(`界面进程退出：${d.reason}（退出码 ${d.exitCode}，${since()}）`);
    if (d.reason !== 'clean-exit') void prompt('界面进程意外退出', `原因：${d.reason}（退出码 ${d.exitCode}）。诊断记录已保存（${diagPath()}）。`);
  });
  win.webContents.on('preload-error', (_e, path, error) => diagLog(`预加载脚本出错：${path} ${error.message}`));
  win.webContents.on('did-fail-load', (_e, code, desc) => diagLog(`界面加载失败：${code} ${desc}`));
  let errors = 0;
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' && errors++ < 50) diagLog(`界面报错：${e.message} (${e.sourceId}:${e.lineNumber})`);
  });

  // 心跳：不需要用户点击也能发现 JS 卡死。主进程自己被挂起（睡眠）造成的延迟不算
  let pending = false;
  let lastTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const slept = now - lastTick > 20_000;
    lastTick = now;
    if (win.isDestroyed()) return clearInterval(timer);
    // 正在加载（启动、重新加载）时脚本要等页面就绪才执行，不算卡
    if (pending || slept || win.webContents.isLoading()) return;
    pending = true;
    const sent = now;
    let late = false;
    const guard = setTimeout(() => {
      late = true;
      if (Date.now() - lastTick < 20_000 && !win.isDestroyed() && !win.webContents.isLoading()) void hang('15 秒没有回应心跳');
    }, 15_000);
    win.webContents
      .executeJavaScript('0', false)
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(guard);
        pending = false;
        if (late) {
          diagLog(`心跳在 ${Math.round((Date.now() - sent) / 1000)} 秒后才回应`);
          recover();
        }
      });
  }, 5_000);
  win.on('closed', () => clearInterval(timer));

  // 窗口等界面画出第一帧才显示；20 秒还没画出来就先显示出来并记录（多半是显卡问题）
  let painted = false;
  win.once('ready-to-show', () => (painted = true));
  setTimeout(() => {
    if (painted || win.isDestroyed()) return;
    diagLog(`界面 20 秒没有画出来（${win.webContents.isLoading() ? '还在加载' : '已加载'}）`);
    win.show();
    void prompt('界面没有显示出来', `SmartRouter Client 的界面启动后一直没有画出来，诊断记录已保存（${diagPath()}）。`);
  }, 20_000);

  app.on('child-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    diagLog(`子进程退出：${d.type}${d.name ? ' ' + d.name : ''} ${d.reason}（退出码 ${d.exitCode}，${since()}）`);
    if (d.type === 'GPU' && opts.gpu) void prompt('显卡进程崩溃', `界面的显卡加速出错（${d.reason}），画面可能不再刷新、点击没有反应。诊断记录已保存（${diagPath()}）。`);
  });
}
