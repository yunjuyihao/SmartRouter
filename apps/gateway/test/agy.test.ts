import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGY_AUTO_COMPACT_TOKENS, AgyRuntime, childEnv, parseModels, parseUsage } from '../src/agy.js';
import { summarize } from '../src/usage.js';
import { AGY_MODELS, AGY_USAGE, agyCli, fakeAgy, type FakeAgy } from './fakeagy.js';

type Frame = Record<string, any>;

function setup(opts: { fake?: FakeAgy; stateDir?: string; cancelGraceMs?: number } = {}) {
  const fake = opts.fake ?? fakeAgy();
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), 'cfgw-agy-'));
  const frames: Frame[] = [];
  const waiters: Array<{ pred: (f: Frame) => boolean; resolve(f: Frame): void }> = [];
  const logs: string[] = [];
  const agy = new AgyRuntime({
    stateDir,
    launcher: fake.launcher,
    cli: agyCli,
    cancelGraceMs: opts.cancelGraceMs ?? 300,
    emit: (_sessionId, _keyId, frame) => {
      frames.push(frame);
      for (const w of [...waiters]) if (w.pred(frame)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(frame);
      }
    },
    log: (m) => logs.push(m),
  });
  const next = (pred: (f: Frame) => boolean, ms = 3000) =>
    new Promise<Frame>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout; got ' + JSON.stringify(frames.map((f) => f.kind)))), ms);
      waiters.push({ pred, resolve: (f) => (clearTimeout(t), resolve(f)) });
    });
  return { agy, fake, frames, next, logs, stateDir };
}

const send = (agy: AgyRuntime, sessionId: string, text: string, extra: Record<string, unknown> = {}) => agy.send(sessionId, 'key1', { text, display: text, model: 'gemini-4-neon', effort: 'low', ...extra });

