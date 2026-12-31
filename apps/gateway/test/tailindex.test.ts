import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyClaudeDefaults } from '../src/claudedefaults.js';
import { CodexUsageIndex, UsageIndex, encodeProjectDir } from '../src/usage.js';

const NOW = new Date().toISOString();
const msg = (id: string, output = 1, extra: Record<string, unknown> = {}, ts = NOW) =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'claude-opus-5-6', usage: { input_tokens: 10, output_tokens: output } }, ...extra }) + '\n';
const noise = (text: string) => JSON.stringify({ type: 'user', cwd: '/w/p', message: { role: 'user', content: text } }) + '\n';

function setup(project = '/w/p') {
  const base = mkdtempSync(join(tmpdir(), 'cftail-'));
  const root = join(base, 'projects');
  const dir = join(root, encodeProjectDir(project));
  mkdirSync(dir, { recursive: true });
  const store = join(base, 'state', 'usage', 'claude.jsonl');
  const logs: string[] = [];
  return { root, dir, file: join(dir, 's.jsonl'), store, logs, open: () => new UsageIndex(root, store, (m) => logs.push(m)) };
}
const ids = (index: UsageIndex | CodexUsageIndex, path = '/w/p') => index.records([path]).map((r) => r.id).sort();
/** 像 Claude Code 裁剪那样换成新文件（Windows 上不能直接覆盖打开着的文件，先挪开） */
const replace = (file: string, content: string) => {
  writeFileSync(file + '.tmp', content);
  renameSync(file, file + '.old');
  renameSync(file + '.tmp', file);
  rmSync(file + '.old', { force: true });
};

