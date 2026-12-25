/**
 * iPhone 网页版的"原生层"：接口与 native.ts（安卓 Java 层）完全相同，用浏览器自带的能力实现，
 * 打包网页版时由 vite 把 './native' 换成这个文件（见 vite.config.ts 的 webapp 模式）。
 *
 * - 网页由网关本身提供，只连回同一个地址（同源），证书是 Let's Encrypt 为网关 IP 签发的，Safari 直接信任；
 * - HTTPS 请求用 fetch，Key 放在 Authorization 请求头；
 * - WebSocket 不能加请求头，Key 放在子协议里（"smartrouter" + "key.<秘密>"）；
 * - Key 存在本站的 localStorage（主屏幕上的网页 App 有自己独立的存储）。
 */

export interface NativeSocketHandlers {
  open(): void;
  message(text: string): void;
  closed(code: number, reason: string): void;
  failure(message: string): void;
}

export interface Endpoint {
  origin: string;
  secret: string;
}

export interface HttpReply {
  status: number;
  body: string;
}

const STORE = 'smartrouter.secure.';

function sameOrigin(t: Endpoint) {
  if (t.origin.replace(/\/+$/, '') !== location.origin) {
    throw new Error(`这把 Key 属于 ${t.origin}，请在 Safari 里打开这个地址使用`);
  }
}

function copy(text: string, html?: string) {
  const plain = () => navigator.clipboard?.writeText(text).catch(() => undefined);
  try {
    if (html && typeof ClipboardItem !== 'undefined') {
      void navigator.clipboard
        .write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) })])
        .catch(plain);
      return;
    }
  } catch {
    /* 退回纯文本 */
  }
  void plain();
}

/** 同步调用：保存 Key、剪贴板。 */
/** iPhone 网页版：Safari 切到后台就会暂停页面，无法保持连接 */
export const keepsAliveInBackground = false;

export function call<T = unknown>(op: string, args: Record<string, unknown> = {}): T {
  const name = STORE + String(args.name ?? '');
  switch (op) {
    case 'secureGet':
      try {
        return localStorage.getItem(name) as T;
      } catch {
        return null as T;
      }
    case 'secureSet':
      try {
        localStorage.setItem(name, String(args.value ?? ''));
      } catch {
        throw new Error('无法保存 Key：请关闭 Safari 的"无痕浏览"后重试');
      }
      return undefined as T;
    case 'secureRemove':
      try {
        localStorage.removeItem(name);
      } catch {
        /* 忽略 */
      }
      return undefined as T;
    case 'copy':
      copy(String(args.text ?? ''), typeof args.html === 'string' ? args.html : undefined);
      return undefined as T;
    default:
      throw new Error('网页版不支持：' + op);
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** HTTPS 请求（body 为文本，或 bodyBase64 为二进制）。网络错误抛异常，HTTP 错误照常返回状态码。 */
export async function request(t: Endpoint, req: { method: string; path: string; body?: string; bodyBase64?: string; contentType?: string; timeoutMs?: number }): Promise<HttpReply> {
  sameOrigin(t);
  // 与安卓版一样标明是手机：网关据此不要求绑定电脑文件夹
  const headers: Record<string, string> = { authorization: 'Bearer ' + t.secret, 'x-smartrouter-client': 'mobile' };
  let body: BodyInit | undefined;
  if (req.bodyBase64 !== undefined) {
    body = base64ToBytes(req.bodyBase64) as unknown as BodyInit;
    headers['content-type'] = req.contentType ?? 'application/octet-stream';
  } else if (req.body !== undefined) {
    body = req.body;
    headers['content-type'] = req.contentType ?? 'application/json';
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 20_000);
  try {
    const res = await fetch(req.path, { method: req.method, headers, body, signal: controller.signal, cache: 'no-store', credentials: 'omit' });
    return { status: res.status, body: await res.text() };
  } catch (error) {
    throw new Error(controller.signal.aborted ? '请求超时' : '无法连接网关：' + ((error as Error).message || '网络错误'));
  } finally {
    clearTimeout(timer);
  }
}

/** 打开 WebSocket；返回 send / close。 */
export function openSocket(t: Endpoint, path: string, handlers: NativeSocketHandlers) {
  sameOrigin(t);
  let ws: WebSocket;
  try {
    ws = new WebSocket(`wss://${location.host}${path}`, ['smartrouter', 'key.' + t.secret]);
  } catch (error) {
    setTimeout(() => handlers.failure((error as Error).message || '无法连接网关'), 0);
    return { send: () => undefined, close: () => undefined };
  }
  let done = false;
  ws.onopen = () => handlers.open();
  ws.onmessage = (event) => handlers.message(typeof event.data === 'string' ? event.data : '');
  ws.onclose = (event) => {
    if (done) return;
    done = true;
    handlers.closed(event.code || 1006, event.reason || '');
  };
  return {
    send: (text: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    close: (code = 1000, reason = '') => {
      done = true;
      // 浏览器只允许 1000 或 3000–4999
      try {
        ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason.slice(0, 120));
      } catch {
        /* 已关闭 */
      }
    },
  };
}

/** 卡死诊断只在安卓版里有（见 native.ts）。 */
export function markStage(_stage: string) {}
