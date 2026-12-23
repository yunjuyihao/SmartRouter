import { describe, expect, it } from 'vitest';
import { ProbeWindow, Semaphore, backoffDelay, isPublicIPv4, isSafeHost, parsePingOutput, parsePurity, quote } from '../src/index.js';
import { gzipSync } from 'node:zlib';
import { gatewayAdmin, makeTicket, refreshTicket, type GatewayManifest } from '../src/gateway.js';
import type { SshSupervisor } from '../src/index.js';

describe('backoffDelay', () => {
  it('grows exponentially with jitter and caps', () => {
    expect(backoffDelay(0, 1000, 30000, () => 0)).toBe(500);
    expect(backoffDelay(0, 1000, 30000, () => 1)).toBe(1000);
    expect(backoffDelay(3, 1000, 30000, () => 1)).toBe(8000);
    expect(backoffDelay(50, 1000, 30000, () => 1)).toBe(30000);
    expect(backoffDelay(50, 1000, 30000, () => 0)).toBe(15000);
  });
});

describe('Semaphore', () => {
  it('limits concurrency and hands slots over in order', async () => {
    const sem = new Semaphore(2);
    const a = await sem.acquire();
    const b = await sem.acquire();
    let third = false;
    const pending = sem.acquire().then((release) => {
      third = true;
      return release;
    });
    await Promise.resolve();
    expect(third).toBe(false);
    a();
    a(); // double release is ignored
    const c = await pending;
    expect(third).toBe(true);
    b();
    c();
    const d = await sem.acquire();
    const e = await sem.acquire();
    d();
    e();
  });
});

describe('ping parsing', () => {
  it('parses Chinese Windows output decoded as latin1', () => {
    const gbk = Buffer.from([0xc0, 0xb4, 0xd7, 0xd4]).toString('latin1'); // "来自" in GBK bytes
    const out = `\r\n${gbk} 203.0.113.5 ${gbk}: \xd7\xd6\xbd\xda=32 \xca\xb1\xbc\xe4=23ms TTL=52\r\n`;
    expect(parsePingOutput(out)).toBe(23);
  });
  it('parses English Windows <1ms', () => {
    expect(parsePingOutput('Reply from 127.0.0.1: bytes=32 time<1ms TTL=128')).toBe(1);
  });
  it('parses Linux output', () => {
    expect(parsePingOutput('64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.34 ms')).toBe(12.3);
  });
  it('rejects unreachable replies without TTL', () => {
    expect(parsePingOutput('Reply from 10.0.0.1: Destination host unreachable.')).toBeNull();
    expect(parsePingOutput('Request timed out.')).toBeNull();
  });
  it('validates hosts', () => {
    expect(isSafeHost('203.0.113.5')).toBe(true);
    expect(isSafeHost('vps.example.com')).toBe(true);
    expect(isSafeHost('-n 100 x')).toBe(false);
    expect(isSafeHost('a;b')).toBe(false);
  });
});

describe('ProbeWindow', () => {
  it('computes loss over a rolling window', () => {
    const w = new ProbeWindow(4);
    [10, null, 30, null, 50].forEach((v) => w.push(v));
    expect(w.count).toBe(4);
    expect(w.lossPercent).toBe(50);
    expect(w.medianLatency).toBe(40);
    expect(w.latest).toBe(50);
  });
});

describe('IP purity', () => {
  it('uses the majority country among geo sources', () => {
    const result = parsePurity('203.0.113.5', {
      country: 'United States',
      trust_score: 88,
      cidr: '203.0.113.0/24',
      geo_sources: [
        { country_code: 'JP', country: 'Japan', city: 'Tokyo' },
        { country_code: 'JP', country: 'Japan', city: 'Tokyo' },
        { country_code: 'US', country: 'United States', city: 'Los Angeles' },
      ],
    });
    expect(result).toMatchObject({ score: 88, location: '日本 · 东京', subnetScore: true, geoConflict: true });
  });
  it('filters private addresses', () => {
    expect(isPublicIPv4('10.1.2.3')).toBe(false);
    expect(isPublicIPv4('100.64.0.1')).toBe(false);
    expect(isPublicIPv4('8.8.8.8')).toBe(true);
  });
});

describe('quote', () => {
  it('escapes single quotes for POSIX shells', () => {
    expect(quote("it's")).toBe(`'it'"'"'s'`);
  });
});

describe('gatewayAdmin', () => {
  const manifest = { user: 'workspace', node: '/usr/bin/node', bundle: '/opt/g.mjs', config: '/etc/g.json' } as GatewayManifest;
  const call = (stdout: string, stderr = '') => {
    const ssh = { exec: async (command: string) => (expect(command).toMatch(/ \| gzip -c \| base64 -w0$/), { code: 0, stdout, stderr }) } as unknown as SshSupervisor;
    return gatewayAdmin(ssh, '', manifest, { op: 'x' });
  };
  const pack = (text: string) => gzipSync(text).toString('base64');

  it('unpacks the compressed reply', async () => {
    await expect(call(pack(JSON.stringify({ value: { 备注: '中文' } }) + '\n'))).resolves.toEqual({ 备注: '中文' });
    await expect(call(pack('{"error":"没有这把 Key"}\n'))).rejects.toMatchObject({ code: 'admin_error', message: '没有这把 Key' });
  });

  it('reports an unreachable gateway when the reply is empty or unreadable', async () => {
    await expect(call(pack(''), 'runuser: failed\n')).rejects.toMatchObject({ code: 'admin_unreachable', message: 'runuser: failed' });
    await expect(call('')).rejects.toMatchObject({ code: 'admin_unreachable' });
    await expect(call('not base64 gzip')).rejects.toMatchObject({ code: 'admin_unreachable' });
  });
});

describe('gateway keys', () => {
  const decode = (t: string) => JSON.parse(Buffer.from(t.slice(4), 'base64url').toString()) as Record<string, unknown>;
  const secret = 'S'.repeat(43);

  it('issues short cf2 keys without a certificate inside', () => {
    const t = makeTicket('https://203.0.113.7', secret, '#1 203.0.113.7');
    expect(t.startsWith('cf2.')).toBe(true);
    expect(decode(t)).toEqual({ u: 'https://203.0.113.7', k: secret, n: '#1 203.0.113.7' });
  });

  it('turns an old cf1 key into cf2 for the new address, keeping the secret and name', () => {
    const old = 'cf1.' + Buffer.from(JSON.stringify({ u: 'https://203.0.113.7:45160', c: 'Q0VSVA==', p: 'a'.repeat(64), k: secret, n: 'mine' })).toString('base64url');
    const fresh = refreshTicket(old, 'https://203.0.113.7');
    expect(decode(fresh)).toEqual({ u: 'https://203.0.113.7', k: secret, n: 'mine' });
    // 已经是新格式且地址没变：原样返回
    expect(refreshTicket(fresh, 'https://203.0.113.7')).toBe(fresh);
    expect(decode(refreshTicket(fresh, 'https://198.51.100.1')).u).toBe('https://198.51.100.1');
    expect(refreshTicket('garbage', 'https://x')).toBe('garbage');
  });
});
