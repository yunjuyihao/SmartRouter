import { readFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgySession } from './agy.js';
import { UpstreamError } from './cloudcli.js';
import { atomicWrite } from './state.js';
import { encodeProjectDir } from './usage.js';

/** 用户删除（归档）的项目和对话保留这么多天，之后彻底删除 */
export const ARCHIVE_KEEP_DAYS = 3;
/** 一次最多删这么多段对话，剩下的下次再删 */
const MAX_PER_SWEEP = 50;
const NATIVE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface Session {
  id: string;
  provider: string;
  projectPath: string;
  lastActivity: number;
}

const time = (v: unknown) => (typeof v === 'string' && Date.parse(v)) || 0;

/**
 * 用户在客户端删除项目或对话时，CloudCLI 只是归档（从列表隐藏），记录一直占着硬盘。这里在归档满几天后彻底删除对话记录。
 * CloudCLI 不记归档时间，所以由网关记下第一次看到它被归档的时刻；归档后又用过的从最后一次使用算起，恢复了的重新计。
 * 只删对话记录，项目文件夹里的文件不动；用量由网关另外保存，不受影响。
 */
export class ArchiveCleanup {
  private running = false;

  constructor(
    private readonly ctx: {
      /** 记录归档时间的文件 */
      file: string;
      keepDays?: number;
      cloud: { data<T>(method: string, path: string): Promise<T>; request(method: string, path: string): Promise<unknown> };
      agy: { all(): AgySession[]; remove(sessionId: string): Promise<boolean> };
      /** ~/.claude/projects */
      claudeProjectsDir: string;
      /** ~/.claude（里面按对话存着改动前的文件备份） */
      claudeDir: string;
      /** 用 codex delete 删除，连历史数据库里的内容一起删 */
      deleteCodex(threadId: string): Promise<void>;
      /** 先把用量都统计进来；没统计完返回 false，这次不删 */
      counted(): Promise<boolean>;
      /** 有项目被彻底删除 */
      changed(): void;
      log(message: string): void;
    },
  ) {}

  /** 返回彻底删除的项目数、对话数。 */
  async sweep(now = Date.now()): Promise<{ projects: number; sessions: number }> {
    const done = { projects: 0, sessions: 0 };
    const days = this.ctx.keepDays ?? ARCHIVE_KEEP_DAYS;
    if (this.running || !(days > 0)) return done;
    this.running = true;
    try {
      const cutoff = now - days * 86_400_000;
      type Item = { id: string; provider: string; lastActivity?: string | null };
      const projects = (await this.ctx.cloud.data<{ projects: Array<{ projectId: string; path: string; sessions: Item[] }> }>('GET', '/api/projects/archived')).projects;
      const archived = (await this.ctx.cloud.data<{ sessions: Array<{ sessionId: string; provider: string; projectPath: string | null; lastActivity?: string | null }> }>('GET', '/api/providers/sessions/archived')).sessions;
      const agy = this.ctx.agy.all();
      const fromAgy = (s: AgySession): Session => ({ id: s.id, provider: 'agy', projectPath: s.projectPath, lastActivity: s.updatedAt });
      const singles: Session[] = [
        ...archived.map((s) => ({ id: s.sessionId, provider: s.provider, projectPath: s.projectPath ?? '', lastActivity: time(s.lastActivity) })),
        ...agy.filter((s) => s.archived).map(fromAgy),
      ];

      const seen = this.load();
      const since: Record<string, number> = {};
      for (const id of [...projects.map((p) => p.projectId), ...singles.map((s) => s.id)]) since[id] = seen[id] ?? now;
      this.store(seen, since);
      const due = (id: string, last: number) => since[id]! < cutoff && last < cutoff;

      const dueProjects = projects
        .map((p) => ({
          ...p,
          all: [
            ...p.sessions.map((s) => ({ id: s.id, provider: s.provider, projectPath: p.path, lastActivity: time(s.lastActivity) })),
            ...agy.filter((s) => s.projectPath === p.path).map(fromAgy),
          ],
        }))
        .filter((p) => due(p.projectId, Math.max(0, ...p.all.map((s) => s.lastActivity))));
      const covered = new Set(dueProjects.flatMap((p) => p.all.map((s) => s.id)));
      const dueSingles = singles.filter((s) => !covered.has(s.id) && due(s.id, s.lastActivity));
      if ((!dueProjects.length && !dueSingles.length) || !(await this.ctx.counted())) return done;

      let left = MAX_PER_SWEEP;
      const remove = async (s: Session): Promise<boolean> => {
        if (left <= 0) return false;
        left--;
        try {
          if (!(await this.removeSession(s, cutoff))) return false;
          done.sessions++;
          return true;
        } catch (error) {
          this.ctx.log(`彻底删除已归档的对话 ${s.id} 失败：` + (error as Error).message.slice(0, 300));
          return false;
        }
      };
      for (const s of dueSingles) await remove(s);
      for (const p of dueProjects) {
        let empty = true;
        for (const s of p.all) empty = (await remove(s)) && empty;
        if (!empty) continue;
        try {
          await this.ctx.cloud.request('DELETE', `/api/projects/${encodeURIComponent(p.projectId)}?force=true`);
          done.projects++;
        } catch (error) {
          this.ctx.log(`彻底删除已归档的项目 ${p.projectId} 失败：` + (error as Error).message.slice(0, 300));
        }
      }
      if (done.projects) this.ctx.changed();
      if (done.projects || done.sessions) this.ctx.log(`已彻底删除归档超过 ${days} 天的 ${done.projects} 个项目、${done.sessions} 段对话`);
      return done;
    } finally {
      this.running = false;
    }
  }

  private async removeSession(s: Session, cutoff: number): Promise<boolean> {
    if (s.provider === 'agy') return this.ctx.agy.remove(s.id);
    const path = `/api/providers/sessions/${encodeURIComponent(s.id)}`;
    const native = (await this.ctx.cloud.data<{ sessionId?: string } | null>('GET', `${path}/provider-id`))?.sessionId;
    if (native && NATIVE_ID.test(native)) {
      if (s.provider === 'claude') {
        const base = join(this.ctx.claudeProjectsDir, encodeProjectDir(s.projectPath), native);
        // CloudCLI 的列表可能还没更新：以文件为准，刚用过的不删
        if (((await stat(base + '.jsonl').catch(() => undefined))?.mtimeMs ?? 0) >= cutoff) return false;
        // 子代理记录、工具输出、改动前的文件备份：CloudCLI 只删主记录
        for (const dir of [base, join(this.ctx.claudeDir, 'file-history', native), join(this.ctx.claudeDir, 'session-env', native)]) await rm(dir, { recursive: true, force: true });
      } else if (s.provider === 'codex') {
        // 记录可能早就没有了（30 天清理、用户自己删的）：失败也继续，由 CloudCLI 删掉记录文件和列表里的这一项
        await this.ctx.deleteCodex(native).catch(() => undefined);
      }
    }
    try {
      await this.ctx.cloud.data('DELETE', `${path}?force=true&deletedFromDisk=true`);
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404)) throw error;
    }
    return true;
  }

  private load(): Record<string, number> {
    try {
      return (JSON.parse(readFileSync(this.ctx.file, 'utf8')) as { since?: Record<string, number> }).since ?? {};
    } catch {
      return {};
    }
  }

  private store(before: Record<string, number>, since: Record<string, number>) {
    const ids = Object.keys(since);
    if (ids.length === Object.keys(before).length && ids.every((id) => before[id] === since[id])) return;
    atomicWrite(this.ctx.file, JSON.stringify({ version: 1, since }));
  }
}
