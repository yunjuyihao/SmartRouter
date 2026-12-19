/**
 * 对真实网关的联调（需要环境变量 CF_TICKET_FILE 指向一把测试 Key）。
 * 验证：固定证书连接、项目列表、发送与流式接收、强制断线后自动重连并补齐结果、发件箱清空。
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GatewayClient } from '../src/main/gateway';
import { parseTicket } from '../src/main/ticket';
import type { Frame, Project } from '../src/shared/types';

const file = process.env.CF_TICKET_FILE;
const enabled = Boolean(file && existsSync(file));

describe.skipIf(!enabled)('live gateway', () => {
  it('chats, survives a forced disconnect, and reads back the full result', async () => {
    const client = new GatewayClient(parseTicket(readFileSync(file!, 'utf8')));
    const frames: Frame[] = [];
    const states: string[] = [];
    client.on('frame', (f: Frame) => frames.push(f));
    client.on('state', (s: { status: string }) => states.push(s.status));
    const until = (pred: () => boolean, ms = 90_000) =>
      new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const t = setInterval(() => {
          if (pred()) return clearInterval(t), resolve();
          if (Date.now() - start > ms) return clearInterval(t), reject(new Error('timeout; states=' + states.join(',') + ' kinds=' + frames.map((f) => f.kind).join(',')));
        }, 50);
      });
    client.start();
    await until(() => client.state().status === 'connected', 20_000);
    const { projects } = await client.http<{ projects: Project[] }>('GET', '/v1/projects');
    expect(projects.length).toBeGreaterThan(0);
    // 0.3.0 起项目必须绑定本机文件夹才能发消息（旧网关没有这个接口，忽略即可）
    await client.http('PUT', `/v1/projects/${projects[0]!.projectId}/folder`, { folder: 'C:\\Users\\Public' }).catch(() => undefined);
    const { sessionId } = await client.http<{ sessionId: string }>('POST', '/v1/sessions', { projectId: projects[0]!.projectId });
    client.watch(sessionId);
    client.send(sessionId, '只回复：收到', { model: 'haiku', permissionMode: 'default' });
    await until(() => frames.some((f) => f.kind === 'cf_dispatched' && f.sessionId === sessionId));
    // 派发后立刻强制断线：模拟丢包断网
    (client as unknown as { ws: { terminate(): void } }).ws.terminate();
    await until(() => states.includes('reconnecting'), 5_000);
    await until(() => client.state().status === 'connected', 30_000);
    // 重连后要么收到 complete（运行中补发），要么订阅结果显示已结束
    await until(() => frames.some((f) => f.sessionId === sessionId && (f.kind === 'complete' || (f.kind === 'chat_subscribed' && f.isProcessing === false))));
    let text = '';
    for (let i = 0; i < 20 && !text.includes('收到'); i++) {
      const page = await client.http<{ messages: Frame[] }>('GET', `/v1/sessions/${sessionId}/messages`);
      text = page.messages.filter((m) => m.kind === 'text' && m.role === 'assistant').map((m) => String(m.content)).join('');
      if (!text.includes('收到')) await new Promise((r) => setTimeout(r, 1500));
    }
    expect(text).toContain('收到');
    expect(client.state().outbox).toBe(0);
    client.stop();
  }, 150_000);
});
