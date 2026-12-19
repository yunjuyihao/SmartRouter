// 0.18.0 起的对外表现：Let's Encrypt 证书的申请与续期、80 端口、iPhone 网页版、没带 Key 的探测只得到普通 404。
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AcmeOptions } from '../src/acme.js';
import { Certificates, RETRY_MS } from '../src/cert.js';
import { Gateway } from '../src/server.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const le = (name: string) => readFileSync(fileURLToPath(new URL('./fixtures/le/' + name, import.meta.url)), 'utf8');
const gz = (text: string) => gzipSync(Buffer.from(text)).toString('base64');
const until = async (pred: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** 80 端口的原始响应（fetch 会自动跟随跳转） */
function plainGet(port: number, path: string): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body }));
    })
      .on('error', reject)
      .end();
  });
}

let gateway: Gateway;
let base: string;
const obtained: AcmeOptions[] = [];
let challengeSeen = '';

beforeAll(async () => {
  const settings = join(mkdtempSync(join(tmpdir(), 'cfgw-web-claude-')), 'settings.json');
  writeFileSync(settings, '{}');
  gateway = new Gateway({
    listen: { host: '127.0.0.1', port: 0 },
    httpPort: 0,
    publicOrigin: 'https://127.0.0.1',
    stateDir: mkdtempSync(join(tmpdir(), 'cfgw-web-')),
    workRoot: mkdtempSync(join(tmpdir(), 'cfgw-web-work-')),
    sshDir: mkdtempSync(join(tmpdir(), 'cfgw-web-ssh-')),
    // 这组测试不需要 CloudCLI：连不上只会记日志
    cloudcli: { baseUrl: 'http://127.0.0.1:9', username: 'u', password: 'p' },
    claudeSettingsPath: settings,
    codexBin: false,
    claudeSessionsDir: mkdtempSync(join(tmpdir(), 'cfgw-web-sessions-')),
    assetsDir: '/assets',
    webAssets: {
      '/index.html': { type: 'text/html; charset=utf-8', gz: gz('<!doctype html><title>SmartRouter</title>') },
      '/assets/index-abc.js': { type: 'text/javascript; charset=utf-8', gz: gz('console.log(1)') },
    },
    // 假的 Let's Encrypt：像真的一样经 80 端口取验证应答，再发一张测试根证书签的 127.0.0.1 证书
    acmeObtain: async (opts) => {
      obtained.push(opts);
      opts.challenges.set('test-token-0123456789', 'test-token-0123456789.thumb');
      challengeSeen = (await plainGet(gateway.httpPort, '/.well-known/acme-challenge/test-token-0123456789')).body;
      opts.challenges.delete('test-token-0123456789');
      return { cert: le('leaf-127.0.0.1.pem'), key: le('leaf-127.0.0.1.key') };
    },
  });
  await gateway.start();
  // 证书申请在后台进行，申请到才监听 443
  await until(() => gateway.port > 0);
  base = `https://127.0.0.1:${gateway.port}`;
});

afterAll(() => gateway?.stop());

