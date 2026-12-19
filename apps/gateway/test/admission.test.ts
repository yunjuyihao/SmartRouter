import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Admission, type Job } from '../src/admission.js';
import { GatewayState, digestOf } from '../src/state.js';

const limits = { total: 4, perKey: 1, codexTotal: 4, codexPerKey: 1, agyTotal: 4, agyPerKey: 1, queue: 12 };
const one = (queue: number) => ({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, agyTotal: 1, agyPerKey: 1, queue });
function job(keyId: string, sessionId: string, log: string[], provider?: 'claude' | 'codex' | 'agy'): Job {
  return { keyId, sessionId, provider, enqueuedAt: Date.now(), dispatch: () => log.push(sessionId) };
}

describe('Admission', () => {
  it('enforces per-key and total limits with FIFO fairness', () => {
    const a = new Admission(() => limits);
    const log: string[] = [];
    expect(a.admit(job('A', 'a1', log)).status).toBe('started');
    expect(a.admit(job('A', 'a2', log))).toEqual({ status: 'queued', position: 1 });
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
    const a = new Admission(() => ({ total: 1, perKey: 1, codexTotal: 1, codexPerKey: 1, agyTotal: 2, agyPerKey: 1, queue: 10 }));
    const log: string[] = [];
    expect(a.admit(job('A', 'c1', log)).status).toBe('started');
    expect(a.admit(job('A', 'x1', log, 'codex')).status).toBe('started');
    // Claude、Codex 都满了，Antigravity 照样能跑；单 Key 上限也分开算
    expect(a.admit(job('A', 'g1', log, 'agy')).status).toBe('started');
    expect(a.admit(job('A', 'g2', log, 'agy'))).toEqual({ status: 'queued', position: 1 });
    expect(a.admit(job('B', 'g3', log, 'agy')).status).toBe('started');
    expect(a.snapshot()).toMatchObject({ byProvider: { claude: { active: 1 }, codex: { active: 1 }, agy: { active: 2, queued: 1 } } });
    a.release('g1');
    expect(log).toEqual(['c1', 'x1', 'g1', 'g3', 'g2']);
  });

  it('counts Claude and Codex against separate limits', () => {
    const a = new Admission(() => ({ total: 1, perKey: 1, codexTotal: 2, codexPerKey: 2, agyTotal: 1, agyPerKey: 1, queue: 10 }));
    const log: string[] = [];
    expect(a.admit(job('A', 'c1', log)).status).toBe('started');
    // Claude 已满：同一把 Key 的 Codex 对话照样能跑，单 Key 上限也分开算
    expect(a.admit(job('A', 'x1', log, 'codex')).status).toBe('started');
    expect(a.admit(job('B', 'c2', log))).toEqual({ status: 'queued', position: 1 });
    expect(a.admit(job('A', 'x2', log, 'codex')).status).toBe('started');
    // Codex 也满了：排队位置只数同类，Codex 的第一条是第 1 位
    expect(a.admit(job('B', 'x3', log, 'codex'))).toEqual({ status: 'queued', position: 1 });
    expect(a.snapshot()).toMatchObject({ active: 3, queued: 2, byProvider: { claude: { active: 1, queued: 1 }, codex: { active: 2, queued: 1 } } });
    // 释放一个 Codex 名额只放行排队的 Codex，排在前面的 Claude 继续等
    a.release('x1');
    expect(log).toEqual(['c1', 'x1', 'x2', 'x3']);
    a.release('c1');
    expect(log.at(-1)).toBe('c2');
  });

  it('cancels queued jobs', () => {
    const a = new Admission(() => one(5));
    const log: string[] = [];
    a.admit(job('A', 's1', log));
    a.admit(job('B', 's2', log));
    expect(a.cancelQueued('s2')).toBe(true);
    a.release('s1');
    expect(log).toEqual(['s1']);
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
  it('gives Codex the old combined limits after an upgrade and saves partial changes', () => {
    const d = dir();
    writeFileSync(join(d, 'state.json'), JSON.stringify({ version: 1, keys: [], limits: { total: 6, perKey: 2, queue: 9 } }));
    const s = new GatewayState(d);
    expect(s.limits).toEqual({ total: 6, perKey: 2, codexTotal: 6, codexPerKey: 2, agyTotal: 6, agyPerKey: 2, queue: 9 });
    s.setLimits({ codexTotal: 3 });
    expect(new GatewayState(d).limits).toEqual({ total: 6, perKey: 2, codexTotal: 3, codexPerKey: 2, agyTotal: 6, agyPerKey: 2, queue: 9 });
    expect(() => s.setLimits({ codexPerKey: 0 })).toThrow();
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
