import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { priceNanos, priceOpenAiNanos } from '../src/pricing.js';
import { CodexUsageIndex, UsageIndex, encodeProjectDir, summarize } from '../src/usage.js';

const line = (id: string, model: string, usage: Record<string, unknown>, ts = '2026-11-29T02:00:00.000Z') =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage } }) + '\n';

/** 把新内容读进来，再查这些项目的用量 */
const opened = new Set<UsageIndex | CodexUsageIndex>();
afterAll(() => Promise.all([...opened].map((index) => index.stop())));
const read = async (index: UsageIndex | CodexUsageIndex, paths: string[]) => {
  opened.add(index);
  await index.refresh();
  return index.records(paths);
};

describe('pricing', () => {
  it('prices opus 5.5 with 5m and 1h cache writes', async () => {
    // 1000 输入×4000 + 100 输出×20000 + 1000 读×200 + 写：600(5m)×5000 + 400(1h)×8000
    const n = priceNanos('claude-opus-5-5', { input: 1000, output: 100, cacheRead: 1000, cacheWrite: 1000, cacheWrite1h: 400 });
    expect(n).toBe(4_000_000 + 2_000_000 + 200_000 + 3_000_000 + 3_200_000);
  });
  it('prices the 5.6 models', async () => {
    const t = { input: 1000, output: 100, cacheRead: 1000, cacheWrite: 1000, cacheWrite1h: 400 };
    expect(priceNanos('claude-opus-5-6', t)).toBe(4_000_000 + 2_000_000 + 200_000 + 3_000_000 + 3_200_000);
    expect(priceNanos('claude-sonnet-5-6[1m]', t)).toBe(2_000_000 + 1_000_000 + 100_000 + 1_500_000 + 1_600_000);
  });
  it('handles suffixes and unknown models', async () => {
    expect(priceNanos('claude-sonnet-5-5[1m]', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 })).toBe(2000);
    expect(priceNanos('gpt-x', { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 })).toBeNull();
  });
});

