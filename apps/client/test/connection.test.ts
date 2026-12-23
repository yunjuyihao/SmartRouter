// 0.18.0 起的连接方式：只信任 Let's Encrypt 根证书并核对 IP；cf2. Key；回连数据经主连接传输。
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { GatewayClient } from '../src/main/gateway';
import { OLD_KEY, parseTicket } from '../src/main/ticket';
import type { Frame } from '../src/shared/types';

const fx = (name: string) => readFileSync(fileURLToPath(new URL('../../gateway/test/fixtures/' + name, import.meta.url)), 'utf8');
const ROOT = fx('le/root.pem');
const secret = 'K'.repeat(43);
const ticket = (u: string) => 'cf2.' + Buffer.from(JSON.stringify({ u, k: secret, n: 'test' })).toString('base64url');
const servers: Array<Server | TcpServer> = [];
afterAll(() => servers.forEach((s) => s.close()));

/** 一个只回答 /v1/me 的"网关" */
function gateway(cert: string, key: string, onWs?: (wss: WebSocketServer) => void): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer({ cert, key }, (_q, r) => r.end('{"keyId":"x"}'));
    s.keepAliveTimeout = 30_000; // 与网关相同
    if (onWs) onWs(new WebSocketServer({ server: s, path: '/v1/ws' }));
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve((s.address() as { port: number }).port));
  });
}

const me = (port: number, roots?: string[]) =>
  new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), roots).http('GET', '/v1/me').then(
    () => 'ok',
    (e: Error) => e.message,
  );

describe('trusting the gateway', () => {
  it('accepts a certificate from the trusted root issued for the key\'s IP', async () => {
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'));
    expect(await me(port, [ROOT])).toBe('ok');
  });

  it('rejects a certificate issued for another IP, a self-signed one, and anything not from Let\'s Encrypt by default', async () => {
    const other = await gateway(fx('le/leaf-127.0.0.2.pem'), fx('le/leaf-127.0.0.2.key'));
    expect(await me(other, [ROOT])).toMatch(/IP|altnames|127\.0\.0\.1/i);
    const selfSigned = await gateway(fx('cert.pem'), fx('key.pem'));
    expect(await me(selfSigned, [ROOT])).not.toBe('ok');
    const good = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'));
    expect(await me(good)).not.toBe('ok');
  }, 20_000); // 只读请求失败会自动重试两次
});

describe('keys', () => {
  it('reads cf2 keys and asks for a fresh copy of old cf1 keys', () => {
    const t = parseTicket(ticket('https://203.0.113.7'));
    expect(t).toMatchObject({ origin: 'https://203.0.113.7', secret, name: 'test' });
    expect(t.id).toMatch(/^[a-f0-9]{16}$/);
    expect(() => parseTicket('cf1.' + Buffer.from('{}').toString('base64url'))).toThrow(OLD_KEY);
    expect(() => parseTicket('hello')).toThrow(/cf2/);
    expect(() => parseTicket('cf2.' + Buffer.from(JSON.stringify({ u: 'http://x', k: secret })).toString('base64url'))).toThrow(/地址/);
  });
});

/** 有丢包的线路：前 lost 条连接一直没有回音，之后的正常转发到 port */
function lossy(port: number, lost: number): Promise<{ port: number; count(): number }> {
  let count = 0;
  const s = createTcpServer((c) => {
    c.on('error', () => undefined);
    if (++count <= lost) return void c.resume();
    const up = connectTcp(port, '127.0.0.1');
    up.on('error', () => undefined);
    c.pipe(up).pipe(c);
    c.on('close', () => up.destroy());
  });
  servers.push(s);
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as { port: number }).port, count: () => count })));
}

