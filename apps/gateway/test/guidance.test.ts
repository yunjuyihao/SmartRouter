import { describe, expect, it } from 'vitest';
import { hostGuidance, serverGuidance, stripGuidance } from '../src/hostssh.js';
import { slimHistory } from '../src/server.js';

const host = { username: 'me', hostname: 'MY-PC', hostKey: 'k', port: 1, updatedAt: 0 } as unknown as Parameters<typeof hostGuidance>[0];
const block = hostGuidance(host, 'C:\\论文', '/cfg', 'cf-1');
const linuxHost = { ...host, platform: 'linux' } as unknown as Parameters<typeof hostGuidance>[0];
const linuxBlock = hostGuidance(linuxHost, '/home/me/论文', '/cfg', 'cf-1');

describe('stripGuidance', () => {
  it('removes every kind of appended guidance and keeps the words the user typed', () => {
    for (const g of [block, linuxBlock, serverGuidance(), serverGuidance(true)]) {
      expect(stripGuidance(`第一段\n\n第二段\n\n${g}`)).toBe('第一段\n\n第二段');
      expect(stripGuidance(`\n\n${g}`)).toBe('');
      // CloudCLI 在后面接的内容（附件清单等）留着
      expect(stripGuidance(`看附件\n\n${g}\n\n<files_input>x</files_input>`)).toBe('看附件\n\n<files_input>x</files_input>');
    }
  });

  it('recognises the wording of older gateways', () => {
    const old = '本机是 MY-PC（`Windows`），当前项目文件夹是 `C:\\a`。\n\n需要操作项目时，通过 `ssh -F /c a` 连接本机。\n\n如果操作失败，先检查实际错误。';
    expect(stripGuidance(`你好\n\n${old}`)).toBe('你好');
    expect(stripGuidance(`你好\n\n${old}\n\n这台服务器（VPS）的硬盘很小，请尽量不要把文件留存在服务器的系统里。\n\n用户是在 SmartRouter 图形客户端（电脑或手机）里看你的回复。`)).toBe('你好');
  });

  it('keeps guidance the user quoted: only the appended copy goes', () => {
    for (const g of [block, linuxBlock, serverGuidance(), serverGuidance(true)]) expect(stripGuidance(`这段是什么\n\n${block}\n\n${g}`)).toBe(`这段是什么\n\n${block}`);
  });

  it('describes the Linux sandbox without Windows-specific instructions', () => {
    expect(linuxBlock).toContain('本机是 MY-PC（`Linux`）');
    expect(linuxBlock).toContain('/home/me/论文');
    expect(linuxBlock).toContain('POSIX shell');
    expect(linuxBlock).toContain('隔离的 Linux 环境');
    expect(linuxBlock).toContain('只挂载了本 Key 绑定的项目文件夹');
    expect(linuxBlock).not.toContain('cd /d');
    expect(linuxBlock).not.toContain('Windows 用户主目录');
  });

  it('leaves ordinary text alone', () => {
    for (const t of ['', '本机是 Windows 吗', '你好\n\n本机是 MY-PC，怎么连', '请看\n\n你的回复会在 SmartRouter 图形界面里渲染', '/compact']) expect(stripGuidance(t)).toBe(t);
  });

  it('cleans user messages in a history page but not what the assistant said', () => {
    const text = `任务\n\n${block}`;
    const page = slimHistory({ total: 4, messages: [
      { id: 'u', kind: 'text', role: 'user', content: text },
      { id: 'a', kind: 'text', role: 'assistant', content: text },
      { id: 'i', kind: 'text', role: 'user', content: `\n\n${block}`, images: [{ path: '/a.png' }] },
      { id: 'only', kind: 'text', role: 'user', content: block },
    ] }) as { total: number; messages: Array<{ content: string; images?: unknown }> };
    expect(page.messages.map((m) => m.content)).toEqual(['任务', text, '', block]);
    expect(page.messages[2]!.images).toEqual([{ path: '/a.png' }]);
    expect(page.total).toBe(4);
  });
});
