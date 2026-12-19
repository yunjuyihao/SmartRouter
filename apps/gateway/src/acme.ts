import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

/**
 * 最小的 ACME 客户端（RFC 8555），只做一件事：向 Let's Encrypt 为网关的公网 IP 申请 6 天短期证书。
 *
 * - IP 证书只能用 shortlived 档（profile），验证只能用 http-01 或 tls-alpn-01：这里用 http-01，
 *   Let's Encrypt 从多个地点访问 http://<IP>/.well-known/acme-challenge/<token>，由网关的 80 端口应答。
 * - 不提供邮箱（不需要，也不把任何个人信息交给第三方）。
 * - 只依赖 Node 自带的库；证书签名请求（CSR）在这里直接按 DER 拼出来，不依赖 openssl。
 */

export const LETSENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
export const LETSENCRYPT_STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';

export interface AcmeOptions {
  directory: string;
  /** 账户私钥（PEM，P-256）；首次申请时生成，之后沿用 */
  accountKey: string;
  ip: string;
  /** http-01 应答：token → keyAuthorization，由 80 端口的处理函数读取 */
  challenges: Map<string, string>;
  log?: (message: string) => void;
  /** 轮询间隔与验证、签发的总等待时间（测试时缩短） */
  pollMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface IssuedCert {
  /** 服务器私钥（PEM） */
  key: string;
  /** 服务器证书 + 中间证书（PEM） */
  cert: string;
}

export class AcmeError extends Error {
  readonly type: string;

  constructor(message: string, type = '') {
    super(message);
    this.type = type;
  }
}

export function newAccountKey(): string {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
}

const b64u = (data: Buffer | string) => Buffer.from(data).toString('base64url');

function jwkOf(key: KeyObject): { crv: string; kty: string; x: string; y: string } {
  const { crv, kty, x, y } = key.export({ format: 'jwk' }) as Record<string, string>;
  return { crv: crv!, kty: kty!, x: x!, y: y! };
}

/** RFC 7638 指纹：按字典序的必需字段 */
export function thumbprint(key: KeyObject): string {
  const { crv, kty, x, y } = jwkOf(key);
  return b64u(createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest());
}

// ---- DER 编码（只用到 CSR 需要的几种） ----
function der(tag: number, content: Buffer): Buffer {
  const n = content.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, content]);
}
const seq = (...items: Buffer[]) => der(0x30, Buffer.concat(items));
function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    for (let v = p >> 7; v > 0; v >>= 7) stack.unshift((v & 0x7f) | 0x80);
    bytes.push(...stack);
  }
  return der(0x06, Buffer.from(bytes));
}

function ipBytes(ip: string): Buffer {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) throw new AcmeError('不是有效的 IPv4 地址：' + ip);
  return Buffer.from(parts);
}

/** 证书签名请求：主题为空，subjectAltName 只有这个 IP，ECDSA P-256 + SHA-256 签名。 */
export function buildCsr(privateKeyPem: string, ip: string): Buffer {
  const key = createPrivateKey(privateKeyPem);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const san = seq(oid('2.5.29.17'), der(0x04, seq(der(0x87, ipBytes(ip)))));
  const extensionRequest = seq(oid('1.2.840.113549.1.9.14'), der(0x31, seq(san)));
  const info = seq(der(0x02, Buffer.from([0])), seq(), spki, der(0xa0, extensionRequest));
  const signature = sign('sha256', info, key);
  return seq(info, seq(oid('1.2.840.10045.4.3.2')), der(0x03, Buffer.concat([Buffer.from([0]), signature])));
}


// ---- ACME 协议 ----
interface Directory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  meta?: { profiles?: Record<string, string> };
}
interface Order {
  status: string;
  authorizations: string[];
  finalize: string;
  certificate?: string;
  error?: { detail?: string; type?: string };
}
interface Authorization {
  status: string;
  challenges: { type: string; url: string; token: string; status: string; error?: { detail?: string; type?: string } }[];
}

class Session {
  private nonce = '';
  private kid = '';
  private readonly key: KeyObject;
  private readonly fetch: typeof fetch;
  dir!: Directory;

  private readonly opts: AcmeOptions;

  constructor(opts: AcmeOptions) {
    this.opts = opts;
    this.key = createPrivateKey(opts.accountKey);
    this.fetch = opts.fetch ?? fetch;
  }

  get thumb() {
    return thumbprint(createPublicKey(this.key));
  }

  async init() {
    const res = await this.fetch(this.opts.directory);
    if (!res.ok) throw new AcmeError(`无法访问 Let's Encrypt（${res.status}）`);
    this.dir = (await res.json()) as Directory;
  }

  private async freshNonce() {
    const res = await this.fetch(this.dir.newNonce, { method: 'HEAD' });
    const nonce = res.headers.get('replay-nonce');
    if (!nonce) throw new AcmeError('Let\'s Encrypt 没有返回 nonce');
    this.nonce = nonce;
  }

