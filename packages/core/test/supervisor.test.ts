/**
 * 用 ssh2 自带的 Server 搭一个本地 SSH 服务，并在中间放一个可随时"拔网线"的 TCP 代理，
 * 验证连接守护在认证失败、指纹变化、断线、命令超时等情况下的行为。
 */
import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import { MemoryHostKeyStore, SshError, SshSupervisor, type SupervisorStatus } from '../src/index.js';

const { Server, utils } = ssh2;
const PASSWORD = 'correct horse';

interface Harness {
  sshPort: number;
  proxyPort: number;
  /** 切断所有经过代理的连接（模拟断网） */
  cut(): void;
  /** 代理停止接受新连接（模拟持续断网） */
  setOffline(offline: boolean): void;
  /** 现有连接停止转发但不关闭（模拟丢包导致的半开连接） */
  stall(): void;
  close(): Promise<void>;
  execCount: number;
}

/** ssh2 偶尔会生成它自己解析不了的 ed25519 私钥：生成后先解析校验，失败就重新生成。 */
function hostKey(): string {
  for (let i = 0; i < 20; i++) {
    const key = utils.generateKeyPairSync('ed25519').private;
    if (!(utils.parseKey(key) instanceof Error)) return key;
  }
  throw new Error('无法生成可用的测试主机密钥');
}

async function startHarness(key = hostKey()): Promise<Harness> {
  const harness = { execCount: 0 } as Harness;
  const server = new Server({ hostKeys: [key] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'root' && ctx.password === PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          harness.execCount++;
          const stream = acceptExec();
          const command = info.command;
          if (command === 'hang') return; // 永不返回
          if (command.startsWith('sleep ')) {
            setTimeout(() => {
              stream.write('slept');
              stream.exit(0);
              stream.end();
            }, Number(command.slice(6)));
            return;
          }
          if (command === 'cat') {
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('end', () => {
              stream.write(Buffer.concat(chunks).toString().toUpperCase());
              stream.exit(0);
              stream.end();
            });
            return;
          }
          stream.write('out:' + command);
          stream.stderr.write('err');
          stream.exit(command === 'fail' ? 3 : 0);
          stream.end();
        });
      });
    });
    client.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  harness.sshPort = (server.address() as { port: number }).port;

  const sockets = new Set<Socket>();
  const pairs: Array<[Socket, Socket]> = [];
  let offline = false;
  const proxy: NetServer = createServer((inbound) => {
    if (offline) return inbound.destroy();
    const outbound = connect(harness.sshPort, '127.0.0.1');
    for (const s of [inbound, outbound]) {
      sockets.add(s);
      s.on('error', () => undefined);
      s.on('close', () => sockets.delete(s));
    }
    inbound.pipe(outbound).pipe(inbound);
    pairs.push([inbound, outbound]);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  harness.proxyPort = (proxy.address() as { port: number }).port;
  harness.cut = () => sockets.forEach((s) => s.destroy());
  harness.stall = () => {
    for (const [a, b] of pairs) {
      a.unpipe(b);
      b.unpipe(a);
      a.pause();
      b.pause();
    }
  };
  harness.setOffline = (value) => {
    offline = value;
  };
  harness.close = async () => {
    harness.cut();
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => server.close(r));
  };
  return harness;
}

