import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Admission, type Job } from '../src/admission.js';
import { parseMeminfo } from '../src/memory.js';
import { GatewayState, digestOf } from '../src/state.js';

const limits = { total: 4, perKey: 1, codexTotal: 4, codexPerKey: 1, agyTotal: 4, agyPerKey: 1, queue: 12, memoryPercent: 0 };
const one = (queue: number) => ({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, agyTotal: 1, agyPerKey: 1, queue, memoryPercent: 0 });
function job(keyId: string, sessionId: string, log: string[], provider?: 'claude' | 'codex' | 'agy'): Job {
  return { keyId, sessionId, provider, enqueuedAt: Date.now(), dispatch: () => log.push(sessionId) };
}

describe('Admission', () => {
  it('enforces per-key and total limits with FIFO fairness', () => {
    const a = new Admission(() => limits);
    const log: string[] = [];
    expect(a.admit(job('A', 'a1', log)).status).toBe('started');
    expect(a.admit(job('A', 'a2', log))).toMatchObject({ status: 'queued', position: 1 });
    // A 已到单 Key 上限，排在后面的 B 不受影响，可以立刻运行
    expect(a.admit(job('B', 'b1', log)).status).toBe('started');
    expect(log).toEqual(['a1', 'b1']);
    a.release('a1');
    expect(log).toEqual(['a1', 'b1', 'a2']);
  });

  it('caps the whole server at total', () => {
    const a = new Admission(() => limits);
    const log: string[] = [];
    for (const k of ['A', 'B', 'C', 'D', 'E']) a.admit(job(k, k + '1', log));
    expect(log).toEqual(['A1', 'B1', 'C1', 'D1']);
    expect(a.snapshot()).toMatchObject({ active: 4, queued: 1 });
    a.release('C1');
    expect(log.at(-1)).toBe('E1');
  });

  it('rejects when the queue is full and dedups queued sessions', () => {
    const a = new Admission(() => one(1));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    expect(a.admit(job('B', 's2', log)).status).toBe('queued');
    expect(a.admit(job('B', 's2', log)).status).toBe('rejected');
    expect(a.admit(job('C', 's3', log)).status).toBe('rejected');
  });

  it('reconciles leaked slots against the running list', async () => {
    const a = new Admission(() => one(5));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    a.admit(job('B', 's2', log));
    a.reconcile(new Set(), 0); // CloudCLI 说没有运行中的会话（漏掉了 complete）
    expect(log).toEqual(['s1', 's2']);
  });

  it('counts Antigravity against its own limits too', () => {
    const a = new Admission(() => ({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, agyTotal: 2, agyPerKey: 1, queue: 10, memoryPercent: 0 }));
    const log: string[] = [];
    expect(a.admit(job('A', 'c1', log)).status).toBe('started');
    expect(a.admit(job('A', 'x1', log, 'codex')).status).toBe('started');
    // Claude、Codex 都满了，Antigravity 照样能跑；单 Key 上限也分开算
    expect(a.admit(job('A', 'g1', log, 'agy')).status).toBe('started');
    expect(a.admit(job('A', 'g2', log, 'agy'))).toMatchObject({ status: 'queued', position: 1 });
    expect(a.admit(job('B', 'g3', log, 'agy')).status).toBe('started');
    expect(a.snapshot()).toMatchObject({ byProvider: { claude: { active: 1 }, codex: { active: 1 }, agy: { active: 2, queued: 1 } } });
    a.release('g1');
    expect(log).toEqual(['c1', 'x1', 'g1', 'g3', 'g2']);
  });

  it('counts Claude and Codex against separate limits', () => {
    const a = new Admission(() => ({ total: 1, perKey: 1, codexTotal: 2, codexPerKey: 2, agyTotal: 1, agyPerKey: 1, queue: 10, memoryPercent: 0 }));
    const log: string[] = [];
    expect(a.admit(job('A', 'c1', log)).status).toBe('started');
    // Claude 已满：同一把 Key 的 Codex 对话照样能跑，单 Key 上限也分开算
    expect(a.admit(job('A', 'x1', log, 'codex')).status).toBe('started');
    expect(a.admit(job('B', 'c2', log))).toMatchObject({ status: 'queued', position: 1 });
    expect(a.admit(job('A', 'x2', log, 'codex')).status).toBe('started');
    // Codex 也满了：排队位置只数同类，Codex 的第一条是第 1 位
    expect(a.admit(job('B', 'x3', log, 'codex'))).toMatchObject({ status: 'queued', position: 1 });
    expect(a.snapshot()).toMatchObject({ active: 3, queued: 2, byProvider: { claude: { active: 1, queued: 1 }, codex: { active: 2, queued: 1 } } });
    // 释放一个 Codex 名额只放行排队的 Codex，排在前面的 Claude 继续等
    a.release('x1');
    expect(log).toEqual(['c1', 'x1', 'x2', 'x3']);
    a.release('c1');
    expect(log.at(-1)).toBe('c2');
  });

  it('explains why a message is waiting', () => {
    const a = new Admission(() => ({ ...limits, total: 2 }));
    const log: string[] = [];
    a.admit(job('A', 'a1', log));
    expect(a.admit(job('A', 'a2', log))).toMatchObject({ status: 'queued', reason: 'key', active: 1, max: 1 });
    a.admit(job('B', 'b1', log));
    expect(a.admit(job('C', 'c1', log))).toMatchObject({ status: 'queued', position: 2, reason: 'server', provider: 'claude', active: 2, max: 2 });
    expect(a.queuedOf('a2')).toMatchObject({ job: { sessionId: 'a2' }, info: { reason: 'key' } });
    expect(a.queuedOf('a1')).toBeUndefined();
    expect(a.queuedSessions('C')).toEqual(['c1']);
  });

  it('cancels queued jobs', () => {
    const a = new Admission(() => one(5));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    a.admit(job('B', 's2', log));
    expect(a.cancelQueued('s2')).toMatchObject({ sessionId: 's2' });
    expect(a.cancelQueued('s2')).toBeUndefined();
    a.release('s1');
    expect(log).toEqual(['s1']);
  });
});

