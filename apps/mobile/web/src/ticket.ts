// 管理端签发的 cf2. 凭证（与电脑客户端 apps/client/src/main/ticket.ts 同样的校验，浏览器实现）。
export interface Ticket {
  /** 网关地址，例如 https://203.0.113.10 */
  origin: string;
  secret: string;
  name: string;
  /** sha256(secret) 前 16 位，与网关显示的 Key ID 一致 */
  id: string;
}

export const OLD_KEY = '这是旧版 Key：网关已经换成新的连接方式，请在管理端的 Key 列表里重新复制这把 Key，到这里重新粘贴（项目和对话都保留）';

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (data: Uint8Array) => hex(await crypto.subtle.digest('SHA-256', data as unknown as ArrayBuffer));

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * cf2. + base64url(JSON {u: 网关地址, k: 秘密, n: 服务器名称})。网关证书由 Let's Encrypt 签发：
 * 安卓原生层只信任它的根证书并核对 IP，iPhone 上由 Safari 按系统信任校验，Key 里不再带证书。
 */
export async function parseTicket(raw: string): Promise<Ticket> {
  const text = raw.trim();
  if (text.startsWith('cf1.')) throw new Error(OLD_KEY);
  if (!text.startsWith('cf2.')) throw new Error('这不是 SmartRouter 签发的 Key（应以 cf2. 开头）');
  let data: { u?: unknown; k?: unknown; n?: unknown };
  try {
    const b64 = text.slice(4).replace(/-/g, '+').replace(/_/g, '/');
    data = JSON.parse(new TextDecoder().decode(base64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4))));
  } catch {
    throw new Error('Key 内容损坏，请完整复制后重试');
  }
  const { u, k, n } = data;
  if (typeof u !== 'string' || !/^https:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(u)) throw new Error('Key 中的网关地址无效');
  if (typeof k !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(k)) throw new Error('Key 中的秘密无效');
  return { origin: u, secret: k, name: typeof n === 'string' ? n : '', id: (await sha256(new TextEncoder().encode(k))).slice(0, 16) };
}