describe('agy output parsing', () => {
  it('starts agy with auto-compaction at 300k instead of the server default near the 1M window', () => {
    expect(AGY_AUTO_COMPACT_TOKENS).toBe(300_000);
    expect(childEnv().AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('300000');
  });

  it('folds the effort variants of each model into one choice', () => {
    const models = parseModels(AGY_MODELS);
    expect(models.map((m) => m.value)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator', 'claude-opus-5-5']);
    expect(models[0]).toEqual({ value: 'gemini-4-neon', label: 'Gemini Neon', effort: { default: 'high', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } });
    expect(models[2]).toEqual({ value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' });
    expect(models[3]!.label).toBe('Claude Opus 5.5');
  });

  it('turns the remaining quota into used percentages per model group', () => {
    const q = parseUsage(AGY_USAGE, 1);
    expect(q).toEqual({
      state: 'available',
      at: 1,
      groups: [
        { name: 'Gemini', weeklyUsed: 38, weeklyResetsAt: Date.parse('2026-12-22T10:09:44Z'), fiveHourUsed: 1, fiveHourResetsAt: Date.parse('2026-12-19T07:36:43Z') },
        { name: 'Claude and GPT', weeklyUsed: 50, weeklyResetsAt: Date.parse('2026-12-25T05:38:50Z'), fiveHourUsed: 0, fiveHourResetsAt: undefined },
      ],
    });
    expect(parseUsage('Please log in first', 1)).toEqual({ state: 'unavailable', reason: '服务器上的 Antigravity 没有登录（或已退出登录）', signedOut: true, at: 1 });
  });
});

describe('AgyRuntime', () => {
  it('runs a turn: streams it the way CloudCLI does, records history, title, context and usage', async () => {
    const { agy, fake, frames, next } = setup();
    const s = agy.create('/work/p1');
    expect(agy.list('/work/p1').map((x) => x.id)).toEqual([s.id]);
    expect(send(agy, s.id, 'say hello', { display: 'say hello（原话）' })).toBe(true);
    // 同一对话已有一轮在跑：不接受第二条
    expect(send(agy, s.id, 'again')).toBe(false);
    await next((f) => f.kind === 'complete');
    const kinds = frames.filter((f) => f.seq).map((f) => f.kind);
    expect(kinds).toEqual(['text', 'thinking', 'thinking', 'stream_delta', 'stream_delta', 'text', 'tool_use', 'tool_result', 'stream_delta', 'text', 'complete']);
    expect(frames.filter((f) => f.seq).map((f) => f.seq)).toEqual(kinds.map((_, i) => i + 1));
    expect(frames.find((f) => f.kind === 'text' && f.role === 'user')!.content).toBe('say hello（原话）');
    expect(frames.find((f) => f.kind === 'tool_use')).toMatchObject({ toolId: 'call_1', toolName: 'run_command', toolInput: { CommandLine: 'ls', command: 'ls' } });
    expect(frames.find((f) => f.kind === 'tool_result')).toMatchObject({ toolId: 'call_1', toolResult: { content: 'a.txt\n', isError: false } });
    expect(frames.at(-2)).toMatchObject({ kind: 'complete' });
    expect(frames.at(-1)).toMatchObject({ kind: 'session_upserted' });
    expect(frames.find((f) => f.kind === 'complete')!.aborted).toBe(false);

    const page = await agy.history(s.id, 50, 0);
    expect(page.messages.map((m) => [m.kind, m.role ?? null])).toEqual([
      ['text', 'user'],
      ['thinking', null],
      ['text', 'assistant'],
      ['tool_use', null],
      ['tool_result', null],
      ['text', 'assistant'],
    ]);
    expect(page.messages[1]!.content).toBe('Thinking hard.');
    expect(page.messages[2]).toMatchObject({ content: 'Hello!', model: 'gemini-4-neon', provider: 'agy' });
    expect(page.tokenUsage).toEqual({ used: 1500, total: 300_000 }); // 按自动压缩阈值显示，不是 1M 窗口
    // 分页与 CloudCLI 一样从最新往前数
    expect((await agy.history(s.id, 2, 0)).messages.map((m) => m.kind)).toEqual(['tool_result', 'text']);
    expect((await agy.history(s.id, 2, 2)).hasMore).toBe(true);
    expect(agy.get(s.id)!.title).toBe('Say Hello');
    expect(agy.records(['/work/p1'])).toMatchObject([{ provider: 'agy', model: 'gemini-4-neon', input: 100, output: 20, cacheRead: 50 }]);
    expect(agy.records(['/work/other'])).toEqual([]);
    // 模型与思考强度只在变化时设定
    const configs = () => fake.calls.filter((c) => c.method === 'session/set_config_option').map((c) => `${c.params!.configId}=${c.params!.value}`);
    expect(configs()).toEqual(['model=gemini-4-neon', 'thought_level=low']);
    send(agy, s.id, 'plain');
    await next((f) => f.kind === 'complete' && f.seq === 4);
    expect(configs()).toHaveLength(2);
    send(agy, s.id, 'plain', { model: 'claude-opus-5-5', effort: 'high' });
    await next((f) => f.kind === 'complete' && f.seq === 4);
    expect(configs()).toEqual(['model=gemini-4-neon', 'thought_level=low', 'model=claude-opus-5-5', 'thought_level=high']);
    // 一个进程承载全部对话
    const s2 = agy.create('/work/p1');
    send(agy, s2.id, 'plain');
    await next((f) => f.kind === 'complete' && f.seq === 4);
    expect(fake.starts).toBe(1);
    agy.close();
  });

  it('shows a manual /compact the way Claude does: compacting, then compacted with the size before', async () => {
    const { agy, frames, next } = setup();
    const s = agy.create('/work/p1');
    send(agy, s.id, 'say hello');
    await next((f) => f.kind === 'complete');
    frames.length = 0;
    expect(send(agy, s.id, ' /compact ')).toBe(true);
    await next((f) => f.kind === 'complete');
    const run = frames.filter((f) => f.seq);
    expect(run.map((f) => [f.kind, f.role ?? null, f.compact?.phase ?? null])).toEqual([
      ['text', 'user', null],
      ['text', 'assistant', 'running'],
      ['text', 'assistant', 'done'],
      ['complete', null, null],
    ]);
    expect(run[2]!.compact).toMatchObject({ trigger: 'manual', preTokens: 1500 });
    expect(run[2]!.id).toBe(run[1]!.id); // 替换掉"正在压缩"那一行
    const page = await agy.history(s.id, 50, 0);
    expect(page.messages.at(-1)).toMatchObject({ kind: 'text', role: 'assistant', compact: { phase: 'done', trigger: 'manual', preTokens: 1500 } });
    expect(page.messages.filter((m) => (m.compact as Frame | undefined)?.phase === 'running')).toEqual([]);
    // agy 报的 14758 是总结调用本身的量，不当成压缩后的上下文；下一轮再更新
    expect(page.tokenUsage).toBeUndefined();
    // 总结调用照常计费
    expect(agy.records(['/work/p1']).at(-1)).toMatchObject({ input: 3769, output: 531, cacheRead: 10458 });
    agy.close();
  });

  it('notices agy compacting on its own mid-turn and says so', async () => {
    const { agy, frames, next } = setup();
    const s = agy.create('/work/p1');
    send(agy, s.id, 'big');
    await next((f) => f.kind === 'complete');
    expect(frames.some((f) => f.compact)).toBe(false);
    send(agy, s.id, 'shrink');
    const done = await next((f) => f.compact?.phase === 'done');
    expect(done.compact).toEqual({ phase: 'done', trigger: 'auto', preTokens: 200_000, postTokens: 12_600 });
    await next((f) => f.kind === 'complete');
    const page = await agy.history(s.id, 50, 0);
    expect(page.messages.filter((m) => m.compact)).toHaveLength(1);
    expect(page.tokenUsage).toEqual({ used: 12_600, total: 300_000 });
    agy.close();
  });

  it('deletes a conversation for good while keeping its usage, but not while it is running', async () => {
    const { agy, next, stateDir } = setup();
    const s = agy.create('/w');
    send(agy, s.id, 'big');
    await next((f) => f.kind === 'complete');
    const used = agy.records(['/w']).length;
    expect(used).toBeGreaterThan(0);
    send(agy, s.id, 'hold');
    await next((f) => f.kind === 'stream_delta');
    expect(await agy.remove(s.id)).toBe(false);
    agy.close();

    const again = setup({ stateDir }).agy;
    expect(again.has(s.id)).toBe(true);
    expect(await again.remove(s.id)).toBe(true);
    expect(again.has(s.id)).toBe(false);
    expect((await again.history(s.id, 50, 0)).messages).toEqual([]);
    expect(again.records(['/w']).length).toBeGreaterThanOrEqual(used);
    again.close();
    expect(setup({ stateDir }).agy.has(s.id)).toBe(false);
  });

  it('replays the running turn to a client that (re)subscribes, and reports idle afterwards', async () => {
    const { agy, next } = setup();
    const s = agy.create('/w');
    send(agy, s.id, 'hold');
    await next((f) => f.kind === 'stream_delta');
    const replay = agy.subscribe(s.id, 0);
    expect(replay[0]).toEqual({ kind: 'chat_subscribed', sessionId: s.id, isProcessing: true, pendingPermissions: [] });
    expect(replay.slice(1).map((f) => f.kind)).toEqual(['text', 'stream_delta']);
    expect(agy.subscribe(s.id, 1).slice(1).map((f) => f.kind)).toEqual(['stream_delta']);
    expect(agy.running()).toEqual([{ sessionId: s.id, keyId: 'key1' }]);
    agy.cancel(s.id);
    expect((await next((f) => f.kind === 'complete')).aborted).toBe(true);
    expect(agy.subscribe(s.id, 0)).toEqual([{ kind: 'chat_subscribed', sessionId: s.id, isProcessing: false, pendingPermissions: [] }]);
    expect(agy.running()).toEqual([]);
    agy.close();
  });

  it('treats a stop agy does not answer as done after the grace period', async () => {
    const { agy, next, logs } = setup({ cancelGraceMs: 200 });
    const s = agy.create('/w');
    send(agy, s.id, 'deaf');
    await next((f) => f.kind === 'stream_delta');
    agy.cancel(s.id);
    expect(agy.isRunning(s.id)).toBe(true);
    expect((await next((f) => f.kind === 'complete')).aborted).toBe(true);
    expect(logs.some((l) => l.includes('按已停止处理'))).toBe(true);
    agy.close();
  });

  it('delivers an interjection into the running turn and ends the turn only when agy is really done', async () => {
    const { agy, next, frames } = setup();
    const s = agy.create('/w');
    send(agy, s.id, 'steerable');
    await next((f) => f.kind === 'stream_delta');
    expect(agy.steer(s.id, 'also say hello', 'cm1')).toBe(true);
    await next((f) => f.kind === 'complete');
    // 前一条 prompt 先结束了，但这一轮直到插话那条做完才结束：只有一个 complete
    expect(frames.filter((f) => f.kind === 'complete')).toHaveLength(1);
    expect(frames.some((f) => f.kind === 'text' && f.content === 'Hello!')).toBe(true);
    const history = (await agy.history(s.id, undefined, 0)).messages;
    expect(history.find((m) => m.id === 'ij-cm1')).toMatchObject({ role: 'user', content: 'also say hello' });
    // 不在运行时插话不了（由调用方改作下一条消息）
    expect(agy.steer(s.id, 'late', 'cm2')).toBe(false);
    agy.close();
  });

  it('survives agy crashing: the turn ends with an error, the next message restarts agy and reloads the conversation', async () => {
    const { agy, fake, next, frames } = setup();
    const s = agy.create('/w');
    send(agy, s.id, 'plain');
    await next((f) => f.kind === 'complete');
    const error = next((f) => f.kind === 'error');
    const done = next((f) => f.kind === 'complete' && f.seq > 2);
    send(agy, s.id, 'crash');
    expect((await error).content).toContain('Antigravity 进程意外退出');
    expect((await done).aborted).toBe(false);
    frames.length = 0;
    send(agy, s.id, 'plain');
    await next((f) => f.kind === 'complete');
    expect(fake.starts).toBe(2);
    const load = fake.calls.find((c) => c.method === 'session/load');
    expect(load?.params).toMatchObject({ sessionId: agy.get(s.id)!.acpId, cwd: '/w' });
    // 加载时 agy 回放的旧内容不会被当成新的输出
    expect(frames.some((f) => f.content === 'old answer')).toBe(false);
    expect((await agy.history(s.id, undefined, 0)).messages.filter((m) => m.kind === 'error')).toHaveLength(1);
    agy.close();
  });

  it('starts a fresh agy conversation when agy no longer has the old one', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cfgw-agy-'));
    const first = setup({ stateDir });
    const s = first.agy.create('/w');
    send(first.agy, s.id, 'plain');
    await first.next((f) => f.kind === 'complete');
    first.agy.close();
    // 换一个"全新的"agy（不认识旧对话）：网关重新读回会话与用量，新建一个 agy 对话接着用
    const second = setup({ stateDir });
    expect(second.agy.get(s.id)!.acpId).toBe('acp-1');
    expect(second.agy.records(['/w'])).toHaveLength(1);
    send(second.agy, s.id, 'plain');
    await second.next((f) => f.kind === 'complete');
    expect(second.fake.calls.map((c) => c.method)).toContain('session/new');
    expect(second.logs.some((l) => l.includes('之前的上下文丢失'))).toBe(true);
    second.agy.close();
  });

  it('renames, archives and searches conversations', async () => {
    const { agy, next } = setup();
    const s = agy.create('/w');
    send(agy, s.id, 'say hello');
    await next((f) => f.kind === 'complete');
    agy.rename(s.id, '我的对话');
    expect(agy.list('/w')[0]!.summary).toBe('我的对话');
    expect(await agy.search(new Set(['/w']), 'hello!')).toEqual([{ projectPath: '/w', sessionId: s.id, snippet: 'Hello!' }]);
    expect(await agy.search(new Set(['/other']), 'hello')).toEqual([]);
    agy.archive(s.id);
    expect(agy.list('/w')).toEqual([]);
    expect(agy.has(s.id)).toBe(true);
    agy.close();
  });

  it('prices agy usage at API list prices: Gemini at Gemini API rates, Claude at Claude API rates', () => {
    const base = { output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, ts: Date.now(), provider: 'agy' as const };
    const M = 1_000_000;
    const cost = (model: string, t: Partial<typeof base> & { input?: number }) => summarize([{ ...base, input: 0, ...t, id: '1', model }], { days: 1, rate: 7, tzOffsetMinutes: -480 });
    expect(cost('claude-opus-5-5', { input: M }).totals.costUsd).toBeCloseTo(4);
    // Gemini 4 Neon：输入 $3、输出（含思考）$15、缓存读取 $0.15 / 百万 token
    expect(cost('gemini-4-neon', { input: M, output: M, cacheRead: M }).totals.costUsd).toBeCloseTo(3 + 15 + 0.15);
    expect(cost('gemini-4-carbon', { input: M, output: M, cacheRead: M }).totals.costUsd).toBeCloseTo(4 + 20 + 0.2);
    expect(cost('gemini-4-hydrogen', { input: M, output: M }).totals.costUsd).toBeCloseTo(1.5 + 7.5);
    expect(cost('gemini-helium', { output: M }).totals.costUsd).toBeCloseTo(7.5);
    // 带思考强度后缀、Orchestrator 按底层模型
    expect(cost('gemini-4-neon-high', { input: M }).totals.costUsd).toBeCloseTo(3);
    expect(cost('gemini-pro-orchestrator', { input: M }).totals.costUsd).toBeCloseTo(4);
    expect(cost('gemini-pro-orchestrator-neon', { input: M }).totals.costUsd).toBeCloseTo(3);
    const unknown = cost('gemini-9-mystery', { input: M });
    expect(unknown.totals.costUsd).toBe(0);
    expect(unknown.unpricedModels).toEqual(['gemini-9-mystery']);
  });

  it('records usage under the model agy actually used when the client did not pick one', async () => {
    const { agy, next } = setup();
    const s = agy.create('/work/p9');
    expect(send(agy, s.id, 'hi', { model: undefined })).toBe(true);
    await next((f) => f.kind === 'complete');
    expect(agy.records(['/work/p9'])).toMatchObject([{ model: 'gemini-4-hydrogen' }]);
    agy.close();
  });
});
