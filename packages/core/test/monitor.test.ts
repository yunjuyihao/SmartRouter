import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ServerMonitor, type GatewayQuota, type SshSupervisor } from '../src/index.js';

// 只测 Codex 额度的合并：不启动监控，不连服务器
const monitor = () => new ServerMonitor(new EventEmitter() as unknown as SshSupervisor);
const take = (m: ServerMonitor, q: GatewayQuota | null, refreshed: boolean) =>
  (m as unknown as { takeCodex(q: GatewayQuota | null, r: boolean): void }).takeCodex(q, refreshed);
const claude: GatewayQuota = { state: 'available', fiveHourUsed: 10, at: 1000 };

describe('ServerMonitor Codex 额度', () => {
  it('采用网关给出的 Codex 额度，缓存只在更新时采用', () => {
    const m = monitor();
    take(m, { ...claude, codex: { state: 'available', primaryUsed: 30, primaryWindowMins: 300, secondaryUsed: 60, secondaryWindowMins: 10080, plan: 'plus', at: 2000 } }, false);
    expect(m.snapshot().codexQuota).toEqual({ value: { primaryUsed: 30, primaryWindowMins: 300, secondaryUsed: 60, secondaryWindowMins: 10080, plan: 'plus' }, at: 2000 });
    take(m, { ...claude, codex: { state: 'available', primaryUsed: 5, at: 1500 } }, false);
    expect(m.snapshot().codexQuota.value?.primaryUsed).toBe(30);
  });

  it('查询失败时保留之前的数值并附上原因；没有 Codex 时给出说明', () => {
    const m = monitor();
    take(m, { ...claude, codex: { state: 'available', primaryUsed: 30, at: 2000 } }, true);
    take(m, { ...claude, codex: { state: 'unavailable', reason: '服务器上的 Codex 还没登录', at: 3000 } }, true);
    expect(m.snapshot().codexQuota).toMatchObject({ value: { primaryUsed: 30 }, at: 2000, error: '服务器上的 Codex 还没登录' });
    take(m, { ...claude, codex: { state: 'available', primaryUsed: 40, at: 4000, stale: true, reason: 'Codex 没有响应' } }, true);
    expect(m.snapshot().codexQuota).toMatchObject({ value: { primaryUsed: 40 }, error: 'Codex 没有响应' });
    take(m, claude, true);
    expect(m.snapshot().codexQuota.value).toBeUndefined();
    expect(m.snapshot().codexQuota.error).toMatch(/没有可用的 Codex/);
  });
});

describe('ServerMonitor Antigravity 额度', () => {
  const takeAgy = (m: ServerMonitor, q: GatewayQuota | null, refreshed: boolean) =>
    (m as unknown as { takeAgy(q: GatewayQuota | null, r: boolean): void }).takeAgy(q, refreshed);
  const groups = [
    { name: 'Gemini', fiveHourUsed: 1, weeklyUsed: 38, weeklyResetsAt: 5000 },
    { name: 'Claude and GPT', fiveHourUsed: 0, weeklyUsed: 50 },
  ];

  it('按模型分组采用，缓存只在更新时采用；失败时保留之前的数值', () => {
    const m = monitor();
    takeAgy(m, { ...claude, agy: { state: 'available', groups, at: 2000 } }, false);
    expect(m.snapshot().agyQuota).toEqual({ value: { groups }, at: 2000 });
    takeAgy(m, { ...claude, agy: { state: 'available', groups: [], at: 1500 } }, false);
    expect(m.snapshot().agyQuota.value?.groups).toHaveLength(2);
    takeAgy(m, { ...claude, agy: { state: 'unavailable', reason: '服务器上的 Antigravity 还没登录', at: 3000 } }, true);
    expect(m.snapshot().agyQuota).toMatchObject({ value: { groups }, at: 2000, error: '服务器上的 Antigravity 还没登录' });
  });

  it('服务器上没有 Antigravity：不显示，也不算错误', () => {
    const m = monitor();
    takeAgy(m, { ...claude, agy: { state: 'available', groups, at: 2000 } }, true);
    takeAgy(m, claude, true);
    expect(m.snapshot().agyQuota).toEqual({});
  });
});