describe('memory guard', () => {
  afterEach(() => vi.useRealTimers());
  const GB = 1024 ** 3;
  const setup = (usedGb: number, extra: Partial<typeof limits> = {}) => {
    vi.useFakeTimers();
    const mem = { used: usedGb };
    const cfg = { ...limits, memoryPercent: 80, ...extra };
    const a = new Admission(() => cfg, () => ({ usedBytes: mem.used * GB, totalBytes: 10 * GB }));
    return { a, mem, cfg, log: [] as string[] };
  };

  it('queues new work at the threshold and releases it in order once memory drops', () => {
    const { a, mem, log } = setup(5);
    a.admit(job('A', 'a1', log));
    vi.advanceTimersByTime(11_000);
    mem.used = 8;
    const told: unknown[] = [];
    expect(a.admit({ ...job('B', 'b1', log), notify: (x) => told.push(x) })).toMatchObject({ status: 'queued', position: 1, reason: 'memory' });
    // 别的类型同样要等，而且不能插到前面去
    expect(a.admit(job('C', 'x1', log, 'codex'))).toMatchObject({ status: 'queued', position: 1, reason: 'memory' });
    expect(a.snapshot()).toMatchObject({ active: 1, queued: 2, memoryWaiting: 2 });
    a.recheck();
    expect(log).toEqual(['a1']);
    expect(told).toEqual([]); // 没有变化就不重复通知
    mem.used = 5;
    expect(a.admit(job('D', 'd1', log)).status).toBe('started');
    expect(log).toEqual(['a1', 'b1', 'x1', 'd1']);
  });

  it('still lets one conversation run when nothing is running', () => {
    const { a, log } = setup(9.5);
    expect(a.admit(job('A', 'a1', log)).status).toBe('started');
    expect(a.admit(job('B', 'b1', log)).status).toBe('queued');
    a.release('a1');
    expect(log).toEqual(['a1', 'b1']);
  });

  it('does not let everyone in at once just below the threshold', () => {
    const { a, mem, log } = setup(9);
    for (const k of ['A', 'B', 'C', 'D']) a.admit(job(k, k + '1', log));
    vi.advanceTimersByTime(11_000);
    mem.used = 7.9;
    a.recheck();
    expect(log).toEqual(['A1', 'B1']);
    a.recheck();
    expect(log).toEqual(['A1', 'B1']);
    vi.advanceTimersByTime(11_000);
    a.recheck();
    expect(log).toEqual(['A1', 'B1', 'C1']);
  });

  it('can be switched off and tells waiting clients when the reason changes', () => {
    const { a, cfg, mem, log } = setup(9, { total: 2 });
    a.admit(job('A', 'a1', log));
    const told: unknown[] = [];
    a.admit({ ...job('B', 'b1', log), notify: (x) => told.push(x) });
    // 名额被占满（例如别处启动的对话）：原因从内存变成普通排队
    a.markRunning('other', 'Z');
    a.recheck();
    expect(told).toEqual([{ position: 1, reason: 'server', provider: 'claude', active: 2, max: 2 }]);
    a.release('other');
    mem.used = 9;
    cfg.memoryPercent = 0;
    a.recheck();
    expect(log).toEqual(['a1', 'b1']);
  });

  it('reads /proc/meminfo without counting cache as used', () => {
    expect(parseMeminfo('MemTotal:       4000 kB\nMemFree:        100 kB\nMemAvailable:   3000 kB\n')).toEqual({ usedBytes: 1000 * 1024, totalBytes: 4000 * 1024 });
    expect(parseMeminfo('nope')).toBeUndefined();
  });
});