  /** 签名的 POST；payload 为 undefined 时是 POST-as-GET。遇到 badNonce 用新 nonce 重试一次。 */
  async post(url: string, payload: unknown, accept?: string): Promise<{ res: Response; body: unknown; text: string }> {
    for (let attempt = 0; ; attempt++) {
      if (!this.nonce) await this.freshNonce();
      const header: Record<string, unknown> = { alg: 'ES256', nonce: this.nonce, url };
      if (this.kid) header.kid = this.kid;
      else header.jwk = jwkOf(createPublicKey(this.key));
      const protectedB64 = b64u(JSON.stringify(header));
      const payloadB64 = payload === undefined ? '' : b64u(JSON.stringify(payload));
      const signature = sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
      this.nonce = '';
      const res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/jose+json', ...(accept ? { accept } : {}) },
        body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64u(signature) }),
      });
      this.nonce = res.headers.get('replay-nonce') ?? '';
      const text = await res.text();
      let body: unknown = text;
      if ((res.headers.get('content-type') ?? '').includes('json')) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      if (res.status >= 400) {
        const problem = body as { type?: string; detail?: string };
        if (problem?.type === 'urn:ietf:params:acme:error:badNonce' && attempt < 2) continue;
        throw new AcmeError(problem?.detail ? `Let's Encrypt：${problem.detail}` : `Let's Encrypt 返回 ${res.status}`, problem?.type ?? '');
      }
      return { res, body, text };
    }
  }

  async account() {
    const { res } = await this.post(this.dir.newAccount, { termsOfServiceAgreed: true });
    const kid = res.headers.get('location');
    if (!kid) throw new AcmeError('Let\'s Encrypt 没有返回账户地址');
    this.kid = kid;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 为 opts.ip 申请一张 6 天证书。过程中把 http-01 应答放进 opts.challenges，结束后清除。 */
export async function obtainCertificate(opts: AcmeOptions): Promise<IssuedCert> {
  const log = opts.log ?? (() => undefined);
  const pollMs = opts.pollMs ?? 2_000;
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  const s = new Session(opts);
  await s.init();
  if (s.dir.meta?.profiles && !('shortlived' in s.dir.meta.profiles)) throw new AcmeError('Let\'s Encrypt 当前不提供 shortlived 证书');
  await s.account();
  const created = await s.post(s.dir.newOrder, { identifiers: [{ type: 'ip', value: opts.ip }], profile: 'shortlived' });
  const orderUrl = created.res.headers.get('location');
  if (!orderUrl) throw new AcmeError('Let\'s Encrypt 没有返回订单地址');
  let order = created.body as Order;
  const tokens: string[] = [];
  try {
    for (const authzUrl of order.authorizations) {
      let authz = (await s.post(authzUrl, undefined)).body as Authorization;
      if (authz.status === 'valid') continue;
      const challenge = authz.challenges.find((c) => c.type === 'http-01');
      if (!challenge) throw new AcmeError('Let\'s Encrypt 没有提供 http-01 验证方式');
      opts.challenges.set(challenge.token, `${challenge.token}.${s.thumb}`);
      tokens.push(challenge.token);
      log(`正在接受 Let's Encrypt 验证（经 80 端口访问 ${opts.ip}）`);
      await s.post(challenge.url, {});
      while (authz.status === 'pending' || authz.status === 'processing') {
        if (Date.now() > deadline) throw new AcmeError('等待 Let\'s Encrypt 验证超时');
        await sleep(pollMs);
        authz = (await s.post(authzUrl, undefined)).body as Authorization;
      }
      if (authz.status !== 'valid') {
        const failed = authz.challenges.find((c) => c.error)?.error;
        throw new AcmeError(`Let's Encrypt 验证没有通过：${failed?.detail ?? authz.status}。请确认服务商的安全组已放行 TCP 80 端口`, failed?.type ?? '');
      }
    }
  } finally {
    for (const t of tokens) opts.challenges.delete(t);
  }

  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  order = (await s.post(order.finalize, { csr: b64u(buildCsr(key, opts.ip)) })).body as Order;
  while (order.status === 'pending' || order.status === 'ready' || order.status === 'processing') {
    if (Date.now() > deadline) throw new AcmeError('等待 Let\'s Encrypt 签发证书超时');
    await sleep(pollMs);
    order = (await s.post(orderUrl, undefined)).body as Order;
  }
  if (order.status !== 'valid' || !order.certificate) throw new AcmeError(`Let's Encrypt 没有签发证书：${order.error?.detail ?? order.status}`, order.error?.type ?? '');
  const cert = (await s.post(order.certificate, undefined, 'application/pem-certificate-chain')).text;
  if (!cert.includes('BEGIN CERTIFICATE')) throw new AcmeError('Let\'s Encrypt 返回的证书无效');
  return { key, cert };
}
