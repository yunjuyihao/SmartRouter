import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgyQuotaView } from '../src/agy.js';
import { QuotaProbe, readCodexQuota, type CodexQuotaView, type QuotaView } from '../src/quota.js';

describe('quota probe', () => {
  it('only queries when refreshed by hand, keeps the last good numbers on failure, reports every read and cleans up after', async () => {
    const results: QuotaView[] = [
      { state: 'available', fiveHourUsed: 22, sevenDayUsed: 44, at: 1 },
      { state: 'unavailable', reason: '超时', at: 2 },
    ];
    let runs = 0;
    let cleanups = 0;
    const seen: QuotaView[] = [];
    const probe = new QuotaProbe({ onUpdate: (v) => seen.push(v), runner: async () => results[runs++]!, after: async () => void cleanups++ });
    // 没人刷新就不查询
    expect(probe.peek()).toBeUndefined();
    expect(runs).toBe(0);
    expect((await probe.refresh()).fiveHourUsed).toBe(22);
    expect(runs).toBe(1);
    expect(seen).toHaveLength(1);
    expect(cleanups).toBe(1);
    // 20 秒内重复刷新只查一次
    await probe.refresh();
    expect(runs).toBe(1);
    (probe as unknown as { checkedAt: number }).checkedAt = 0;
    const failed = await probe.refresh();
    expect(runs).toBe(2);
    expect(failed).toMatchObject({ state: 'available', fiveHourUsed: 22, stale: true, reason: '超时', at: 1 });
    expect(seen.at(-1)).toEqual(failed);
    expect(probe.peek()).toEqual(failed);
  });

  it('drops the old Claude and Codex numbers once they are signed out instead of showing them as stale', async () => {
    const claude: QuotaView[] = [
      { state: 'available', fiveHourUsed: 22, at: 1 },
      { state: 'unavailable', reason: '请先在 VPS 工作账户的 Claude Code 中登录订阅账户。', signedOut: true, at: 2 },
    ];
    const codex: CodexQuotaView[] = [
      { state: 'available', primaryUsed: 30, at: 1 },
      { state: 'unavailable', reason: '还没登录', signedOut: true, at: 2 },
    ];
    let n = 0;
    let m = 0;
    const probe = new QuotaProbe({ runner: async () => claude[n++]!, codex: async () => codex[m++]! });
    expect((await probe.refresh()).fiveHourUsed).toBe(22);
    (probe as unknown as { checkedAt: number }).checkedAt = 0;
    const v = await probe.refresh();
    expect(v).toMatchObject({ state: 'unavailable', signedOut: true, at: 2 });
    expect(v.fiveHourUsed).toBeUndefined();
    expect(v.codex).toEqual({ state: 'unavailable', reason: '还没登录', signedOut: true, at: 2 });
  });

  it('drops the old Antigravity numbers once agy is signed out instead of showing them as stale', async () => {
    const agy: AgyQuotaView[] = [
      { state: 'available', groups: [{ name: 'Gemini', fiveHourUsed: 10, weeklyUsed: 40 }], at: 1 },
      { state: 'unavailable', reason: '超时', at: 2 },
      { state: 'unavailable', reason: '没有登录', signedOut: true, at: 3 },
    ];
    let n = 0;
    const probe = new QuotaProbe({ runner: async () => ({ state: 'available', at: 1 }), agy: async () => agy[n++]! });
    const refresh = async () => {
      (probe as unknown as { checkedAt: number }).checkedAt = 0;
      return (await probe.refresh()).agy;
    };
    expect((await refresh())?.groups).toHaveLength(1);
    // 一时查询失败：沿用上次的数值
    expect(await refresh()).toMatchObject({ state: 'available', stale: true, reason: '超时' });
    // 退出登录：不再显示旧额度
    expect(await refresh()).toEqual({ state: 'unavailable', reason: '没有登录', signedOut: true, at: 3 });
  });

  it('refreshes Codex together with Claude and keeps the last good Codex numbers on failure', async () => {
    const codex: Array<CodexQuotaView | undefined> = [
      { state: 'available', primaryUsed: 30, secondaryUsed: 50, at: 1 },
      { state: 'unavailable', reason: '没有响应', at: 2 },
      undefined,
    ];
    let runs = 0;
    const probe = new QuotaProbe({ runner: async () => ({ state: 'available', fiveHourUsed: 1, at: 1 }), codex: async () => codex[runs++] });
    expect((await probe.refresh()).codex).toMatchObject({ state: 'available', primaryUsed: 30 });
    (probe as unknown as { checkedAt: number }).checkedAt = 0;
    expect((await probe.refresh()).codex).toEqual({ state: 'available', primaryUsed: 30, secondaryUsed: 50, at: 1, stale: true, reason: '没有响应' });
    // Codex 被卸载：不再带 codex
    (probe as unknown as { checkedAt: number }).checkedAt = 0;
    expect((await probe.refresh()).codex).toBeUndefined();
  });

  it('reads Codex rate limits through the app-server and explains why they are missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfgw-codexq-'));
    const fake = (onRead: string, account: string) => {
      const file = join(dir, `fake-${Math.random().toString(16).slice(2)}.js`);
      writeFileSync(
        file,
        `const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'account/rateLimits/read') return send({ id: m.id, ${onRead} });
  if (m.method === 'account/read') return send({ id: m.id, result: ${account} });
});`,
      );
      return [process.execPath, file];
    };
    const ok = await readCodexQuota(fake(`result: { rateLimits: { planType: 'pro', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: null } } }`, '{}'), dir, true);
    expect(ok).toMatchObject({ state: 'available', primaryUsed: 12, primaryWindowMins: 300, primaryResetsAt: 1800000000_000, secondaryUsed: 3, secondaryWindowMins: 10080, plan: 'pro' });
    expect(ok.secondaryResetsAt).toBeUndefined();
    const authError = `error: { code: -32600, message: 'codex account authentication required to read rate limits' }`;
    expect(await readCodexQuota(fake(authError, '{ account: null, requiresOpenaiAuth: true }'), dir, true)).toMatchObject({ reason: expect.stringMatching(/还没登录/), signedOut: true });
    expect(await readCodexQuota(fake(authError, "{ account: { type: 'apiKey' } }"), dir, true)).toMatchObject({ reason: expect.stringMatching(/API Key/), signedOut: true });
    // 没有响应：超时后给出原因，不会卡住刷新
    const silent = await readCodexQuota([process.execPath, '-e', 'setInterval(() => {}, 1000)'], dir, true, 500);
    expect(silent).toMatchObject({ state: 'unavailable' });
    expect(silent.reason).toMatch(/没有响应/);
  });
});
