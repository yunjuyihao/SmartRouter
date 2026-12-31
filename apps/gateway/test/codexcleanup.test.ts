import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodexCleanup } from '../src/codexcleanup.js';

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'cfcodexclean-'));
  const calls = join(home, 'calls.txt');
  // 假 codex：记下参数；遇到 9 号对话报错
  const bin = join(home, 'fake-codex.js');
  writeFileSync(bin, `require('fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + ' ' + process.env.CODEX_HOME + '\\n'); if (process.argv[4].endsWith('9')) process.exit(1);`);
  const dir = join(home, 'sessions', '2026', '11', '01');
  mkdirSync(dir, { recursive: true });
  const add = (n: number, daysAgo: number, parent?: number) => {
    const path = join(dir, `rollout-2026-11-01T10-00-00-${id(n)}.jsonl`);
    const source = parent === undefined ? 'exec' : { subagent: { thread_spawn: { parent_thread_id: id(parent), depth: 1 } } };
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: id(n), cwd: '/w', source } }) + '\n');
    const at = new Date(Date.now() - daysAgo * 86_400_000);
    utimesSync(path, at, at);
  };
  const logs: string[] = [];
  const make = (over: Partial<ConstructorParameters<typeof CodexCleanup>[0]> = {}) =>
    new CodexCleanup({ home, setHome: true, launcher: () => [process.execPath, bin], counted: async () => true, log: (m) => logs.push(m), ...over });
  const deleted = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
  return { home, add, make, logs, deleted };
}

it('deletes Codex conversations unused for 30 days, together with their subagents, through the official command', async () => {
  const t = setup();
  t.add(1, 40);
  t.add(2, 35, 1);
  t.add(3, 29);
  // 主对话很久没动，但它的子代理（隔一层）最近还在用：整组保留
  t.add(4, 50);
  t.add(5, 45, 4);
  t.add(6, 1, 5);
  // 主对话最近用过，旧的子代理不单独删
  t.add(7, 2);
  t.add(8, 60, 7);
  t.add(9, 60);
  expect(await t.make().sweep()).toBe(1);
  expect(t.deleted().sort()).toEqual([`delete --force ${id(1)} ${t.home}`, `delete --force ${id(9)} ${t.home}`]);
  expect(t.logs.join('\n')).toContain('失败');
});

it('deletes nothing until usage has been counted, or when turned off, or without Codex', async () => {
  const t = setup();
  t.add(1, 40);
  expect(await t.make({ counted: async () => false }).sweep()).toBe(0);
  expect(await t.make({ keepDays: 0 }).sweep()).toBe(0);
  expect(await t.make({ launcher: () => undefined }).sweep()).toBe(0);
  expect(t.deleted()).toEqual([]);
});