describe('persisted usage', () => {
  it('continues from where it stopped after a restart, without rereading, and keeps usage of deleted conversations', async () => {
    const t = setup();
    writeFileSync(t.file, noise('你好') + msg('m1') + msg('m2'));
    const gone = join(t.dir, 'gone.jsonl');
    writeFileSync(gone, msg('g1'));
    const first = t.open();
    expect(first.ready).toBe(false);
    await first.refresh();
    expect(first.ready).toBe(true);
    expect(ids(first)).toEqual(['g1', 'm1', 'm2']);
    await first.stop();

    rmSync(gone);
    // 已经统计过的部分换成同样长的别的内容（保持最后 64 字节）：重读的话 m1 会变成 x1
    const text = readFileSync(t.file, 'utf8');
    writeFileSync(t.file, text.replace('"m1"', '"x1"') + msg('m3'));
    const second = t.open();
    await second.refresh();
    expect(second.ready).toBe(true);
    expect(ids(second)).toEqual(['g1', 'm1', 'm2', 'm3']);
    await second.stop();
    expect(t.logs).toEqual([]);
  });

  it('loses nothing when Claude Code trims the conversation, even lines written right before the trim', async () => {
    const t = setup();
    writeFileSync(t.file, noise('a') + msg('m1'));
    const index = t.open();
    await index.refresh();
    appendFileSync(t.file, msg('late', 7));
    // 新文件只剩压缩之后的内容，也可能比原来还长
    replace(t.file, noise('summary') + msg('after', 9) + noise('x'.repeat(5000)));
    await index.refresh();
    expect(ids(index)).toEqual(['after', 'late', 'm1']);
    appendFileSync(t.file, msg('next'));
    await index.refresh();
    expect(ids(index)).toEqual(['after', 'late', 'm1', 'next']);
    await index.stop();
    const again = t.open();
    await again.refresh();
    expect(ids(again)).toEqual(['after', 'late', 'm1', 'next']);
    expect(again.records(['/w/p']).find((r) => r.id === 'late')).toMatchObject({ output: 7, model: 'claude-opus-5-6' });
    await again.stop();
  });

  it('starts over when a conversation was trimmed while the gateway was down', async () => {
    const t = setup();
    writeFileSync(t.file, msg('m1') + msg('m2'));
    const index = t.open();
    await index.refresh();
    await index.stop();
    replace(t.file, noise('summary'.repeat(200)) + msg('m2', 5) + msg('m9'));
    const again = t.open();
    await again.refresh();
    expect(ids(again)).toEqual(['m1', 'm2', 'm9']);
    expect(again.records(['/w/p']).find((r) => r.id === 'm2')!.output).toBe(5);
    await again.stop();
  });

  it('survives a half-written line in its own log', async () => {
    const t = setup();
    writeFileSync(t.file, msg('m1'));
    const index = t.open();
    await index.refresh();
    appendFileSync(t.file, msg('m2'));
    await index.refresh();
    await index.stop();
    const log = readFileSync(t.store, 'utf8');
    writeFileSync(t.store, log.slice(0, -20));
    const again = t.open();
    await again.refresh();
    expect(ids(again)).toEqual(['m1', 'm2']);
    appendFileSync(t.file, msg('m3'));
    await again.refresh();
    await again.stop();
    const third = t.open();
    rmSync(t.file);
    await third.refresh();
    expect(ids(third)).toEqual(['m1', 'm2', 'm3']);
    await third.stop();
  });

  it('keeps its log small and drops records older than the longest period shown', async () => {
    const t = setup();
    const old = new Date(Date.now() - 120 * 86_400_000).toISOString();
    writeFileSync(t.file, msg('old', 1, {}, old) + Array.from({ length: 12_000 }, (_, i) => msg('m' + i)).join(''));
    const index = t.open();
    await index.refresh();
    const once = statSync(t.store).size;
    // 每次都换掉整个文件：同样的记录反复重读、反复存盘
    for (let i = 0; i < 6; i++) {
      replace(t.file, noise('v' + i) + Array.from({ length: 12_000 }, (_, k) => msg('m' + k, i + 2)).join(''));
      await index.refresh();
    }
    expect(statSync(t.store).size).toBeLessThan(once * 5);
    await index.stop();
    const again = t.open();
    await again.refresh();
    const records = again.records(['/w/p']);
    expect(records).toHaveLength(12_000);
    expect(records.every((r) => r.output === 7)).toBe(true);
    expect(existsSync(t.store + '.tmp')).toBe(false);
    await again.stop();
  }, 60_000);

  it('reads multi-byte text, very long lines and unfinished lines correctly across read blocks', async () => {
    const t = setup('/w/论文');
    const wide = '图'.repeat(700_001);
    const half = msg('m3');
    writeFileSync(t.file, JSON.stringify({ type: 'user', cwd: '/w/论文', message: { content: 'a' + wide } }) + '\n' + msg('m1', 3, { note: wide }) + msg('m2') + half.slice(0, 40));
    const index = t.open();
    await index.refresh();
    expect(ids(index, '/w/论文')).toEqual(['m1', 'm2']);
    appendFileSync(t.file, half.slice(40));
    await index.refresh();
    expect(ids(index, '/w/论文')).toEqual(['m1', 'm2', 'm3']);
    await index.stop();
  });

  it('finds projects whose folder name Claude Code shortened', async () => {
    const project = '/home/u/' + 'very-long-name/'.repeat(16) + 'end';
    const t = setup();
    const dir = join(t.root, encodeProjectDir(project).slice(0, 200) + '-kl3mkv');
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.jsonl'), JSON.stringify({ type: 'user', cwd: project }) + '\n' + msg('long'));
    writeFileSync(join(dir, 'b.jsonl'), JSON.stringify({ type: 'user', cwd: project + '2' }) + '\n' + msg('other'));
    const index = t.open();
    await index.refresh();
    expect(ids(index, project)).toEqual(['long']);
    await index.stop();
  });

  it('keeps answering while the first pass over large files is running, and says how far it is', async () => {
    const t = setup();
    // 200 MB 旧对话 + 一个刚用过的小对话
    const block = noise('y'.repeat(100_000)).repeat(100) + msg('big');
    const big = join(t.dir, 'big.jsonl');
    for (let i = 0; i < 20; i++) appendFileSync(big, block.replace('"big"', `"big${i}"`));
    utimesSync(big, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    writeFileSync(t.file, msg('today'));
    const index = t.open();
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    // 没读完也先返回；最近的对话最先读到，这时大文件还没读完
    while (!ids(index).includes('today')) await index.refresh(5);
    expect(index.ready).toBe(false);
    expect(index.progress).toBeGreaterThanOrEqual(0);
    await index.refresh();
    clearInterval(beat);
    expect(index.ready).toBe(true);
    expect(index.progress).toBeUndefined();
    expect(ids(index)).toHaveLength(21);
    expect(longest).toBeLessThan(500);
    await index.stop();
    // 重启后不用再读这 200 MB
    const again = t.open();
    const started = performance.now();
    await again.refresh();
    expect(performance.now() - started).toBeLessThan(500);
    expect(ids(again)).toHaveLength(21);
    await again.stop();
  }, 60_000);

  it('restores Codex conversations with their provider, model and context', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cftail-'));
    const file = join(base, 'sessions', '2026', '12', '26', 'rollout-2026-12-26T10-00-00-thread-0001.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const ev = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: NOW, type, payload }) + '\n';
    const usage = (n: number) => ({ input_tokens: n, cached_input_tokens: 0, output_tokens: 1, total_tokens: n + 1 });
    const count = (n: number) => ev('event_msg', { type: 'token_count', info: { total_token_usage: usage(n), last_token_usage: usage(100), model_context_window: 1000 } });
    writeFileSync(file, ev('session_meta', { id: 'thread-0001', cwd: '/w/p' }) + ev('turn_context', { model: 'gpt-6-sol' }) + count(100));
    const store = join(base, 'state', 'codex.jsonl');
    const first = new CodexUsageIndex(join(base, 'sessions'), store);
    await first.refresh();
    await first.stop();
    appendFileSync(file, count(100) + count(200));
    const again = new CodexUsageIndex(join(base, 'sessions'), store);
    await again.refresh();
    const records = again.records(['/w/p']);
    expect(records).toHaveLength(2);
    for (const r of records) expect(r).toMatchObject({ provider: 'codex', model: 'gpt-6-sol', input: 100 });
    expect(await again.context('thread-0001')).toEqual({ used: 101, total: 1000 });
    // 换到新版 Codex 后改用逐次记录
    appendFileSync(file, ev('token_usage_record', { response_id: 'r1', usage: usage(300) }));
    await again.refresh();
    expect(ids(again)).toEqual(['codex:r1']);
    await again.stop();
  });
});

describe('Claude defaults', () => {
  it('fills in only what is missing and leaves a broken file alone', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cfdef-')), '.claude', 'settings.json');
    expect(applyClaudeDefaults(path)).toEqual(['autoCompactWindow', 'promptCacheTtl']);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ autoCompactWindow: 300_000, promptCacheTtl: '5m' });
    writeFileSync(path, JSON.stringify({ autoCompactWindow: 500_000, hooks: { a: 1 } }));
    expect(applyClaudeDefaults(path)).toEqual(['promptCacheTtl']);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ autoCompactWindow: 500_000, hooks: { a: 1 }, promptCacheTtl: '5m' });
    expect(applyClaudeDefaults(path)).toEqual([]);
    writeFileSync(path, '{oops');
    expect(() => applyClaudeDefaults(path)).toThrow();
    expect(readFileSync(path, 'utf8')).toBe('{oops');
  });
});