describe('certificate from Let\'s Encrypt', () => {
  it('answers the http-01 challenge on port 80, then serves the issued certificate', async () => {
    expect(obtained).toHaveLength(1);
    expect(obtained[0]!.ip).toBe('127.0.0.1');
    expect(challengeSeen).toBe('test-token-0123456789.thumb');
    const served = await new Promise<string>((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: gateway.port, rejectUnauthorized: false }, () => {
        resolve(new X509Certificate(s.getPeerCertificate().raw).fingerprint256);
        s.end();
      });
      s.on('error', reject);
    });
    expect(served).toBe(new X509Certificate(le('leaf-127.0.0.1.pem')).fingerprint256);
    const status = gateway.manage({ op: 'status' }) as { tls: { state: string; notAfter: string } };
    expect(status.tls.state).toBe('ok');
    expect(Date.parse(status.tls.notAfter)).toBeGreaterThan(Date.now());
    // Key 里不再带证书
    const info = gateway.manage({ op: 'gateway.info' }) as Record<string, unknown>;
    expect(info.origin).toBe('https://127.0.0.1');
    expect(info.cert).toBeUndefined();
  });

  it('redirects everything else on port 80 to https and hides unknown challenges', async () => {
    const r = await plainGet(gateway.httpPort, '/some/page?x=1');
    expect(r.status).toBe(301);
    expect(r.location).toBe('https://127.0.0.1/some/page?x=1');
    expect((await plainGet(gateway.httpPort, '/.well-known/acme-challenge/unknown-token-000000')).status).toBe(404);
  });

  it('renews at half of the lifetime and retries failures only after the retry interval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfgw-cert-'));
    let fail = true;
    const certs = new Certificates(dir, '127.0.0.1', {
      obtain: async () => {
        if (fail) throw new Error('Connection refused');
        return { cert: le('leaf-127.0.0.1.pem'), key: le('leaf-127.0.0.1.key') };
      },
    });
    expect(certs.status.state).toBe('pending');
    expect(certs.needsRenewal()).toBe(true);
    expect(await certs.renew()).toBe(false);
    expect(certs.status).toMatchObject({ state: 'error', error: 'Connection refused' });
    expect(certs.dueForRetry()).toBe(false);
    expect(certs.dueForRetry(Date.now() + RETRY_MS)).toBe(true);
    fail = false;
    expect(await certs.renew()).toBe(true);
    expect(certs.status.state).toBe('ok');
    const x = new X509Certificate(le('leaf-127.0.0.1.pem'));
    const from = Date.parse(x.validFrom);
    const half = from + (Date.parse(x.validTo) - from) / 2;
    expect(certs.needsRenewal(half - 60_000)).toBe(false);
    expect(certs.needsRenewal(half + 60_000)).toBe(true);
    // 续期失败但旧证书还能用：仍算可用，只记下失败原因
    fail = true;
    expect(await certs.renew()).toBe(false);
    expect(certs.status).toMatchObject({ state: 'ok', error: 'Connection refused' });
    // 别的 IP 的证书不算数
    expect(new Certificates(dir, '127.0.0.2').current()).toBeNull();
  });
});

describe('what an unauthenticated visitor sees', () => {
  it('serves the iPhone page with strict headers, without a key', async () => {
    const page = await fetch(base + '/');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>SmartRouter</title>');
    expect(page.headers.get('content-security-policy')).toContain(`connect-src 'self' wss://127.0.0.1:${gateway.port}`);
    expect(page.headers.get('cache-control')).toBe('no-cache');
    const script = await fetch(base + '/assets/index-abc.js');
    expect(await script.text()).toBe('console.log(1)');
    expect(script.headers.get('cache-control')).toContain('immutable');
  });

  it('gets a plain 404 page for the API, old certificate downloads and unknown pages', async () => {
    for (const path of ['/v1/projects', '/v1/health', '/v1/ws', '/smartrouter.mobileconfig', '/smartrouter-ca.cer', '/assets/missing.js']) {
      const res = await fetch(base + path);
      expect(res.status, path).toBe(404);
      const text = await res.text();
      expect(text).toContain('Not Found');
      expect(text).not.toMatch(/SmartRouter|KEY_|claudefans|网关/);
    }
    expect((await fetch(base + '/', { method: 'POST' })).status).toBe(404);
    // WebSocket 升级不带 Key：同样是 404
    const ws = new WebSocket(base.replace('https', 'wss') + '/v1/ws');
    const status = await new Promise((resolve) => ws.on('unexpected-response', (_q, res) => resolve(res.statusCode)));
    expect(status).toBe(404);
  });

  it('still answers 401 to a wrong key so clients can say the key was revoked', async () => {
    expect((await fetch(base + '/v1/projects', { headers: { authorization: 'Bearer ' + 'x'.repeat(43) } })).status).toBe(401);
    const ws = new WebSocket(base.replace('https', 'wss') + '/v1/ws', { headers: { authorization: 'Bearer ' + 'x'.repeat(43) } });
    const status = await new Promise((resolve) => ws.on('unexpected-response', (_q, res) => resolve(res.statusCode)));
    expect(status).toBe(401);
  });
});