describe('connecting over a lossy line', () => {
  const cert = () => [fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key')] as const;

  it('starts another connection when the first gets no answer, and opens exactly one WebSocket', async () => {
    let opened = 0;
    const port = await gateway(...cert(), (wss) =>
      wss.on('connection', (ws) => {
        opened++;
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId: 'x', host: null }));
      }),
    );
    const line = await lossy(port, 2);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    const at = Date.now();
    const connected = new Promise<void>((r) => c.on('state', () => c.state().status === 'connected' && r()));
    c.start();
    await connected;
    expect(Date.now() - at).toBeLessThan(3_000);
    // 握手阶段的时限不能留在连好的长连接上，否则空闲几秒就会断
    expect((c as unknown as { ws: { _socket: { timeout?: number } } }).ws._socket.timeout ?? 0).toBe(0);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(opened).toBe(1);
    expect(line.count()).toBe(3);
    expect(c.state().status).toBe('connected');
    c.stop();
  }, 15_000);

  it('does the same for ordinary requests, and opens a single connection when the line is fine', async () => {
    const port = await gateway(...cert());
    const bad = await lossy(port, 1);
    const at = Date.now();
    expect(await me(bad.port, [ROOT])).toBe('ok');
    expect(Date.now() - at).toBeLessThan(2_000);
    const good = await lossy(port, 0);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${good.port}`)), [ROOT]);
    await c.http('GET', '/v1/me');
    await c.http('GET', '/v1/me');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(good.count()).toBe(1);
  }, 15_000);

  it('keeps using one connection between status polls, and drops it once the main connection was lost', async () => {
    const line = await lossy(await gateway(...cert()), 0);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    await c.http('GET', '/v1/me');
    await new Promise((r) => setTimeout(r, 6_500));
    await c.http('GET', '/v1/me');
    expect(line.count()).toBe(1);
    (c as unknown as { agent: { dropIdle(): void } }).agent.dropIdle();
    await c.http('POST', '/v1/me', {});
    expect(line.count()).toBe(2);
  }, 15_000);

  it('stop() abandons a connection that is still being set up', async () => {
    const port = await gateway(...cert());
    const line = await lossy(port, 99);
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${line.port}`)), [ROOT]);
    c.start();
    await new Promise((r) => setTimeout(r, 200));
    c.stop();
    await new Promise((r) => setTimeout(r, 1_200));
    expect(line.count()).toBe(1);
    expect(c.state().status).toBe('disconnected');
  }, 15_000);

  it('retries after an unexpected answer instead of hanging', async () => {
    let upgrades = 0;
    const s = createServer({ cert: cert()[0], key: cert()[1] });
    const wss = new WebSocketServer({ noServer: true });
    s.on('upgrade', (req, socket, head) => {
      if (++upgrades === 1) return void socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      wss.handleUpgrade(req, socket, head, (ws) => ws.send(JSON.stringify({ kind: 'cf_hello', keyId: 'x', host: null })));
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${(s.address() as { port: number }).port}`)), [ROOT]);
    const connected = new Promise<void>((r) => c.on('state', () => c.state().status === 'connected' && r()));
    c.start();
    await connected;
    expect(upgrades).toBe(2);
    c.stop();
  }, 15_000);
});

describe('host control tunnel', () => {
  it('carries an ssh connection over the main WebSocket as binary frames', async () => {
    // "电脑上的 sshd"：回显服务
    const echo = createTcpServer((s) => s.pipe(s));
    servers.push(echo);
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const streamId = 'ab'.repeat(16);
    const result = new Promise<{ echoed: string; closed: boolean }>((resolve, reject) => {
      setTimeout(() => reject(new Error('timeout')), 5000);
      void gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) =>
        wss.on('connection', (ws) => {
          ws.send(JSON.stringify({ kind: 'cf_hello', keyId: 'x', host: null }));
          let echoed = '';
          ws.on('message', (raw, isBinary) => {
            if (isBinary) {
              const buf = raw as Buffer;
              expect(buf.subarray(0, 16).toString('hex')).toBe(streamId);
              echoed += String(buf.subarray(16));
              if (echoed === 'hello-tunnel') ws.send(JSON.stringify({ kind: 'cf_tunnel_close', streamId }));
              return;
            }
            const f = JSON.parse(String(raw)) as Frame;
            if (f.type === 'cf.host.register') ws.send(JSON.stringify({ kind: 'cf_tunnel_open', streamId }));
            if (f.type === 'cf.tunnel.ready') ws.send(Buffer.concat([Buffer.from(streamId, 'hex'), Buffer.from('hello-tunnel')]));
            if (f.type === 'cf.tunnel.close') resolve({ echoed, closed: true });
          });
        }),
      ).then((port) => {
        const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), [ROOT]);
        c.on('host-hello', () => c.registerHost({ port: (echo.address() as { port: number }).port, username: 'me', hostname: 'PC', hostKey: 'ssh-ed25519 AAAA' }));
        c.start();
      });
    });
    expect(await result).toEqual({ echoed: 'hello-tunnel', closed: true });
  });
});

describe('waking from sleep', () => {
  it('keeps a single connection when resume, unlock and network-online arrive together', async () => {
    // 像真网关一样：同一把 Key 的新连接把旧连接以 4002 挤下线
    let connections = 0;
    const port = await gateway(fx('le/leaf-127.0.0.1.pem'), fx('le/leaf-127.0.0.1.key'), (wss) =>
      wss.on('connection', (ws) => {
        connections++;
        for (const other of wss.clients) if (other !== ws) other.close(4002, 'key in use on another computer');
        ws.send(JSON.stringify({ kind: 'cf_hello', keyId: 'x', host: null }));
      }),
    );
    const c = new GatewayClient(parseTicket(ticket(`https://127.0.0.1:${port}`)), [ROOT]);
    const statuses: string[] = [];
    const wait = (status: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for ' + status + ': ' + statuses.join(','))), 5000);
        const on = () => {
          if (c.state().status !== status) return;
          clearTimeout(timer);
          c.off('state', on);
          resolve();
        };
        c.on('state', on);
      });
    c.on('state', () => statuses.push(c.state().status));
    c.start();
    await wait('connected');

    // 睡眠后旧连接看起来已经很久没动静 → resume；退避到点开始重连的那一刻，解锁和网络恢复又各来一次
    (c as unknown as { lastTraffic: number }).lastTraffic = 0;
    let reconnects = 0;
    c.on('state', () => {
      if (c.state().status === 'reconnecting' && ++reconnects === 2) {
        c.nudge();
        c.nudge();
      }
    });
    c.nudge(true);
    await wait('connected');
    await new Promise((r) => setTimeout(r, 300));
    expect(connections).toBe(2);
    expect(c.state().status).toBe('connected');
    expect(statuses).not.toContain('disconnected');
    c.stop();
  });
});