describe('UsageIndex', () => {
  it('dedups repeated message lines, reads appended lines incrementally, and buckets by local day', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfusage-'));
    const project = '/home/u/claudefans-projects/abc/论文';
    const dir = join(root, encodeProjectDir(project));
    mkdirSync(join(dir, 'sess', 'subagents'), { recursive: true });
    const file = join(dir, 'sess.jsonl');
    writeFileSync(file, line('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 1 }) + line('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 50 }) + '{bad json\n');
    writeFileSync(join(dir, 'sess', 'subagents', 'a.jsonl'), line('m2', 'claude-haiku-5-5', { input_tokens: 1000, output_tokens: 100 }));
    const index = new UsageIndex(root);
    expect((await read(index, [project])).map((r) => [r.id, r.output]).sort()).toEqual([['m1', 50], ['m2', 100]]);
    appendFileSync(file, line('m3', 'claude-opus-5-5', { input_tokens: 5, output_tokens: 5 }, '2026-11-28T15:30:00.000Z'));
    const records = (await read(index, [project]));
    expect(records).toHaveLength(3);
    const s = summarize(records, { days: 7, rate: 7, tzOffsetMinutes: -480, now: Date.parse('2026-11-29T03:00:00Z') });
    expect(s.totals.requests).toBe(3);
    // 北京时间 11-28 23:30 之后才算 11-29：m3 是 11-28 15:30Z = 11-28 23:30 北京时间，归入 28 日
    expect(s.byDay.find((d) => d.date === '2026-11-28')?.requests).toBe(1);
    expect(s.today.requests).toBe(2);
    expect(s.totals.costCny).toBeCloseTo(s.totals.costUsd * 7, 10);
    expect(s.byModel.map((m) => m.model)).toContain('opus-5-5');
  });

  it('also counts Claude started in a subfolder of the project, confirmed by the working directory it recorded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfusage-'));
    const rec = (cwd: string, id: string) => JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'hi' } }) + '\n' + line(id, 'claude-opus-5-5', { input_tokens: 10, output_tokens: 1 });
    const put = (dir: string, file: string, body: string) => {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, file), body);
    };
    put(encodeProjectDir('/w/p'), 's.jsonl', rec('/w/p', 'main'));
    // Codex 在子目录里调用 claude -p，以及它的子智能体
    put(encodeProjectDir('/w/p/frontend'), 's.jsonl', rec('/w/p/frontend', 'sub'));
    put(join(encodeProjectDir('/w/p/frontend'), 's', 'subagents'), 'agent-a.jsonl', rec('/w/p/frontend', 'subagent'));
    // 目录名前缀相同、但不在项目里的隔壁目录；以及没有记下工作目录的文件
    put(encodeProjectDir('/w/p-other'), 's.jsonl', rec('/w/p-other', 'other'));
    put(encodeProjectDir('/w/p/x'), 'nocwd.jsonl', line('nocwd', 'claude-opus-5-5', { input_tokens: 1, output_tokens: 1 }));
    writeFileSync(join(root, encodeProjectDir('/w/p') + '-stray.jsonl'), rec('/w/p', 'stray'));
    const index = new UsageIndex(root);
    expect((await read(index, ['/w/p'])).map((r) => r.id).sort()).toEqual(['main', 'sub', 'subagent']);
    expect((await read(index, ['/w/p/'])).map((r) => r.id).sort()).toEqual(['main', 'sub', 'subagent']);
    expect((await read(index, ['/w/p-other'])).map((r) => r.id)).toEqual(['other']);
    expect((await read(index, ['/w/p', '/w/p/frontend']))).toHaveLength(3);
  });

  it('bills Claude WebSearch at $0.01 per search from the recorded search count', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfusage-'));
    const project = '/w/search';
    const dir = join(root, encodeProjectDir(project));
    mkdirSync(dir, { recursive: true });
    const result = (toolUseId: string, searchCount: unknown) =>
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-18T02:00:00.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Web search results…' }] },
        toolUseResult: { query: 'q', results: [], durationSeconds: 3, searchCount },
      }) + '\n';
    writeFileSync(
      join(dir, 's1.jsonl'),
      line('m1', 'claude-opus-5-5', { input_tokens: 10, output_tokens: 1 }, '2026-12-18T02:00:00.000Z') +
        result('toolu_a', 1) +
        result('toolu_b', 2) +
        // 没搜到（0 次）、次数缺失的不计
        result('toolu_c', 0) +
        result('toolu_d', undefined),
    );
    // 续聊时旧记录被复制到新会话文件：同一个工具调用只算一次
    writeFileSync(join(dir, 's2.jsonl'), result('toolu_a', 1));
    const s = summarize(await read(new UsageIndex(root), [project]), { days: 7, rate: 7, tzOffsetMinutes: -480, now: Date.parse('2026-12-18T03:00:00Z') });
    const search = s.byModel.find((m) => m.model === '联网搜索');
    expect(search).toMatchObject({ requests: 2, priced: true, input: 0, output: 0 });
    expect(search?.costUsd).toBeCloseTo(0.03, 12);
    expect(s.totals.requests).toBe(3);
  });
});

