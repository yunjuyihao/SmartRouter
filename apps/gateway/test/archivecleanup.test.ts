import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AgySession } from '../src/agy.js';
import { ArchiveCleanup } from '../src/archivecleanup.js';
import { UpstreamError } from '../src/cloudcli.js';
import { encodeProjectDir } from '../src/usage.js';

const DAY = 86_400_000;
const native = (id: string) => `00000000-0000-4000-8000-${Buffer.from(id).toString('hex').padStart(12, '0').slice(-12)}`;

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'cfarchive-'));
  const start = Date.now();
  type S = { id: string; provider: string; path: string; last: number; archived?: boolean };
  const sessions: S[] = [];
  const projects = new Map<string, { path: string; archived: boolean }>();
  const agy: AgySession[] = [];
  const codex: string[] = [];
  const failing = new Set<string>();
  const logs: string[] = [];
  let counted = true;
  let changed = 0;
  const base = (s: S) => join(home, 'projects', encodeProjectDir(s.path), native(s.id));
  const add = (id: string, path: string, lastDaysAgo: number, over: Partial<S> = {}) => {
    const s: S = { id, provider: 'claude', path, last: start - lastDaysAgo * DAY, ...over };
    sessions.push(s);
    if (s.provider === 'claude') {
      mkdirSync(join(base(s), 'subagents'), { recursive: true });
      mkdirSync(join(home, 'file-history', native(id)), { recursive: true });
      writeFileSync(base(s) + '.jsonl', '{}\n');
      utimesSync(base(s) + '.jsonl', new Date(s.last), new Date(s.last));
    }
    return s;
  };
  const iso = (n: number) => new Date(n).toISOString();
  const call = async (method: string, url: string): Promise<any> => {
    const { pathname, searchParams } = new URL(url, 'http://x');
    if (pathname === '/api/projects/archived')
      return { projects: [...projects].filter(([, p]) => p.archived).map(([projectId, p]) => ({ projectId, path: p.path, sessions: sessions.filter((s) => s.path === p.path).map((s) => ({ id: s.id, provider: s.provider, lastActivity: iso(s.last) })) })) };
    if (pathname === '/api/providers/sessions/archived')
      return { sessions: sessions.filter((s) => s.archived).map((s) => ({ sessionId: s.id, provider: s.provider, projectPath: s.path, lastActivity: iso(s.last) })) };
    const id = pathname.split('/')[pathname.startsWith('/api/projects/') ? 3 : 4]!;
    if (pathname.endsWith('/provider-id')) return { sessionId: native(id) };
    expect(method).toBe('DELETE');
    expect(searchParams.get('force')).toBe('true');
    if (failing.has(id)) throw new UpstreamError(500, 'boom');
    if (pathname.startsWith('/api/projects/')) projects.delete(id);
    else sessions.splice(sessions.findIndex((s) => s.id === id), 1);
  };
  const make = (keepDays?: number) =>
    new ArchiveCleanup({
      file: join(home, 'archived.json'),
      keepDays,
      cloud: { data: call, request: call },
      agy: { all: () => [...agy], remove: async (id) => (agy.splice(agy.findIndex((s) => s.id === id), 1), true) },
      claudeProjectsDir: join(home, 'projects'),
      claudeDir: home,
      deleteCodex: async (id) => {
        codex.push(id);
        throw new Error('already gone');
      },
      counted: async () => counted,
      changed: () => void changed++,
      log: (m) => logs.push(m),
    });
  const left = () => sessions.map((s) => s.id).sort();
  return { home, start, add, base, projects, agy, codex, failing, logs, make, left, sessions, setCounted: (v: boolean) => (counted = v), changes: () => changed };
}

it('permanently deletes archived conversations and projects three days after they were archived', async () => {
  const t = setup();
  t.projects.set('live', { path: '/w/live', archived: false });
  t.projects.set('gone', { path: '/w/gone', archived: true });
  const a = t.add('a', '/w/live', 20, { archived: true });
  const keep = t.add('keep', '/w/live', 20);
  const b = t.add('b', '/w/gone', 10);
  t.add('cx', '/w/gone', 10, { provider: 'codex' });
  t.agy.push({ id: 'agy-1', projectPath: '/w/gone', createdAt: 0, updatedAt: 0 }, { id: 'agy-2', projectPath: '/w/live', createdAt: 0, updatedAt: 0, archived: true }, { id: 'agy-3', projectPath: '/w/live', createdAt: 0, updatedAt: 0 });

  // 很久没用过，但刚看到它被归档：从现在开始算
  expect(await t.make().sweep(t.start)).toEqual({ projects: 0, sessions: 0 });
  expect(await t.make().sweep(t.start + 2.9 * DAY)).toEqual({ projects: 0, sessions: 0 });
  // 网关重启后（新的实例）时间接着算
  expect(await t.make().sweep(t.start + 3.1 * DAY)).toEqual({ projects: 1, sessions: 5 });
  expect(t.left()).toEqual(['keep']);
  expect([...t.projects.keys()]).toEqual(['live']);
  expect(t.agy.map((s) => s.id)).toEqual(['agy-3']);
  expect(t.codex).toEqual([native('cx')]);
  expect(t.changes()).toBe(1);
  for (const s of [a, b]) {
    expect(existsSync(t.base(s))).toBe(false);
    expect(existsSync(join(t.home, 'file-history', native(s.id)))).toBe(false);
  }
  expect(existsSync(t.base(keep) + '.jsonl')).toBe(true);
  expect(existsSync(t.base(keep))).toBe(true);
});

it('keeps what is still used, restarts the clock after a restore, and keeps a project until all of it is gone', async () => {
  const t = setup();
  t.projects.set('p', { path: '/w/p', archived: true });
  const old = t.add('old', '/w/p', 10);
  t.add('bad', '/w/p', 10);
  const used = t.add('used', '/w/q', 10, { archived: true });
  const back = t.add('back', '/w/q', 10, { archived: true });
  await t.make().sweep(t.start);
  // 归档后又用过；列表里的时间还没更新，只有文件更新了
  utimesSync(t.base(used) + '.jsonl', new Date(t.start + 2 * DAY), new Date(t.start + 2 * DAY));
  back.archived = false;
  await t.make().sweep(t.start + DAY);
  back.archived = true;
  await t.make().sweep(t.start + 2 * DAY);
  t.failing.add('bad');
  expect(await t.make().sweep(t.start + 4 * DAY)).toEqual({ projects: 0, sessions: 1 });
  expect(t.left()).toEqual(['back', 'bad', 'used']);
  expect(existsSync(t.base(old))).toBe(false);
  expect(existsSync(t.base(used))).toBe(true);
  expect([...t.projects.keys()]).toEqual(['p']);
  expect(t.logs.join('\n')).toContain('bad 失败');
  t.failing.clear();
  expect(await t.make().sweep(t.start + 5.5 * DAY)).toEqual({ projects: 1, sessions: 3 });
  expect(t.left()).toEqual([]);
});

it('deletes nothing until usage has been counted, or when turned off', async () => {
  const t = setup();
  t.add('a', '/w/q', 10, { archived: true });
  await t.make().sweep(t.start);
  t.setCounted(false);
  expect((await t.make().sweep(t.start + 4 * DAY)).sessions).toBe(0);
  t.setCounted(true);
  expect((await t.make(0).sweep(t.start + 4 * DAY)).sessions).toBe(0);
  expect(existsSync(t.base(t.sessions[0]!))).toBe(true);
});
