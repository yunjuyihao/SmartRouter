/**
 * 与安卓原生层（Java，见 android/app/src/main/java/.../NativeBridge.java）通信。
 * 原生层负责：只信任 Let's Encrypt 根证书、并核对网关 IP 的 HTTPS 与 WebSocket（OkHttp）、Android Keystore 加密保存 Key、剪贴板。
 * 异步调用用编号对应：原生层完成后调用 window.__srNative.resolve / ws 回到这里。
 */
interface NativeInterface {
  call(json: string): string;
  request(id: string, json: string): void;
  wsOpen(id: string, json: string): void;
  wsSend(id: string, text: string): void;
  wsClose(id: string, code: number, reason: string): void;
  /** 卡死诊断（1.10 起）：每秒报到一次、页面报错 */
  beat(stage: string): void;
  report(message: string): void;
}

declare global {
  interface Window {
    SRNative?: NativeInterface;
    __srNative?: {
      resolve(id: string, ok: boolean, payload: string): void;
      ws(id: string, type: string, data: string): void;
    };
  }
}

/**
 * 备用通道：部分鸿蒙手机的浏览器内核有时没把 SRNative 的方法挂上（对象在、方法是 undefined）。
 * 这时改用 window.prompt 传给原生层（MainActivity.onJsPrompt 拦下，不会弹窗），同步返回结果。
 * 浏览器会截断太长的 prompt 文字，所以分段发；只发 ASCII，免得分段切坏字符。
 */
const PART = 8000;
let fallbackReported = false;
function viaPrompt(method: string, args: unknown[]): string {
  const text = JSON.stringify({ method, args }).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  let reply: string | null = null;
  for (let at = 0; at < text.length; at += PART) {
    const last = at + PART >= text.length;
    reply = window.prompt(text.slice(at, at + PART), `srnative:${at === 0 ? 'first' : 'next'}:${last ? 'last' : 'more'}`);
    if (reply === null) throw new Error('原生层不可用，请关闭 App 后重新打开');
  }
  return reply ?? '';
}

/** 调用原生方法：每次都看一眼方法在不在，不在就走备用通道。 */
function invoke(method: keyof NativeInterface, ...args: (string | number)[]): string {
  const bridge = window.SRNative as unknown as Record<string, ((...a: (string | number)[]) => string) | undefined> | undefined;
  // 必须以 bridge.方法() 的形式调用，取出来再调会被浏览器拒绝
  if (typeof bridge?.[method] === 'function') return bridge[method]!(...args);
  if (!fallbackReported) {
    fallbackReported = true;
    viaPrompt('report', [`原生接口${bridge ? `缺少方法 ${method}` : '不存在'}，已改用备用通道`]);
  }
  return viaPrompt(method, args);
}

let counter = 0;
const nextId = () => `${Date.now().toString(36)}-${(counter++).toString(36)}`;
const pending = new Map<string, { resolve(v: string): void; reject(e: Error): void }>();
const sockets = new Map<string, NativeSocketHandlers>();

export interface NativeSocketHandlers {
  open(): void;
  message(text: string): void;
  closed(code: number, reason: string): void;
  failure(message: string): void;
}

window.__srNative = {
  resolve(id, ok, payload) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(payload);
    else p.reject(new Error(payload || '请求失败'));
  },
  ws(id, type, data) {
    const h = sockets.get(id);
    if (!h) return;
    if (type === 'open') h.open();
    else if (type === 'message') h.message(data);
    else if (type === 'closed' || type === 'failure') {
      sockets.delete(id);
      if (type === 'closed') {
        const [code, ...rest] = data.split('|');
        h.closed(Number(code) || 1006, rest.join('|'));
      } else h.failure(data);
    }
  },
};

/**
 * 卡死诊断（部分鸿蒙手机打开即卡住）：每秒告诉原生层"页面还活着"，带上启动走到哪一步、最近一次点按；
 * 页面报错也交给原生层记下。页面停止报到时原生层弹出诊断信息（见 android/.../Diag.java）。
 */
let stage = '脚本开始运行';
let lastTap = '无';
const beat = () => {
  try {
    invoke('beat', `${stage}；最近点按：${lastTap}`);
  } catch {
    /* 诊断用，失败不影响使用 */
  }
};
export function markStage(s: string) {
  stage = s;
  beat();
}
const reportError = (message: string) => {
  try {
    invoke('report', message);
  } catch {
    /* 同上 */
  }
};
setInterval(beat, 1000);
beat();
window.addEventListener('error', (e) => reportError(`${e.message || '脚本错误'}${e.filename ? ` @ ${e.filename.split('/').pop()}:${e.lineno}:${e.colno}` : ''}`));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason as { message?: string; stack?: string } | undefined;
  reportError('未处理的异步错误：' + (r?.message ?? String(e.reason)));
});
// 记录点按是否传到了页面：卡住时据此区分"页面收不到点按"与"收到了但没反应"
document.addEventListener(
  'pointerdown',
  (e) => {
    const t = e.target as HTMLElement | null;
    const cls = typeof t?.className === 'string' ? t.className.split(' ').filter(Boolean).slice(0, 2).join('.') : '';
    lastTap = `${new Date().toLocaleTimeString()} ${t?.tagName?.toLowerCase() ?? '?'}${cls ? '.' + cls : ''}`;
  },
  true,
);

/** 同步调用：安全存储、剪贴板等快速操作。 */
/** 安卓：切到后台时由前台服务保持连接，可以请用户放行后台运行 */
export const keepsAliveInBackground = true;

export function call<T = unknown>(op: string, args: Record<string, unknown> = {}): T {
  const reply = JSON.parse(invoke('call', JSON.stringify({ op, ...args }))) as { ok: boolean; value?: T; error?: string };
  if (!reply.ok) throw new Error(reply.error || op + ' 失败');
  return reply.value as T;
}

/** 网关地址与 Key 秘密（证书由 Let's Encrypt 签发，原生层只信任它的根证书并核对 IP） */
export interface Endpoint {
  origin: string;
  secret: string;
}

export interface HttpReply {
  status: number;
  body: string;
}

/** HTTPS 请求（body 为文本，或 bodyBase64 为二进制）。 */
export function request(t: Endpoint, req: { method: string; path: string; body?: string; bodyBase64?: string; contentType?: string; timeoutMs?: number }): Promise<HttpReply> {
  const id = nextId();
  return new Promise<string>((resolve, reject) => {
    // 兜底：原生层万一没有回音（系统回收了请求等），过了超时时间再多等 10 秒就放弃，不让界面一直等下去
    const guard = setTimeout(() => {
      if (pending.delete(id)) reject(new Error('网络超时'));
    }, (req.timeoutMs ?? 20_000) + 10_000);
    const done = <A extends unknown[]>(f: (...a: A) => void) => (...a: A) => (clearTimeout(guard), f(...a));
    pending.set(id, { resolve: done(resolve), reject: done(reject) });
    invoke('request', id, JSON.stringify({ ...t, ...req }));
  }).then((text) => JSON.parse(text) as HttpReply);
}

/** 打开 WebSocket；返回 send / close。 */
export function openSocket(t: Endpoint, path: string, handlers: NativeSocketHandlers) {
  const id = nextId();
  sockets.set(id, handlers);
  invoke('wsOpen', id, JSON.stringify({ ...t, path }));
  return {
    send: (text: string) => void invoke('wsSend', id, text),
    close: (code = 1000, reason = '') => {
      invoke('wsClose', id, code, reason);
      sockets.delete(id);
    },
  };
}
