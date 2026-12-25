import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../src/shared/types';
import { upsertSession } from '../src/renderer/src/projects';

type Handlers = { open(): void; message(text: string): void; closed(code: number, reason: string): void; failure(message: string): void };
const sockets = vi.hoisted(() => [] as Array<{ h: Handlers; closed: boolean }>);
vi.mock('../../mobile/web/src/native', () => ({
  request: vi.fn(),
  openSocket: (_t: unknown, _p: string, h: Handlers) => {
    const s = { h, closed: false };
    sockets.push(s);
    return { send: () => undefined, close: () => void (s.closed = true) };
  },
}));
// 手机端代码用到浏览器类型，不在这里的类型检查范围内：运行时再载入
const phone = new URL('../../mobile/web/src/gateway.ts', import.meta.url).href;
interface PhoneGateway { start(): void; stop(): void; nudge(resume?: boolean): void }
const { MobileGateway } = (await import(phone)) as { MobileGateway: new (ticket: unknown) => PhoneGateway };

describe('phone connection', () => {
  beforeEach(() => {
    sockets.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal('document', { visibilityState: 'visible' });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never keeps two connections when the network comes back and the app returns to the foreground', () => {
    const c = new MobileGateway({ id: 'k', origin: 'https://x', secret: 's' });
    c.start();
    sockets[0]!.h.closed(1006, '断了');
    c.nudge();
    expect(sockets).toHaveLength(2);
    c.nudge(); // 正在连：不再另开
    expect(sockets).toHaveLength(2);
    c.nudge(true); // 回到前台：重新连，旧的那条关掉
    vi.advanceTimersByTime(60_000);
    expect(sockets.length).toBeGreaterThan(2);
    expect(sockets.slice(1).filter((s) => !s.closed)).toHaveLength(1);
    c.stop();
  });
});

describe('project list', () => {
  const list = [{ projectId: 'p', path: '/p', displayName: 'P', sessions: [{ id: 'a', summary: 'A' }, { id: 'b', summary: 'B' }] }] as Project[];

  it('updates the title and moves an active conversation to the front only when something changed', () => {
    expect(upsertSession(list, 'b', 'B2', true)[0]!.sessions).toEqual([{ id: 'b', summary: 'B2' }, { id: 'a', summary: 'A' }]);
    expect(upsertSession(list, 'b', '', false)).toBe(list);
    expect(upsertSession(list, 'a', 'A', true)).toBe(list);
    expect(upsertSession(list, 'zzz', 'x', true)).toBe(list);
  });
});