describe('CodexUsageIndex', () => {
  const ev = (type: string, payload: Record<string, unknown>, ts = '2026-12-12T03:00:00.000Z') => JSON.stringify({ timestamp: ts, type, payload }) + '\n';
  const usage = (input: number, cached: number, output: number, total: number) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 1, total_tokens: total });

  it('reads per-request records of the projects it is asked about, splits cached input, and appends incrementally', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfcodex-'));
    const day = join(root, '2026', '12', '12');
    mkdirSync(day, { recursive: true });
    const one = join(day, 'rollout-2026-12-12T11-00-00-thread-one.jsonl');
    writeFileSync(
      one,
      ev('session_meta', { id: 'thread-one', cwd: '/w/项目一', source: 'exec' }) +
        ev('turn_context', { cwd: '/w/项目一', model: 'gpt-5.6-sol' }) +
        ev('token_usage_record', { response_id: 'resp_1', usage: usage(1000, 400, 50, 1050) }) +
        ev('token_usage_record', { response_id: 'resp_1', usage: usage(1000, 400, 50, 1050) }) +
        // 同一请求的 token_count：有 token_usage_record 时不重复计
        ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(1000, 400, 50, 1050), last_token_usage: usage(1000, 400, 50, 1050) } }),
    );
    // 别的项目
    writeFileSync(join(day, 'rollout-2026-12-12T11-05-00-thread-two.jsonl'), ev('session_meta', { id: 'thread-two', cwd: '/w/项目二' }) + ev('token_usage_record', { response_id: 'resp_x', usage: usage(5, 0, 5, 10) }));
    // 旧版本：只有 token_count，按累计值去重
    writeFileSync(
      join(day, 'rollout-2026-12-12T11-10-00-thread-old.jsonl'),
      ev('session_meta', { id: 'thread-old', cwd: '/w/项目一/子目录' }) +
        ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(100, 0, 10, 110), last_token_usage: usage(100, 0, 10, 110) } }) +
        ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(100, 0, 10, 110), last_token_usage: usage(100, 0, 10, 110) } }) +
        ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(300, 0, 30, 330), last_token_usage: usage(200, 0, 20, 220) } }),
    );
    const index = new CodexUsageIndex(root);
    const records = (await read(index, ['/w/项目一']));
    expect(records).toHaveLength(3);
    const first = records.find((r) => r.id === 'codex:resp_1')!;
    expect(first).toMatchObject({ provider: 'codex', model: 'gpt-5.6-sol', input: 600, cacheRead: 400, output: 50 });
    expect(records.filter((r) => r.id !== 'codex:resp_1').map((r) => r.input).sort()).toEqual([100, 200]);
    expect((await read(index, ['/w/项目二']))).toHaveLength(1);
    expect((await read(index, []))).toEqual([]);

    appendFileSync(one, ev('token_usage_record', { response_id: 'resp_2', usage: usage(2000, 1000, 80, 2080) }));
    expect((await read(index, ['/w/项目一']))).toHaveLength(4);

    // 按 OpenAI API 标准价折算，费用与逐条计价之和一致
    const list = (await read(index, ['/w/项目一']));
    const s = summarize(list, { days: 30, rate: 7, tzOffsetMinutes: 0, now: Date.parse('2026-12-12T12:00:00Z') });
    expect(s.totals.requests).toBe(4);
    expect(s.totals.costUsd).toBeCloseTo(list.reduce((n, r) => n + (priceOpenAiNanos(r.model, r) ?? 0), 0) / 1e9, 12);
    expect(s.totals.costCny).toBeCloseTo(s.totals.costUsd * 7, 12);
    // 没有记下模型名的记录（模型记为 codex）算"未知价格"
    expect(s.unpricedModels).toEqual(list.some((r) => r.model === 'codex') ? ['codex'] : []);
    expect(s.byModel.find((m) => m.model === 'gpt-5.6-sol')?.priced).toBe(true);
  });

  it('charges image generation at $0.10 each and web searches at $0.01 each, once per item', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfcodex-'));
    const day = join(root, '2026', '12', '18');
    mkdirSync(day, { recursive: true });
    const done = (item: Record<string, unknown>) => ev('event_msg', { type: 'item_completed', thread_id: 't', turn_id: 'u', item: { type: 'Extension', ...item } });
    writeFileSync(
      join(day, 'rollout-2026-12-18T10-00-00-thread-img.jsonl'),
      ev('session_meta', { id: 'thread-img', cwd: '/w/p' }) +
        ev('turn_context', { cwd: '/w/p', model: 'gpt-6.3-astra' }) +
        ev('token_usage_record', { response_id: 'resp_1', usage: usage(1000, 0, 100, 1100) }) +
        done({ kind: 'image_gen.generation', id: 'exec-1', status: 'completed', failure: null, generationId: 'gen-1', result: 'iVBORw0KGgo' }) +
        // 同一张图的完成事件写了两遍；失败的不算
        done({ kind: 'image_gen.generation', id: 'exec-1', status: 'completed', failure: null, generationId: 'gen-1', result: 'iVBORw0KGgo' }) +
        done({ kind: 'image_gen.generation', id: 'exec-2', status: 'failed', failure: { message: 'x' }, generationId: 'gen-2' }) +
        done({ kind: 'web.search', id: 'exec-s1', query: 'a', action: { type: 'search' } }) +
        done({ kind: 'web.search', id: 'exec-s2', query: '', action: { type: 'other' } }) +
        done({ kind: 'clock.sleep', id: 'exec-z' }),
    );
    const records = await read(new CodexUsageIndex(root), ['/w/p']);
    expect(records).toHaveLength(4);
    const s = summarize(records, { days: 30, rate: 7, tzOffsetMinutes: 0, now: Date.parse('2026-12-12T12:00:00Z') });
    expect(s.byModel.find((m) => m.model === '图片生成')).toMatchObject({ requests: 1, priced: true });
    expect(s.byModel.find((m) => m.model === '图片生成')?.costUsd).toBeCloseTo(0.1, 12);
    expect(s.byModel.find((m) => m.model === '联网搜索')).toMatchObject({ requests: 2, priced: true });
    expect(s.byModel.find((m) => m.model === '联网搜索')?.costUsd).toBeCloseTo(0.02, 12);
    const tokens = priceOpenAiNanos('gpt-6.3-astra', { input: 1000, cacheRead: 0, output: 100, cacheWrite: 0, cacheWrite1h: 0 })! / 1e9;
    expect(s.totals.costUsd).toBeCloseTo(tokens + 0.12, 12);
    expect(s.unpricedModels).toEqual([]);
  });

  it('reports the context in use as the latest request, not the running total of the whole conversation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cfcodex-'));
    const day = join(root, '2026', '12', '17');
    mkdirSync(day, { recursive: true });
    const file = join(day, 'rollout-2026-12-17T10-00-00-53b34b3f-83b9-4d33-b800-e34473315010.jsonl');
    writeFileSync(
      file,
      ev('session_meta', { id: '53b34b3f-83b9-4d33-b800-e34473315010', cwd: '/w/p' }) +
        ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(150_000_000, 148_000_000, 400_000, 150_400_000), last_token_usage: usage(173_494, 173_053, 359, 173_853), model_context_window: 258_400 } }),
    );
    const index = new CodexUsageIndex(root);
    expect(await index.context('53b34b3f-83b9-4d33-b800-e34473315010')).toEqual({ used: 173_853, total: 258_400 });
    // 压缩上下文后下一次请求变小，跟着变
    appendFileSync(file, ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(150_030_000, 148_000_000, 400_100, 150_430_100), last_token_usage: usage(30_000, 0, 100, 30_100), model_context_window: 258_400 } }));
    expect(await index.context('53b34b3f-83b9-4d33-b800-e34473315010')).toEqual({ used: 30_100, total: 258_400 });
    expect(await index.context('no-such-thread-id')).toBeUndefined();
    expect(await index.context('../../etc')).toBeUndefined();
  });
});

