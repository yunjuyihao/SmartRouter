/**
 * 超大 Claude 对话由网关自己读：结果要和 CloudCLI 一模一样。
 * fixtures/bighistory.golden.json 是 CloudCLI 1.37.7 的 ClaudeSessionsProvider.fetchHistory 读同一份记录的结果
 * （去掉客户端用不到的 subagentTools、subagent、workflow、toolUseResult）。
 */
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BigHistory } from '../src/bighistory.js';

const fixture = (name: string) => readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const golden = JSON.parse(fixture('bighistory.golden.json')) as { messages: Array<{ id: string }>; tokenUsage: Record<string, unknown> };
const ids = { sessionId: 'app', providerSessionId: '11111111-2222-4333-8444-555555555555' };
const total = () => Number(golden.tokenUsage.total);
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const copy = (content = fixture('bighistory.jsonl')) => {
  const file = join(mkdtempSync(join(tmpdir(), 'cf-big-')), ids.providerSessionId + '.jsonl');
  writeFileSync(file, content);
  return file;
};
const said = (uuid: string, content: string) => JSON.stringify({ type: 'assistant', uuid, sessionId: ids.providerSessionId, timestamp: '2026-02-01T00:00:00.000Z', message: { role: 'assistant', content } });

describe('BigHistory', () => {
  it('returns exactly what CloudCLI returns: edits, images, files, background tasks, checklists, questions, compaction', async () => {
    const page = await new BigHistory().page(copy(), ids, 500, 0, total);
    expect(plain(page.messages)).toEqual(golden.messages);
    expect(page.tokenUsage).toEqual(golden.tokenUsage);
    expect(page).toMatchObject({ hasMore: false, total: golden.messages.length });
  });

  it('pages backwards from the end without reading the whole file first', async () => {
    const filler = Array.from({ length: 400 }, (_, i) => said('old' + i, '早' + i).replace('2026-02', '2025-02')).join('\n') + '\n';
    const file = copy(filler + fixture('bighistory.jsonl'));
    const history = new BigHistory({ stepBytes: 1000 });
    const seen: unknown[] = [];
    for (let offset = 0; ; offset += 7) {
      const page = await history.page(file, ids, 7, offset, total);
      seen.unshift(...page.messages);
      if (offset === 0) {
        expect(page.hasMore).toBe(true);
        expect(page.total).toBe(7); // 没读完，不报总数
      }
      if (!page.hasMore) break;
    }
    expect(seen).toHaveLength(400 + golden.messages.length);
    expect(plain(seen.slice(400))).toEqual(golden.messages);
    expect(seen[0]).toMatchObject({ id: 'old0', content: '早0' });
  });

  it('picks up appended lines, and waits for a line that is still being written', async () => {
    const file = copy();
    const history = new BigHistory({ stepBytes: 2000 });
    const last = async () => (await history.page(file, ids, 1, 0, total)).messages[0];
    expect(await last()).toMatchObject({ id: golden.messages.at(-1)!.id });
    const line = said('new1', '新的回答');
    appendFileSync(file, line.slice(0, 60));
    expect(await last()).toMatchObject({ id: golden.messages.at(-1)!.id });
    appendFileSync(file, line.slice(60) + '\n');
    expect(await last()).toMatchObject({ id: 'new1', content: '新的回答' });
    // 文件被换成别的内容：不沿用读过的部分
    writeFileSync(file, Array.from({ length: 900 }, (_, i) => said('z' + i, '重写' + i)).join('\n') + '\n');
    expect(await last()).toMatchObject({ id: 'z899', content: '重写899' });
    // 第一次打开时最后一行正好没写完
    appendFileSync(file, said('half', '半行').slice(0, 50));
    expect((await new BigHistory({ stepBytes: 10 }).page(file, ids, 1, 0, total)).messages[0]).toMatchObject({ id: 'z899' });
  });

  it('reads two devices opening the same conversation at once correctly', async () => {
    const file = copy();
    const history = new BigHistory({ stepBytes: 500 });
    const [a, b] = await Promise.all([history.page(file, ids, 5, 0, total), history.page(file, ids, 5, 5, total)]);
    expect(plain([...b.messages, ...a.messages])).toEqual(golden.messages.slice(-10));
  });

  it('hides a background report whose launch is further back than what has been read', async () => {
    const note = JSON.stringify({ type: 'user', uuid: 'note', sessionId: ids.providerSessionId, timestamp: '2026-02-01T00:00:00.000Z', message: { role: 'user', content: '<task-notification><tool-use-id>far</tool-use-id><status>completed</status><result>r</result></task-notification>' } });
    const lines = Array.from({ length: 200 }, (_, i) => said('m' + i, '第' + i));
    const file = copy([...lines, note, said('end', '完')].join('\n') + '\n');
    const page = await new BigHistory({ stepBytes: 500 }).page(file, ids, 5, 0, total);
    expect(page.messages.map((m) => m.id)).toEqual(['m196', 'm197', 'm198', 'm199', 'end']);
  });

  it('fails when the file is gone, and recovers once it is back', async () => {
    const history = new BigHistory();
    const file = copy();
    await expect(history.page(file + '.missing', ids, 5, 0, total)).rejects.toThrow();
    expect((await history.page(file, ids, 5, 0, total)).messages).toHaveLength(5);
  });
});
