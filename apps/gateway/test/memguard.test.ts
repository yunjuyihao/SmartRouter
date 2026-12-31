import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryGuard } from '../src/memguard.js';
import { ScriptFinder } from '../src/procs.js';

const MB = 2 ** 20;

describe('MemoryGuard', () => {
  let root: string;
  let now = 0;
  let used = 0;
  let killed: number[];
  let lines: string[];
  let guard: MemoryGuard;
  let finder: ScriptFinder;
  const CLOUD = '0::/claudefans.slice/safe-code-cloudcli.service';
  const make = (percent?: number) =>
    new MemoryGuard((l) => void lines.push(l), percent, finder, () => ({ totalBytes: 4000 * MB, usedBytes: used * MB }), (pid) => void killed.push(pid), () => now);
  /** mb：粗算的占用；pss：细算的占用（省略时读不到） */
  const put = (pid: number, ppid: number, cmd: string[], mb: number, o: { cgroup?: string; uid?: number; pss?: number; oom?: number } = {}) => {
    const dir = join(root, String(pid));
    mkdirSync(dir, { recursive: true });
    const f = ['R', ppid, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, 0, 500 + pid, 0];
    writeFileSync(join(dir, 'stat'), `${pid} (a) b) ${f.join(' ')}\n`);
    writeFileSync(join(dir, 'status'), `Name:\tx\nUid:\t${o.uid ?? 1001}\t0\t0\t0\nRssAnon:\t${(mb - 10) * 1024} kB\nRssFile:\t999999 kB\nRssShmem:\t${4 * 1024} kB\nVmSwap:\t${6 * 1024} kB\n`);
    writeFileSync(join(dir, 'cgroup'), (o.cgroup ?? CLOUD) + '\n');
    writeFileSync(join(dir, 'cmdline'), cmd.join('\0') + '\0');
    writeFileSync(join(dir, 'oom_score_adj'), `${o.oom ?? 0}\n`);
    if (o.pss !== undefined) writeFileSync(join(dir, 'smaps_rollup'), `0-1 ---p [rollup]\nPss: 1 kB\nPss_Anon: ${o.pss * 1024} kB\nPss_Shmem: 0 kB\nSwapPss: 0 kB\n`);
  };
  const oom = (pid: number) => Number(readFileSync(join(root, String(pid), 'oom_score_adj'), 'utf8'));
  /** CloudCLI 和两个对话，占用都很大，但永远不该被结束 */
  const base = () => {
    put(10, 1, ['/opt/node', '/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist/index.js'], 2500);
    put(20, 10, ['/home/w/.local/bin/claude', '-p'], 2500);
    put(21, 10, ['/x/codex', 'exec'], 2500);
    put(22, 21, ['/x/codex-code-mode-host'], 2500);
    put(23, 1, ['ssh: /home/w/cm [mux]'], 20);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cf-mem-'));
    killed = [];
    lines = [];
    now = 1e6;
    used = 3000;
    finder = new ScriptFinder(root, 99, '1001');
    guard = make();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('ends the whole script over the limit, parents first, and nothing else', () => {
    base();
    put(35, 20, ['/bin/bash', '-c', 'make'], 12);
    put(34, 35, ['make'], 12);
    put(33, 34, ['cc1'], 1100);
    put(32, 34, ['cc1'], 1100);
    put(31, 34, ['ssh', 'pc'], 12);
    put(40, 21, ['python3', 'fine.py'], 1500);
    put(50, 1, ['python3', 'other.py'], 3000, { cgroup: '0::/user.slice/x' });
    put(60, 20, ['python3', 'root.py'], 3000, { uid: 0 });
    expect(guard.check().slice(0, 2)).toEqual([35, 34]);
    expect([...killed].sort()).toEqual([31, 32, 33, 34, 35]);
    expect(lines[0]).toContain('cc1');
  });

  it('when the server runs low, ends the biggest script but never blames small ones', () => {
    base();
    used = 3700;
    put(30, 20, ['python3', 'a.py'], 700);
    put(40, 1, ['node', 'orphan.js'], 900);
    put(41, 21, ['python3', 'small.py'], 300);
    expect(guard.check()).toEqual([40]);
    rmSync(join(root, '40'), { recursive: true });
    // 内存还没还回来，先等等
    now += 1000;
    expect(guard.check()).toEqual([]);
    now += 3000;
    expect(guard.check()).toEqual([30]);
    rmSync(join(root, '30'), { recursive: true });
    now += 5000;
    expect(guard.check()).toEqual([]);
  });

  it('leaves scripts alone while there is room', () => {
    base();
    put(30, 20, ['python3', 'a.py'], 1900);
    for (let i = 0; i < 8; i++) expect(guard.check()).toEqual([]);
  });

  it('does not count shared memory twice', () => {
    base();
    for (let i = 30; i < 34; i++) put(i, i === 30 ? 20 : 30, ['python3', 'pool.py'], 900, { pss: 300 });
    expect(guard.check()).toEqual([]);
    put(30, 20, ['python3', 'pool.py'], 1900, { pss: 1800 });
    expect(guard.check()).toEqual([30, 31, 32, 33]);
  });

  it('marks scripts, not the AI, as first to go when the system itself runs out', () => {
    base();
    used = 1000;
    put(30, 20, ['python3', 'a.py'], 100);
    put(31, 20, ['python3', 'b.py'], 100, { oom: 800 });
    guard.check();
    expect(oom(30)).toBe(0); // 内存宽裕时每秒那次不看进程
    guard.check(finder.scan());
    expect([10, 20, 21, 22, 23, 30, 31].map(oom)).toEqual([0, 0, 0, 0, 0, 500, 800]);
  });

  it('can be turned off or changed', () => {
    base();
    put(30, 20, ['python3', 'a.py'], 2500);
    expect(make(0).check()).toEqual([]);
    expect(make(70).check()).toEqual([]);
    expect(make(60).check()).toEqual([30]);
  });
});
