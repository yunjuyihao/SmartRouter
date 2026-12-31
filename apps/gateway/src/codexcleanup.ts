import { execFile } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** 和 Claude Code 默认的对话保留时间一致 */
export const CODEX_KEEP_DAYS = 30;
/** 一次最多删这么多段，剩下的下次再删 */
const MAX_PER_SWEEP = 50;
const HEAD_BYTES = 256 * 1024;

interface Rollout {
  id: string;
  path: string;
  mtimeMs: number;
  parent?: string;
}

/**
 * 删掉很久没用过的 Codex 对话。Codex 没有自动清理：对话记录和历史数据库只增不减，约每天 300 MB。
 * 用官方的 codex delete：它会把子代理的记录、历史数据库里的内容一起删掉。CloudCLI 下次刷新列表时自动去掉这段对话。
 * 用量由网关另外保存，不受影响；Codex 生成的图片不删。
 */
export class CodexCleanup {
  private running = false;

  constructor(
    private readonly ctx: {
      home: string;
      /** 用 home 作 CODEX_HOME（测试用），否则用 Codex 默认目录 */
      setHome: boolean;
      launcher(): string[] | undefined;
      keepDays?: number;
      /** 先把用量都统计进来；没统计完返回 false，这次不删 */
      counted(): Promise<boolean>;
      log(message: string): void;
    },
  ) {}

  /** 返回删掉的对话数（子代理不另算）。 */
  async sweep(now = Date.now()): Promise<number> {
    const days = this.ctx.keepDays ?? CODEX_KEEP_DAYS;
    const launcher = this.ctx.launcher();
    if (this.running || !launcher || !(days > 0)) return 0;
    this.running = true;
    try {
      const cutoff = now - days * 86_400_000;
      const families = (await this.families()).filter((f) => f.every((r) => r.mtimeMs < cutoff)).slice(0, MAX_PER_SWEEP);
      if (!families.length || !(await this.ctx.counted())) return 0;
      let removed = 0;
      for (const family of families) {
        // 刚刚又接着聊了的不删
        const times = await Promise.all(family.map((r) => stat(r.path).then((s) => s.mtimeMs, () => 0)));
        if (times.some((t) => t >= cutoff)) continue;
        try {
          await deleteCodexThread(launcher, family[0]!.id, this.ctx.setHome ? this.ctx.home : undefined);
          removed++;
        } catch (error) {
          this.ctx.log(`删除 Codex 旧对话 ${family[0]!.id} 失败：` + (error as Error).message.slice(0, 300));
        }
      }
      if (removed) this.ctx.log(`已删除 ${removed} 段超过 ${days} 天没用过的 Codex 对话`);
      return removed;
    } finally {
      this.running = false;
    }
  }

  /** 按"主对话 + 它的子代理"分组，主对话在最前：删主对话会连子代理一起删，所以要整组都没用过才行。 */
  private async families(): Promise<Rollout[][]> {
    const all = new Map<string, Rollout>();
    const visit = async (dir: string, depth: number): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (entry.isDirectory() && depth < 3) await visit(path, depth + 1);
        const id = entry.isFile() && /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(entry.name)?.[1];
        const st = id ? await stat(path).catch(() => undefined) : undefined;
        if (id && st) all.set(id, { id, path, mtimeMs: st.mtimeMs, parent: await parentOf(path) });
      }
    };
    await visit(join(this.ctx.home, 'sessions'), 0);
    const groups = new Map<string, Rollout[]>();
    for (const r of all.values()) {
      let root = r;
      const seen = new Set([r.id]);
      while (root.parent && all.has(root.parent) && !seen.has(root.parent)) seen.add((root = all.get(root.parent)!).id);
      const group = groups.get(root.id) ?? [];
      if (r === root) group.unshift(r);
      else group.push(r);
      groups.set(root.id, group);
    }
    return [...groups.values()];
  }
}

/** 用官方命令删除一段 Codex 对话。home：作 CODEX_HOME（测试用），不给就用 Codex 默认目录 */
export function deleteCodexThread(launcher: string[], id: string, home?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = home === undefined ? process.env : { ...process.env, CODEX_HOME: home };
    const child = execFile(launcher[0]!, [...launcher.slice(1), 'delete', '--force', id], { env, timeout: 60_000 }, (error) => (error ? reject(error) : resolve()));
    child.stdin?.end();
  });
}

/** 子代理的第一行 session_meta 里记着它是谁派出去的 */
async function parentOf(path: string): Promise<string | undefined> {
  const file = await open(path, 'r').catch(() => undefined);
  if (!file) return undefined;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    const meta = JSON.parse(buffer.toString('utf8', 0, end < 0 ? bytesRead : end)) as { payload?: { source?: { subagent?: { thread_spawn?: { parent_thread_id?: unknown } } } } };
    const parent = meta.payload?.source?.subagent?.thread_spawn?.parent_thread_id;
    return typeof parent === 'string' ? parent : undefined;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}