describe('Codex pricing at OpenAI API list prices', () => {
  const t = (input: number, cacheRead: number, output: number, cacheWrite = 0) => ({ input, cacheRead, output, cacheWrite, cacheWrite1h: 0 });
  it('prices input, cached input, cache writes and output, switching to long-context rates above 272K', async () => {
    // gpt-6.3-astra：官方价（$8 / $0.4 / $40，缓存写入 $10）的 1/2
    expect(priceOpenAiNanos('gpt-6.3-astra', t(1000, 2000, 100, 300))).toBeCloseTo((1000 * 8000 + 2000 * 400 + 300 * 10000 + 100 * 40000) / 2, 3);
    // 超过 272K：输入类 ×2，输出 ×1.5
    expect(priceOpenAiNanos('gpt-6.3-astra', t(200_000, 80_000, 1000))).toBeCloseTo(((200_000 * 8000 + 80_000 * 400) * 2 + 1000 * 40000 * 1.5) / 2, 3);
    // 其他型号仍按官方价
    expect(priceOpenAiNanos('gpt-6.2-astra', t(1000, 0, 0))).toBe(1000 * 8000);
    // 没有长上下文价的模型不加价；没有写入价的按输入价
    expect(priceOpenAiNanos('gpt-5.4-mini', t(300_000, 0, 0))).toBe(300_000 * 750);
    expect(priceOpenAiNanos('gpt-5.4', t(0, 0, 0, 10))).toBe(10 * 2500);
    expect(priceOpenAiNanos('gpt-6-sol-2026-11-01', t(1, 0, 0))).toBe(2000);
    expect(priceOpenAiNanos('gpt-unknown', t(1, 0, 0))).toBeNull();
  });
});
