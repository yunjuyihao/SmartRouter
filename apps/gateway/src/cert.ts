import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LETSENCRYPT, newAccountKey, obtainCertificate, type AcmeOptions, type IssuedCert } from './acme.js';
import { atomicWrite } from './state.js';

/**
 * 网关证书（0.18.0 起）：Let's Encrypt 为网关公网 IP 签发的 6 天短期证书，自动续期。
 *
 * - 客户端只信任 Let's Encrypt（ISRG）的根证书，并核对证书写的正是这个 IP；Key 里不再携带证书。
 *   Let's Encrypt 从全球多个地点验证 IP 的控制权，在国内线路上做中间人攻击无法冒领这个 IP 的证书。
 * - 证书在剩余有效期不到一半时续期（约每 3 天一次），失败每 20 分钟重试一次，剩下的半程足够重试。
 * - 文件在状态目录的 acme/ 下：account.pem（账户私钥）、key.pem、cert.pem（服务器证书 + 中间证书）。
 *
 * 0.18.0 以前的自签名根证书结构（ca.pem、anchor.pem 等）不再使用，旧 Key 全部失效，需要在管理端重新复制。
 */

export interface TlsStatus {
  /** ok：证书有效；pending：还没申请到；error：最近一次申请失败（见 error） */
  state: 'ok' | 'pending' | 'error';
  notAfter?: string;
  error?: string;
  /** 最近一次申请的时间（毫秒） */
  attemptAt?: number;
}

export const RETRY_MS = 20 * 60_000;

export class Certificates {
  /** http-01 应答：token → keyAuthorization（80 端口读取） */
  readonly challenges = new Map<string, string>();
  status: TlsStatus = { state: 'pending' };
  private running: Promise<boolean> | undefined;
  private readonly dir: string;

  constructor(
    stateDir: string,
    readonly ip: string,
    private readonly opts: { directory?: string; log?: (m: string) => void; obtain?: (o: AcmeOptions) => Promise<IssuedCert> } = {},
  ) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('网关公网地址必须是 IPv4：' + ip);
    this.dir = join(stateDir, 'acme');
    const current = this.current();
    if (current) this.status = { state: 'ok', notAfter: current.notAfter };
  }

  /** 当前可用的证书：存在、与私钥匹配、写的是这个 IP、还没过期。 */
  current(now = Date.now()): { cert: Buffer; key: Buffer; notAfter: string; notBefore: string } | null {
    try {
      const cert = readFileSync(join(this.dir, 'cert.pem'));
      const key = readFileSync(join(this.dir, 'key.pem'));
      const x = new X509Certificate(cert);
      if (!x.checkIP(this.ip) || !x.checkPrivateKey(createPrivateKey(key))) return null;
      if (Date.parse(x.validTo) <= now) return null;
      return { cert, key, notAfter: new Date(x.validTo).toISOString(), notBefore: new Date(x.validFrom).toISOString() };
    } catch {
      return null;
    }
  }

  /** 需要续期：没有可用证书，或剩余有效期不到一半。 */
  needsRenewal(now = Date.now()): boolean {
    const c = this.current(now);
    if (!c) return true;
    const from = Date.parse(c.notBefore);
    const to = Date.parse(c.notAfter);
    return now >= from + (to - from) / 2;
  }

  /** 最近一次失败后是否已过了重试间隔 */
  dueForRetry(now = Date.now()): boolean {
    return this.status.state !== 'error' || !this.status.attemptAt || now - this.status.attemptAt >= RETRY_MS;
  }

  /** 申请新证书并保存；成功返回 true。同一时间只申请一次。 */
  renew(): Promise<boolean> {
    this.running ??= this.doRenew().finally(() => (this.running = undefined));
    return this.running;
  }

  private async doRenew(): Promise<boolean> {
    const log = this.opts.log ?? (() => undefined);
    const attemptAt = Date.now();
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const accountPath = join(this.dir, 'account.pem');
      if (!existsSync(accountPath)) atomicWrite(accountPath, newAccountKey());
      const issued = await (this.opts.obtain ?? obtainCertificate)({
        directory: this.opts.directory ?? LETSENCRYPT,
        accountKey: readFileSync(accountPath, 'utf8'),
        ip: this.ip,
        challenges: this.challenges,
        log,
      });
      const x = new X509Certificate(issued.cert);
      if (!x.checkIP(this.ip)) throw new Error('签发的证书与 IP 不符');
      // 先写私钥再写证书：中途被打断时 current() 发现不匹配，下次重新申请
      atomicWrite(join(this.dir, 'key.pem'), issued.key);
      atomicWrite(join(this.dir, 'cert.pem'), issued.cert);
      this.status = { state: 'ok', notAfter: new Date(x.validTo).toISOString(), attemptAt };
      log(`已取得 Let's Encrypt 证书，有效期至 ${this.status.notAfter}`);
      return true;
    } catch (error) {
      const message = (error as Error).message;
      const current = this.current();
      // 旧证书还能用时只记录失败，状态仍是 ok（下次检查会继续重试）
      this.status = current ? { state: 'ok', notAfter: current.notAfter, error: message, attemptAt } : { state: 'error', error: message, attemptAt };
      log('申请 Let\'s Encrypt 证书失败：' + message);
      return false;
    }
  }
}

/** 管理通道地址：Linux 用状态目录里的 Unix 套接字（权限 0600）；Windows（仅开发测试）用命名管道。 */
export function adminSocketPath(stateDir: string): string {
  if (process.platform === 'win32') return '\\\\.\\pipe\\claudefans-gateway-' + createHash('sha256').update(stateDir).digest('hex').slice(0, 16);
  return join(stateDir, 'admin.sock');
}