describe('GatewayState', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'cfgw-'));
  it('issues idempotently by digest and persists', () => {
    const d = dir();
    const s = new GatewayState(d);
    const digest = digestOf('x'.repeat(43));
    const first = s.issue(digest, 'laptop');
    expect(s.issue(digest, 'other').id).toBe(first.id);
    expect(new GatewayState(d).keys()).toHaveLength(1);
  });
  it('starts a new server with the default limits', () => {
    expect(new GatewayState(mkdtempSync(join(tmpdir(), 'cf-limits-'))).limits).toEqual({ total: 4, perKey: 2, codexTotal: 5, codexPerKey: 2, agyTotal: 2, agyPerKey: 1, queue: 12, memoryPercent: 80 });
  });

  it('gives Codex the old combined limits after an upgrade and saves partial changes', () => {
    const d = dir();
    writeFileSync(join(d, 'state.json'), JSON.stringify({ version: 1, keys: [], limits: { total: 6, perKey: 2, queue: 9 } }));
    const s = new GatewayState(d);
    expect(s.limits).toEqual({ total: 6, perKey: 2, codexTotal: 6, codexPerKey: 2, agyTotal: 6, agyPerKey: 2, queue: 9, memoryPercent: 80 });
    s.setLimits({ codexTotal: 3 });
    expect(new GatewayState(d).limits).toEqual({ total: 6, perKey: 2, codexTotal: 3, codexPerKey: 2, agyTotal: 6, agyPerKey: 2, queue: 9, memoryPercent: 80 });
    expect(() => s.setLimits({ codexPerKey: 0 })).toThrow();
    for (const bad of [10, 100, 80.5]) expect(() => s.setLimits({ memoryPercent: bad })).toThrow();
    expect(s.setLimits({ memoryPercent: 0 }).memoryPercent).toBe(0);
  });
  it('keeps a project owned by one key only and requires revoke before delete', () => {
    const s = new GatewayState(dir());
    const a = s.issue(digestOf('a'.repeat(43)));
    const b = s.issue(digestOf('b'.repeat(43)));
    s.assignProject(a.id, '/p/one');
    expect(() => s.assignProject(b.id, '/p/one')).toThrow();
    expect(() => s.remove(a.id)).toThrow();
    s.update(a.id, { revoked: true });
    expect(s.byDigest(a.digest)).toBeUndefined();
    s.remove(a.id);
    expect(s.ownerOfProject('/p/one')).toBeUndefined();
  });
});