function waitForState(sup: SshSupervisor, state: SupervisorStatus['state'], timeoutMs = 10_000): Promise<SupervisorStatus> {
  if (sup.state === state) return Promise.resolve(sup.snapshot());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${state}, now ${sup.state}`)), timeoutMs);
    const listener = (s: SupervisorStatus) => {
      if (s.state === state) {
        clearTimeout(timer);
        sup.off('status', listener);
        resolve(s);
      }
    };
    sup.on('status', listener);
  });
}

describe('SshSupervisor', () => {
  let h: Harness;
  let sup: SshSupervisor | undefined;
  const make = (password = PASSWORD, hostKeys = new MemoryHostKeyStore()) =>
    (sup = new SshSupervisor(
      { host: '127.0.0.1', port: h.proxyPort, username: 'root', password },
      { hostKeys, backoffBaseMs: 100, backoffMaxMs: 400, keepaliveIntervalMs: 500, keepaliveCountMax: 2, readyTimeoutMs: 3000 },
    ));

  beforeEach(async () => {
    h = await startHarness();
  });
  afterEach(async () => {
    await sup?.stop();
    sup = undefined;
    await h.close();
  });

  it('blocks on an unknown host key until the fingerprint is trusted', async () => {
    const s = make();
    s.start();
    const blocked = await waitForState(s, 'blocked');
    expect(blocked.error?.code).toBe('hostkey_unknown');
    expect(blocked.error?.fingerprint).toMatch(/^SHA256:/);
    await expect(s.exec('echo hi')).rejects.toMatchObject({ code: 'hostkey_unknown' });
    s.trustFingerprint(blocked.error!.fingerprint!);
    await waitForState(s, 'ready');
    const result = await s.exec('echo hi');
    expect(result).toMatchObject({ code: 0, stdout: 'out:echo hi', stderr: 'err' });
  });

  it('refuses a changed host key and does not retry', async () => {
    const store = new MemoryHostKeyStore();
    store.set('127.0.0.1', h.proxyPort, 'SHA256:somethingelse');
    const s = make(PASSWORD, store);
    s.start();
    const blocked = await waitForState(s, 'blocked');
    expect(blocked.error).toMatchObject({ code: 'hostkey_changed', previous: 'SHA256:somethingelse' });
    const attempts = blocked.attempts;
    await new Promise((r) => setTimeout(r, 800));
    expect(s.snapshot().attempts).toBe(attempts);
  });

  it('stops retrying after an authentication failure', async () => {
    const store = new MemoryHostKeyStore();
    const probe = make('wrong', store);
    probe.start();
    const first = await waitForState(probe, 'blocked');
    probe.trustFingerprint(first.error!.fingerprint!);
    const blocked = await waitForState(probe, 'blocked');
    expect(blocked.error?.code).toBe('auth');
    const attempts = probe.snapshot().attempts;
    await new Promise((r) => setTimeout(r, 800));
    expect(probe.snapshot().attempts).toBe(attempts);
    probe.updateTarget({ host: '127.0.0.1', port: h.proxyPort, username: 'root', password: PASSWORD });
    await waitForState(probe, 'ready');
  });

  async function readySupervisor() {
    const store = new MemoryHostKeyStore();
    const s = make(PASSWORD, store);
    s.start();
    const blocked = await waitForState(s, 'blocked');
    s.trustFingerprint(blocked.error!.fingerprint!);
    await waitForState(s, 'ready');
    return s;
  }

  it('passes stdin and reports exit codes', async () => {
    const s = await readySupervisor();
    expect((await s.exec('cat', { stdin: 'abc' })).stdout).toBe('ABC');
    expect((await s.exec('fail')).code).toBe(3);
  });

  it('reconnects automatically after the network drops', async () => {
    const s = await readySupervisor();
    h.setOffline(true);
    h.cut();
    await waitForState(s, 'reconnecting');
    await new Promise((r) => setTimeout(r, 600));
    expect(s.state).not.toBe('ready');
    h.setOffline(false);
    await waitForState(s, 'ready', 5000);
    expect((await s.exec('again')).stdout).toBe('out:again');
  });

  it('retries idempotent commands across a disconnect, but not others', async () => {
    const s = await readySupervisor();
    const idempotent = s.exec('sleep 400', { retryOnDisconnect: true, timeoutMs: 8000 });
    const nonIdempotent = s.exec('sleep 400', { timeoutMs: 8000 });
    await new Promise((r) => setTimeout(r, 100));
    h.cut();
    await expect(nonIdempotent).rejects.toMatchObject({ code: 'disconnected' });
    await expect(idempotent).resolves.toMatchObject({ stdout: 'slept' });
  });

  it('enforces command timeouts and keeps the connection usable', async () => {
    const s = await readySupervisor();
    const started = Date.now();
    await expect(s.exec('hang', { timeoutMs: 500 })).rejects.toBeInstanceOf(SshError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await s.exec('after')).stdout).toBe('out:after');
  });

  it('fails fast while waiting if the deadline passes during an outage', async () => {
    const s = await readySupervisor();
    h.setOffline(true);
    h.cut();
    await waitForState(s, 'reconnecting');
    await expect(s.exec('x', { timeoutMs: 700, retryOnDisconnect: true })).rejects.toMatchObject({ code: 'timeout' });
  });

  it('detects a silent half-open connection via keepalive', async () => {
    const s = await readySupervisor();
    h.setOffline(true);
    h.stall();
    await waitForState(s, 'reconnecting', 6000);
    h.setOffline(false);
    await waitForState(s, 'ready', 6000);
  });
});
