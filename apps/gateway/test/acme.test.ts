// ACME 客户端：对一个按 RFC 8555 校验签名的假 Let's Encrypt 走完整个申请流程。
// （真实环境的前半段——注册、为 IP 下 shortlived 订单、取验证——已对 Let's Encrypt 测试环境实测过。）
import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCsr, newAccountKey, obtainCertificate, thumbprint } from '../src/acme.js';

/** 读一个 DER 元素：返回 [标签, 内容, 整个元素的长度] */
function tlv(buf: Buffer, at = 0): [number, Buffer, number] {
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let head = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[at + 2 + i]!;
    head += n;
  }
  return [tag, buf.subarray(at + head, at + head + len), head + len];
}
function children(content: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0; at < content.length; ) {
    const [, , size] = tlv(content, at);
    out.push(content.subarray(at, at + size));
    at += size;
  }
  return out;
}

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

interface Fake {
  url: string;
  log: string[];
  csrIp?: string;
  csrSignatureOk?: boolean;
}

async function fakeAcme(opts: { challenges: Map<string, string>; badNonceOnce?: boolean; failValidation?: boolean }): Promise<Fake> {
  const fake: Fake = { url: '', log: [] };
  const nonces = new Set<string>();
  let n = 0;
  let accountJwk: JsonWebKey | undefined;
  let authzPolls = 0;
  let badNonceSent = false;
  const nonce = () => {
    const v = 'nonce-' + n++;
    nonces.add(v);
    return v;
  };
  const read = (req: IncomingMessage) => new Promise<string>((r) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => r(b));
  });
  const server = createServer(async (req, res) => {
    const u = fake.url;
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'application/pem-certificate-chain' : 'application/json', 'replay-nonce': nonce(), ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/dir') {
      return send(200, { newNonce: u + '/nonce', newAccount: u + '/acct', newOrder: u + '/order', meta: { profiles: { shortlived: 'x' } } });
    }
    if (req.method === 'HEAD' && req.url === '/nonce') return send(200, {});
    // 校验 JWS：nonce 只能用一次、url 一致、签名正确、注册后改用 kid
    const jws = JSON.parse(await read(req)) as { protected: string; payload: string; signature: string };
    const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString()) as { alg: string; nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
    if (opts.badNonceOnce && !badNonceSent && req.url === '/order') {
      badNonceSent = true;
      return send(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'stale' });
    }
    if (!nonces.delete(header.nonce)) return send(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'unknown nonce' });
    expect(header.alg).toBe('ES256');
    expect(header.url).toBe(u + req.url);
    if (req.url === '/acct') {
      expect(header.jwk).toBeDefined();
      accountJwk = header.jwk;
    } else expect(header.kid).toBe(u + '/acct/1');
    const ok = verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key: createPublicKey({ key: accountJwk!, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(jws.signature, 'base64url'));
    expect(ok).toBe(true);
    const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, 'base64url').toString()) : undefined;
    fake.log.push(req.url!);
    switch (req.url) {
      case '/acct':
        expect(payload).toEqual({ termsOfServiceAgreed: true });
        return send(201, { status: 'valid' }, { location: u + '/acct/1' });
      case '/order':
        expect(payload).toEqual({ identifiers: [{ type: 'ip', value: '127.0.0.1' }], profile: 'shortlived' });
        return send(201, { status: 'pending', authorizations: [u + '/authz/1'], finalize: u + '/finalize' }, { location: u + '/order/1' });
      case '/authz/1': {
        const challenge = { type: 'http-01', url: u + '/chall/1', token: 'tok-abcdefghijklmnop', status: 'pending' };
        if (authzPolls++ === 0) return send(200, { status: 'pending', challenges: [challenge, { type: 'dns-01', url: u + '/x', token: 'y', status: 'pending' }] });
        if (opts.failValidation) return send(200, { status: 'invalid', challenges: [{ ...challenge, status: 'invalid', error: { type: 'urn:ietf:params:acme:error:connection', detail: '127.0.0.1: Connection refused' } }] });
        return send(200, { status: 'valid', challenges: [{ ...challenge, status: 'valid' }] });
      }
      case '/chall/1':
        // 像 Let's Encrypt 一样"访问 80 端口"取应答：必须是 token.账户指纹
        expect(opts.challenges.get('tok-abcdefghijklmnop')).toBe('tok-abcdefghijklmnop.' + thumbprint(createPublicKey({ key: accountJwk!, format: 'jwk' })));
        return send(200, { status: 'processing' });
      case '/finalize': {
        const csr = Buffer.from(payload.csr, 'base64url');
        const [info, , signature] = children(tlv(csr)[1]);
        const spki = children(tlv(info!)[1])[2]!;
        fake.csrSignatureOk = verify('sha256', info!, createPublicKey({ key: spki, format: 'der', type: 'spki' }), tlv(signature!)[1].subarray(1));
        const ip = /\x87\x04(....)/s.exec(csr.toString('latin1'))?.[1];
        fake.csrIp = ip ? [...Buffer.from(ip, 'latin1')].join('.') : undefined;
        return send(200, { status: 'processing', authorizations: [], finalize: u + '/finalize' });
      }
      case '/order/1':
        return send(200, { status: 'valid', authorizations: [], finalize: u + '/finalize', certificate: u + '/cert/1' });
      case '/cert/1':
        expect(req.headers.accept).toBe('application/pem-certificate-chain');
        return send(200, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    }
    send(404, { type: 'urn:ietf:params:acme:error:malformed', detail: 'no route' });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return fake;
}

describe('acme client', () => {
  it('registers, proves control of the IP over http-01, finalizes with a valid CSR and downloads the chain', async () => {
    const challenges = new Map<string, string>();
    const fake = await fakeAcme({ challenges, badNonceOnce: true });
    const issued = await obtainCertificate({ directory: fake.url + '/dir', accountKey: newAccountKey(), ip: '127.0.0.1', challenges, pollMs: 10 });
    expect(issued.cert).toContain('BEGIN CERTIFICATE');
    expect(issued.key).toContain('BEGIN PRIVATE KEY');
    expect(fake.csrIp).toBe('127.0.0.1');
    expect(fake.csrSignatureOk).toBe(true);
    expect(fake.log).toEqual(['/acct', '/order', '/authz/1', '/chall/1', '/authz/1', '/finalize', '/order/1', '/cert/1']);
    // 验证结束后不再应答
    expect(challenges.size).toBe(0);
  });

  it('reports why validation failed and tells the user to open port 80', async () => {
    const challenges = new Map<string, string>();
    const fake = await fakeAcme({ challenges, failValidation: true });
    await expect(obtainCertificate({ directory: fake.url + '/dir', accountKey: newAccountKey(), ip: '127.0.0.1', challenges, pollMs: 10 })).rejects.toThrow(/Connection refused.*80/);
    expect(challenges.size).toBe(0);
  });

  it('builds a CSR whose only name is the IP', () => {
    const csr = buildCsr(newAccountKey(), '203.0.113.7');
    expect(csr.toString('latin1')).toContain('\x87\x04' + String.fromCharCode(203, 0, 113, 7));
    expect(() => buildCsr(newAccountKey(), '203.0.113')).toThrow();
  });
});
