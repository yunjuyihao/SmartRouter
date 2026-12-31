import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CpuTamer } from '../src/cputame.js';
import { ScriptFinder } from '../src/procs.js';

describe('CpuTamer', () => {
  let root: string;
  let now = 0;
  let tids: number[];
  let tamer: CpuTamer;
  const CLOUD = '0::/system.slice/safe-code-cloudcli.service';
  const put = (pid: number, ppid: number, cmd: string[], ticks: number, o: { cgroup?: string; uid?: number; nice?: number; threads?: number[]; child?: number } = {}) => {
    const dir = join(root, String(pid));
    mkdirSync(join(dir, 'task'), { recursive: true });
    for (const t of o.threads ?? [pid]) mkdirSync(join(dir, 'task', String(t)), { recursive: true });
    const f = ['R', ppid, 0, 0, 0, 0, 0, 0, 0, 0, 0, ticks, 0, o.child ?? 0, 0, 20, o.nice ?? 0, 1, 0, 500 + pid, 0];
    writeFileSync(join(dir, 'stat'), `${pid} (a) b) ${f.join(' ')}\n`);
    writeFileSync(join(dir, 'status'), `Name:\tx\nUid:\t${o.uid ?? 1001}\t0\t0\t0\n`);
    writeFileSync(join(dir, 'cgroup'), (o.cgroup ?? CLOUD) + '\n');
    writeFileSync(join(dir, 'cmdline'), cmd.join('\0') + '\0');
  };
  const cloudcli = ['/opt/node', '/opt/safe-code/cloudcli/node_modules/@cloudcli-ai/cloudcli/dist/index.js'];
  const check = () => ((now += 4000), tamer.check());

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cf-tame-'));
    tids = [];
    tamer = new CpuTamer(() => undefined, new ScriptFinder(root, 99, '1001'), (t) => void tids.push(t), () => now);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('lowers every thread of a busy script but spares the AI, CloudCLI, ssh, light and foreign processes', () => {
    const all = (t: number) => {
      put(10, 1, cloudcli, 5000 + t);
      put(20, 10, ['/home/w/.local/bin/claude', '-p'], 5000 + t);
      put(30, 20, ['python3', 'heavy.py'], 5000 + t, { threads: [30, 31, 32] });
      put(40, 20, ['ssh', 'pc'], 5000 + t);
      put(50, 20, ['python3', 'idle.py'], 5000);
      put(60, 20, ['python3', 'young.py'], t);
      put(70, 1, ['python3', 'other.py'], 5000 + t, { cgroup: '0::/user.slice/x' });
      put(80, 20, ['python3', 'root.py'], 5000 + t, { uid: 0 });
      put(90, 20, ['python3', 'done.py'], 5000 + t, { nice: 19 });
    };
    all(0);
    expect(check()).toEqual([]); // 第一遍只记录
    all(400);
    expect(check()).toEqual([30]);
    expect(tids.sort()).toEqual([30, 31, 32]);
  });

  it('still catches an orphaned script after the AI has exited, without touching CloudCLI', () => {
    put(10, 1, cloudcli, 5000);
    put(20, 10, ['claude'], 100);
    put(30, 20, ['node', 'loop.js'], 5000);
    check();
    rmSync(join(root, '20'), { recursive: true });
    put(10, 1, cloudcli, 5400);
    put(30, 1, ['node', 'loop.js'], 5400);
    expect(check()).toEqual([30]);
  });

  it('counts short-lived children towards the script that keeps restarting them', () => {
    put(10, 1, cloudcli, 100);
    put(20, 10, ['codex', 'exec'], 100);
    put(30, 20, ['bash', 'respawn.sh'], 10, { child: 2000 });
    check();
    put(30, 20, ['bash', 'respawn.sh'], 10, { child: 2400 });
    expect(check()).toEqual([30]);
  });
});
