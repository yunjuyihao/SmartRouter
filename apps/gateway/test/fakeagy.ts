/**
 * 进程内的假 agy（ACP 服务端），按 agy 1.6.1 实测的消息格式应答。按提示词决定这一轮怎么走：
 * - 含 hello：思考 → 回复 → 一次命令调用 → 再回复，带用量与自动标题；
 * - 含 hold：一直不结束，收到 session/cancel 才以 cancelled 结束；
 * - 含 deaf：一直不结束，也不理会 session/cancel；
 * - 含 steerable：一直不结束，直到同一会话又来一条 prompt（插话）：前一条立即以 end_turn 结束，由后一条接着做完；
 * - 含 crash：进程直接退出；
 * - /compact：和真的一样不回文字，只报一次总结调用的用量（used 是这次调用的量，不是压缩后的上下文）；
 * - 含 big / shrink：上下文占用报 200000 / 12600（后者相当于这一轮里自动压缩了）；
 * - 其他：回复"ok"。
 */
import type { AcpLauncher } from '../src/agy.js';

type Msg = { jsonrpc?: string; id?: number; method?: string; params?: Record<string, any>; result?: unknown; error?: unknown };

export interface FakeAgy {
  launcher: AcpLauncher;
  /** 收到的全部请求与通知 */
  calls: Msg[];
  /** 启动过几次 */
  starts: number;
  /** 当前有几个进程活着 */
  alive(): number;
}

export function fakeAgy(): FakeAgy {
  const fake: FakeAgy = { launcher: undefined as unknown as AcpLauncher, calls: [], starts: 0, alive: () => alive };
  let alive = 0;
  let nextSession = 0;
  const known = new Set<string>();
  fake.launcher = (h) => {
    fake.starts++;
    alive++;
    let dead = false;
    /** 会话 → 还没结束的 prompt 的请求 ID 与类型 */
    const held = new Map<string, Array<{ id: number; kind: string }>>();
    const out = (m: Msg) => {
      if (!dead) setImmediate(() => !dead && h.line(JSON.stringify({ jsonrpc: '2.0', ...m })));
    };
    const update = (sessionId: string, update: Record<string, unknown>) => out({ method: 'session/update', params: { sessionId, update } });
    const die = (reason: string) => {
      if (dead) return;
      dead = true;
      alive--;
      setImmediate(() => h.exit(reason));
    };
    const turn = (id: number, sessionId: string, text: string) => {
      if (text.includes('crash')) return die('agy 进程已退出（SIGSEGV）');
      for (const kind of ['hold', 'deaf', 'steerable']) {
        if (text.includes(kind)) {
          const list = held.get(sessionId) ?? [];
          held.set(sessionId, list);
          list.push({ id, kind });
          update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' }, messageId: 'step-1' });
          return;
        }
      }
      // 插话：前面挂着的 steerable 立即结束，这一条接着做完
      const waiting = held.get(sessionId)?.filter((p) => p.kind === 'steerable') ?? [];
      for (const p of waiting) out({ id: p.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 11 } } });
      if (waiting.length) held.set(sessionId, held.get(sessionId)!.filter((p) => p.kind !== 'steerable'));
      if (text.trim() === '/compact') {
        update(sessionId, { sessionUpdate: 'usage_update', used: 14758, size: 1048576 });
        out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 3769, outputTokens: 531, cachedReadTokens: 10458, cachedWriteTokens: 0, thoughtTokens: 37, totalTokens: 14758 } } });
        return;
      }
      for (const [word, used] of [['big', 200_000], ['shrink', 12_600]] as const) {
        if (text.includes(word)) update(sessionId, { sessionUpdate: 'usage_update', used, size: 1048576 });
      }
      if (text.includes('hello')) {
        update(sessionId, { sessionUpdate: 'session_info_update', title: 'Say Hello' });
        update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking ' }, messageId: 'step-1' });
        update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hard.' }, messageId: 'step-1' });
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' }, messageId: 'step-2' });
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo!' }, messageId: 'step-2' });
        update(sessionId, { sessionUpdate: 'usage_update', used: 1200, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 100 } } } });
        const call = { toolCallId: 'call_1', name: 'run_command', args: { CommandLine: 'ls', WaitMsBeforeAsync: 5000 }, rawInput: { CommandLine: 'ls', WaitMsBeforeAsync: 5000 }, kind: 'execute', title: 'ls' };
        update(sessionId, { sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
        update(sessionId, { sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: { output: 'a.txt\n', exit_code: 0 } });
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' }, messageId: 'step-4' });
        update(sessionId, { sessionUpdate: 'usage_update', used: 1500, size: 1048576 });
        out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 170 } } });
        return;
      }
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' }, messageId: 'step-1' });
      out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 2 } } });
    };
    return {
      send(line) {
        if (dead) return;
        const m = JSON.parse(line) as Msg;
        fake.calls.push(m);
        const p = m.params ?? {};
        switch (m.method) {
          case 'initialize':
            return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          case 'session/new': {
            const sessionId = `acp-${++nextSession}`;
            known.add(sessionId);
            // 和真的 agy 一样报当前设定（没指定模型时用量按它记）
            return out({ id: m.id, result: { sessionId, configOptions: [{ id: 'model', currentValue: 'gemini-4-hydrogen' }, { id: 'thought_level', currentValue: 'high' }] } });
          }
          case 'session/load':
            if (!known.has(p.sessionId)) return out({ id: m.id, error: { code: -32002, message: 'session not found' } });
            // agy 加载时会回放整段历史：网关不能把它当成新的输出
            update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
            update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' }, messageId: 'step-1' });
            return out({ id: m.id, result: {} });
          case 'session/set_config_option':
            return out({ id: m.id, result: { configOptions: [] } });
          case 'session/prompt':
            return turn(m.id!, p.sessionId, (p.prompt as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join(' '));
          case 'session/cancel': {
            const list = held.get(p.sessionId) ?? [];
            for (const x of list.filter((x) => x.kind !== 'deaf')) out({ id: x.id, result: { stopReason: 'cancelled' } });
            held.set(p.sessionId, list.filter((x) => x.kind === 'deaf'));
            return;
          }
          default:
            if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'not found' } });
        }
      },
      close() {
        die('agy 进程已关闭');
      },
    };
  };
  return fake;
}

/** `agy models` 与 `agy usage` 的实测输出 */
export const AGY_MODELS = `Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`;
export const AGY_USAGE = `Gemini Models\tWeekly Limit Remaining\t62%\t2026-12-22T10:09:44Z
Gemini Models\tFive Hour Limit Remaining\t99%\t2026-12-19T07:36:43Z
Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-25T05:38:50Z
Claude and GPT models\tFive Hour Limit Remaining\t100%
`;
export const agyCli = async (args: string[]) => (args[0] === 'models' ? AGY_MODELS : args[0] === 'usage' ? AGY_USAGE : '');
