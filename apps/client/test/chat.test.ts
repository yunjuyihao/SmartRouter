import { describe, expect, it } from 'vitest';
import { queueText, addUserMessage, applyFrame, emptyChat, fromHistory, keepPending, mergeInterjections, mergeTail, prependOlder } from '../src/shared/chat';

describe('chat reducer', () => {
  it('streams deltas then settles on the final text', () => {
    let s = addUserMessage(emptyChat(), 'hi', 'm1');
    s = applyFrame(s, { kind: 'cf_dispatched', sessionId: 'x' });
    s = applyFrame(s, { kind: 'stream_delta', content: 'Hel' });
    s = applyFrame(s, { kind: 'stream_delta', content: 'lo' });
    expect(s.streaming).toBe('Hello');
    s = applyFrame(s, { kind: 'text', role: 'assistant', id: 'a_0', content: 'Hello!' });
    expect(s.streaming).toBe('');
    expect(s.items.map((i) => i.type)).toEqual(['user', 'assistant']);
    expect(s.items[0]).toMatchObject({ pending: false });
    s = applyFrame(s, { kind: 'complete' });
    expect(s).toMatchObject({ running: false, needsReload: true });
  });

  it('pairs tool results with their tool call and dedups replayed messages', () => {
    let s = applyFrame(emptyChat(), { kind: 'tool_use', id: 't_0', toolId: 'toolu_1', toolName: 'Bash', toolInput: { command: 'ls' } });
    s = applyFrame(s, { kind: 'tool_use', id: 't_0', toolId: 'toolu_1', toolName: 'Bash', toolInput: { command: 'ls' } });
    s = applyFrame(s, { kind: 'tool_result', toolId: 'toolu_1', content: 'a\nb', isError: false });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ type: 'tool', result: { content: 'a\nb', isError: false } });
  });

  it('tracks permission prompts until resolved, including those restored on subscribe', () => {
    let s = applyFrame(emptyChat(), { kind: 'chat_subscribed', isProcessing: true, pendingPermissions: [{ requestId: 'r1', toolName: 'AskUserQuestion', input: { questions: [] } }] });
    expect(s.permissions).toHaveLength(1);
    s = applyFrame(s, { kind: 'permission_request', requestId: 'r2', toolName: 'Write', input: {} });
    s = applyFrame(s, { kind: 'permission_resolved', requestId: 'r1' });
    expect(s.permissions.map((p) => p.requestId)).toEqual(['r2']);
  });

  it('asks for a history reload when the run finished while disconnected', () => {
    let s = applyFrame(emptyChat(), { kind: 'cf_dispatched' });
    s = applyFrame(s, { kind: 'chat_subscribed', isProcessing: false, pendingPermissions: [] });
    expect(s.needsReload).toBe(true);
  });

  it('does not treat the re-subscribe sent along with a new message as "the run already finished"', () => {
    let s = addUserMessage(emptyChat(), '你好', 'm1');
    s = applyFrame(s, { kind: 'chat_subscribed', isProcessing: false, pendingPermissions: [] });
    expect(s).toMatchObject({ running: true, needsReload: false });
    expect(s.items[0]).toMatchObject({ pending: true });
  });

  it('shows a sent message once after a history reload: drops the local copy when the server record has it', () => {
    const local = addUserMessage(addUserMessage(emptyChat(), '继续', 'm1'), '第二条', 'm2', undefined, false).items;
    const withInterject = addUserMessage({ ...emptyChat(), items: local }, '顺便看看', 'ij', undefined, true).items;
    // 服务器记录：旧的"继续"（不是这次新出现的）和这次新出现的"继续"（后面附了说明）
    const history = fromHistory([
      { id: 'old', kind: 'text', role: 'user', content: '继续' },
      { id: 'a1', kind: 'text', role: 'assistant', content: '好' },
      { id: 'new', kind: 'text', role: 'user', content: '继续\n\n本机是 PC（Windows）……' },
    ]);
    const kept = keepPending(withInterject, history, new Set(['a1', 'new']));
    expect(kept.map((i) => i.id)).toEqual(['m2', 'ij']);
    // 只有旧记录里有同样的话：不算已送到
    expect(keepPending(local, history, new Set(['a1'])).map((i) => i.id)).toEqual(['m1', 'm2']);
  });

  it('removes a message the gateway refused (it goes back to the input box) instead of leaving a sent-looking bubble', () => {
    let s = addUserMessage(emptyChat(), '换个方向', 'sn1');
    s = applyFrame(s, { kind: 'protocol_error', code: 'STOP_FAILED', error: '没能停下', sessionId: 'x', clientMessageId: 'sn1' });
    expect(s.items.some((i) => i.type === 'user')).toBe(false);
    expect(s.items.some((i) => i.type === 'notice')).toBe(true);
  });

  it('reloads history when the conversation changed elsewhere while idle, but not mid-run', () => {
    expect(applyFrame(emptyChat(), { kind: 'session_upserted' }).needsReload).toBe(true);
    const running = applyFrame(emptyChat(), { kind: 'cf_dispatched' });
    expect(applyFrame(running, { kind: 'session_upserted' }).needsReload).toBe(false);
  });

  it('drops a background task that was already gone when stopped, without an error or touching the running turn', () => {
    let s = applyFrame(emptyChat(), { kind: 'cf_dispatched' });
    s = applyFrame(s, { kind: 'task_status', event: 'started', taskId: 't1', description: 'sleep 100' });
    s = applyFrame(s, { kind: 'task_status', event: 'started', taskId: 't2', description: 'npm test' });
    s = applyFrame(s, { kind: 'protocol_error', code: 'NO_SUCH_TASK', taskId: 't1', error: 'no such task' });
    expect(s.background.map((t) => t.taskId)).toEqual(['t2']);
    expect(s.running).toBe(true);
    expect(s.items.some((i) => i.type === 'notice')).toBe(false);
  });

  it('shows queue position and clears it on dispatch', () => {
    let s = applyFrame(emptyChat(), { kind: 'cf_queued', position: 2 });
    expect(s.queuePosition).toBe(2);
    expect(queueText(s)).toBe('排队第 2 位，轮到后自动开始'); // 旧网关不说原因
    s = applyFrame(s, { kind: 'cf_queued', position: 1, reason: 'memory', provider: 'claude', active: 2, max: 4 });
    expect(queueText(s)).toContain('内存紧张');
    s = applyFrame(s, { kind: 'cf_queued', position: 3, reason: 'server', provider: 'codex', active: 4, max: 4 });
    expect(queueText(s)).toBe('服务器 Codex 已满（4/4），排队第 3 位，轮到后自动开始');
    s = applyFrame(s, { kind: 'cf_queued', position: 1, reason: 'key', provider: 'agy', active: 1, max: 1 });
    expect(queueText(s)).toContain('你已有 1 个 Antigravity 对话在运行');
    s = applyFrame(s, { kind: 'cf_dispatched' });
    expect(s.queuePosition).toBeNull();
  });

  it('restores the queued message bubble once and removes it when the queue is canceled', () => {
    const frame = { kind: 'cf_queued', position: 1, clientMessageId: 'q', content: '你好', attachments: [{ kind: 'image', name: 'a.png', path: '/x/a.png' }] };
    // 切回来：对话是空的，由网关带来
    let s = applyFrame(emptyChat(), frame);
    s = applyFrame(s, { ...frame, position: 2 });
    expect(s.items).toMatchObject([{ type: 'user', text: '你好', pending: true, attachments: [{ kind: 'image', path: '/x/a.png' }] }]);
    expect(s.running).toBe(false);
    expect(addUserMessage(s, '你好', 'q').items).toHaveLength(1);
    expect(applyFrame(s, { kind: 'cf_canceled', clientMessageId: 'q', restore: false })).toMatchObject({ items: [], queuePosition: null });
    // 断线期间已经开始：去掉排队提示并重读记录；本来就没在排的不受影响
    expect(applyFrame(s, { kind: 'cf_not_queued' })).toMatchObject({ queuePosition: null, needsReload: true });
    const idle = addUserMessage(emptyChat(), 'hi', 'n');
    expect(applyFrame(idle, { kind: 'cf_not_queued' })).toEqual(idle);
    // 插话改作下一条消息：认领已有的气泡，不重复
    expect(applyFrame(idle, { kind: 'cf_queued', position: 1, clientMessageId: 'other', content: 'hi' }).items).toHaveLength(1);
  });

  it('maps history with embedded tool results', () => {
    const items = fromHistory([
      { kind: 'text', role: 'user', id: 'u', content: 'run it' },
      { kind: 'tool_use', id: 't', toolId: 'x', toolName: 'Bash', toolInput: { command: 'pwd' }, toolResult: { content: '/home', isError: false } },
      { kind: 'text', role: 'assistant', id: 'a', content: 'done' },
    ]);
    expect(items.map((i) => i.type)).toEqual(['user', 'tool', 'assistant']);
    expect(items[1]).toMatchObject({ result: { content: '/home' } });
  });

  it('keeps image thumbnails from history: inline data, or the server path to fetch', () => {
    const [claude, codex] = fromHistory([
      { kind: 'text', role: 'user', id: 'c', content: 'look', images: [{ data: 'data:image/png;base64,QUJD' }], files: [{ path: '/home/u/.cloudcli/assets/1-a.pdf', name: 'a.pdf' }] },
      { kind: 'text', role: 'user', id: 'x', content: 'look', images: [{ path: '/home/u/.cloudcli/assets/2-shot.png' }, { data: 'not-an-image' }] },
    ]);
    expect(claude).toMatchObject({ attachments: [{ name: '图片', kind: 'image', preview: 'data:image/png;base64,QUJD' }, { name: 'a.pdf', kind: 'file' }] });
    // 不是图片的 data 不当缩略图，只剩图标
    expect(codex).toEqual(expect.objectContaining({ attachments: [{ name: '2-shot.png', kind: 'image', path: '/home/u/.cloudcli/assets/2-shot.png' }, { name: '图片', kind: 'image' }] }));
  });

  it('shows compaction as its own row, replacing the running indicator', () => {
    let s = addUserMessage(emptyChat(), '/compact', 'm1');
    s = applyFrame(s, { kind: 'text', role: 'assistant', id: 'st_compact', content: 'Compacting conversation…', compact: { phase: 'running' } });
    expect(s.items.map((i) => i.type)).toEqual(['user', 'compact']);
    s = applyFrame(s, { kind: 'text', role: 'assistant', id: 'b_compact', content: 'Compacted manual', compact: { phase: 'done', trigger: 'manual', preTokens: 120000, postTokens: 8000 } });
    expect(s.items.filter((i) => i.type === 'compact')).toEqual([expect.objectContaining({ phase: 'done', trigger: 'manual', preTokens: 120000, postTokens: 8000 })]);
    const items = fromHistory([
      { kind: 'text', role: 'user', id: 'u', content: 'hi' },
      { kind: 'text', role: 'assistant', id: 'c', content: 'Compacted auto', compact: { phase: 'done', trigger: 'auto' } },
      { kind: 'text', role: 'assistant', id: 's', content: 'This session is being continued…', isCompactSummary: true },
      { kind: 'text', role: 'assistant', id: 'a', content: 'ok' },
    ]);
    expect(items.map((i) => i.type)).toEqual(['user', 'compact', 'summary', 'assistant']);
  });

  it('tracks interjections: pending, delivered, fallback, and keeps them out of echo matching', () => {
    let s = addUserMessage(emptyChat(), '开始', 'm1');
    s = applyFrame(s, { kind: 'text', role: 'user', content: '开始' });
    s = addUserMessage(s, '补充一', 'ij1', undefined, true);
    s = addUserMessage(s, '补充二', 'ij2', undefined, true);
    expect(s.running).toBe(true);
    // 普通消息的回显不能误把插话当成"已发出"
    s = applyFrame(s, { kind: 'text', role: 'user', content: '别的' });
    expect(s.items.filter((i) => i.type === 'user' && i.pending).map((i) => i.id)).toEqual(['ij1', 'ij2']);
    s = applyFrame(s, { kind: 'cf_interject_delivered', clientMessageIds: ['ij1'] });
    expect(s.items.find((i) => i.id === 'ij1')).toMatchObject({ interject: true, pending: false });
    // 没赶上这一轮：改作普通消息，回显后去掉"发送中"
    s = applyFrame(s, { kind: 'cf_interject_fallback', clientMessageIds: ['ij2'] });
    expect(s.items.find((i) => i.id === 'ij2')).toMatchObject({ interject: false, pending: true });
    s = applyFrame(s, { kind: 'text', role: 'user', content: '补充二' });
    expect(s.items.find((i) => i.id === 'ij2')).toMatchObject({ pending: false });
    // 停止失败会提示
    s = applyFrame(s, { kind: 'cf_stop_status', state: 'failed', error: '没停下来' });
    expect(s.items[s.items.length - 1]).toMatchObject({ type: 'notice', level: 'error' });
  });

  it('shows what another device sent right away, once, and takes it back when it was refused', () => {
    const sent = { kind: 'cf_user_message', clientMessageId: 'p1', content: '手机发的', attachments: [{ path: '/assets/1.png', name: '1.png', kind: 'image' }] };
    let s = applyFrame(applyFrame(emptyChat(), sent), sent);
    expect(s.running).toBe(true);
    expect(s.items).toMatchObject([{ type: 'user', text: '手机发的', attachments: [{ name: '1.png' }] }]);
    // 重读历史后只留服务器记录里的那条
    const history = fromHistory([{ kind: 'text', role: 'user', id: 'h1', content: '手机发的' }]);
    expect(keepPending(s.items, history, new Set(['h1']))).toEqual([]);
    s = applyFrame(s, { kind: 'cf_user_message', clientMessageId: 'p1', refused: true });
    expect(s.items).toEqual([]);
    // 排队的消息已经显示过：轮到它时不再多一条
    s = applyFrame(emptyChat(), { kind: 'cf_queued', position: 1, clientMessageId: 'p2', content: '排队的' });
    s = applyFrame(s, { kind: 'cf_user_message', clientMessageId: 'p2', content: '排队的' });
    expect(s).toMatchObject({ queuePosition: null, running: true });
    expect(s.items).toHaveLength(1);
  });

  it('shows interjections delivered from another device, without repeating its own', () => {
    let s = addUserMessage(emptyChat(), '我的', 'c1', undefined, true);
    const f = { kind: 'cf_interject_delivered', clientMessageIds: ['c1', 'c2'], items: [{ id: 'a', clientMessageId: 'c1', text: '我的' }, { id: 'b', clientMessageId: 'c2', text: '手机的' }] };
    s = applyFrame(applyFrame(s, f), f);
    expect(s.items.map((i) => i.id)).toEqual(['c1', 'ij-b']);
    expect(s.items.every((i) => i.type === 'user' && !i.pending)).toBe(true);
  });

  it('merges delivered interjections back into history by time', () => {
    const items = mergeInterjections(
      fromHistory([
        { kind: 'text', role: 'user', id: 'u', content: 'a', timestamp: '2026-11-29T10:00:00Z' },
        { kind: 'text', role: 'assistant', id: 'x', content: 'b', timestamp: '2026-11-29T10:05:00Z' },
      ]),
      [{ id: '1', text: '插话', deliveredAt: Date.parse('2026-11-29T10:03:00Z') }],
    );
    expect(items.map((i) => i.id)).toEqual(['u', 'ij-1', 'x']);
  });

  it('pages history: merges the newest page, resets on a gap, prepends older pages without duplicates', () => {
    const m = (...ids: string[]) => ids.map((id) => ({ id, kind: 'text', role: 'assistant', content: id }));
    // 一轮结束：最新一页从已加载的 c 开始，接上
    expect(mergeTail(m('a', 'b', 'c'), m('c', 'd', 'e'))).toEqual({ raw: m('a', 'b', 'c', 'd', 'e'), reset: false });
    // 这一轮产生的记录超过一页：接不上，只保留最新一页
    expect(mergeTail(m('a', 'b'), m('x', 'y'))).toEqual({ raw: m('x', 'y'), reset: true });
    expect(mergeTail([], m('a'))).toEqual({ raw: m('a'), reset: true });
    // 往前加载：与已加载部分重叠的去重
    expect(prependOlder(m('c', 'd'), m('a', 'b', 'c')).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('tracks background tasks that keep running after the turn ends', () => {
    let s = applyFrame(emptyChat(), { kind: 'task_status', event: 'started', taskId: 't1', taskType: 'local_bash', description: 'npm test' });
    s = applyFrame(s, { kind: 'task_status', event: 'started', taskId: 't2', description: '子代理' });
    s = applyFrame(s, { kind: 'complete' });
    expect(s.running).toBe(false);
    expect(s.background.map((t) => t.taskId)).toEqual(['t1', 't2']);
    s = applyFrame(s, { kind: 'task_status', event: 'progress', taskId: 't2', description: '正在检查' });
    expect(s.background[1]).toMatchObject({ taskId: 't2', description: '正在检查' });
    s = applyFrame(s, { kind: 'task_status', event: 'notification', taskId: 't1', status: 'completed' });
    s = applyFrame(s, { kind: 'task_status', event: 'updated', taskId: 't2', status: 'running' });
    expect(s.background.map((t) => t.taskId)).toEqual(['t2']);
    s = applyFrame(s, { kind: 'complete', aborted: true });
    expect(s.background).toEqual([]);
  });
});
