import { existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { UpstreamError, type CloudCli } from './cloudcli.js';
import type { GatewayState, KeyRecord } from './state.js';

export interface CloudProject {
  projectId: string;
  path: string;
  displayName: string;
  isStarred?: boolean;
  sessions?: unknown[];
  sessionMeta?: { hasMore: boolean; total: number };
}

export class NotFound extends UpstreamError {
  constructor(what: string) {
    super(404, `${what}不存在或不属于此 Key`, 'NOT_FOUND');
  }
}

/** 项目名只允许作为单级目录名。 */
export function validProjectName(name: unknown): string {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || value.length > 64 || value === '.' || value === '..' || /[\/\\\0\r\n]/.test(value)) {
    throw new UpstreamError(400, '项目名须为 1–64 个字符，不能包含斜杠或换行', 'INVALID_NAME');
  }
  return value;
}

/**
 * 回答"这个项目/会话属于哪把 Key"。归属以项目路径为准：
 * 会话属于其所在项目的 Key，因此在 CloudCLI 网页端对同一项目新开的会话，客户端同样能看到并续聊。
 */
export class Ownership {
  private projectsCache: { at: number; list: CloudProject[] } | undefined;
  private readonly sessionPaths = new Map<string, string | null>();
  /** 会话 → 对话类型（claude / codex），新建后不变 */
  private readonly sessionProviders = new Map<string, string>();

  constructor(
    private readonly cloud: CloudCli,
    private readonly state: GatewayState,
    private readonly workRoot: string,
    /** 不在 CloudCLI 里的会话（Antigravity 对话由网关自己记录）：所在项目与类型 */
    private readonly local?: (sessionId: string) => { path: string; provider: string } | undefined,
  ) {}

  async allProjects(maxAgeMs = 3_000): Promise<CloudProject[]> {
    if (this.projectsCache && Date.now() - this.projectsCache.at < maxAgeMs) return this.projectsCache.list;
    const list = await this.cloud.request<CloudProject[]>('GET', '/api/projects?sessionsLimit=20');
    this.projectsCache = { at: Date.now(), list: Array.isArray(list) ? list : [] };
    return this.projectsCache.list;
  }

  invalidate() {
    this.projectsCache = undefined;
  }

  /** 这把 Key 的项目，新建的在前（Key 按划归顺序记录项目路径：客户端新建即划归，管理端划过来的按划入时间算）。 */
  async ownedProjects(key: KeyRecord): Promise<CloudProject[]> {
    const order = new Map(this.state.byId(key.id).projects.map((path, i) => [path, i]));
    return (await this.allProjects()).filter((p) => order.has(p.path)).sort((a, b) => order.get(b.path)! - order.get(a.path)!);
  }

  async project(key: KeyRecord, projectId: string): Promise<CloudProject> {
    const found = (await this.ownedProjects(key)).find((p) => p.projectId === projectId);
    if (found) return found;
    // 缓存可能过期，强制刷新一次再判定。
    this.invalidate();
    const retry = (await this.ownedProjects(key)).find((p) => p.projectId === projectId);
    if (!retry) throw new NotFound('项目');
    return retry;
  }

  async createProject(key: KeyRecord, rawName: unknown): Promise<CloudProject> {
    const name = validProjectName(rawName);
    const dir = this.newProjectDir(key, name);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const result = await this.cloud.request<{ project?: CloudProject }>('POST', '/api/projects/create-project', { path: dir, customName: name });
    this.state.assignProject(key.id, dir);
    this.invalidate();
    return result.project ?? (await this.ownedProjects(key)).find((p) => p.path === dir)!;
  }

  /**
   * 新项目在服务器上的目录：<workRoot>/<keyId>/<英文部分>-<随机 6 位>。
   * 项目显示名另存在 CloudCLI 里，目录名只用字母数字，原因有二：
   * 1. 同名项目（包括改名、归档后再建同名）各用各的目录，文件不会混在一起；
   * 2. Claude Code 按目录路径把非字母数字都换成 "-" 来存对话与记忆（~/.claude/projects），
   *    纯中文名（例如「论文」「测试」）只要字数相同就会撞到同一处，记忆会互相串。
   */
  private newProjectDir(key: KeyRecord, name: string): string {
    const slug = name
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '');
    for (;;) {
      const dir = resolve(join(this.workRoot, key.id, `${slug || 'p'}-${randomBytes(3).toString('hex')}`));
      if (!existsSync(dir)) return dir;
    }
  }

  /** 会话所在项目路径；会话不存在返回 null。项目路径不会变，结果可永久缓存。 */
  async sessionPath(sessionId: string): Promise<string | null> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return null;
    const local = this.local?.(sessionId);
    if (local) return local.path;
    if (this.sessionPaths.has(sessionId)) return this.sessionPaths.get(sessionId)!;
    return (await this.details(sessionId))?.path ?? null;
  }

  /** 会话是 Claude、Codex 还是 Antigravity（新建时定下，之后不变，可永久缓存）；查不到按 Claude 算。 */
  async sessionProvider(sessionId: string): Promise<string> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(sessionId)) return 'claude';
    const local = this.local?.(sessionId);
    if (local) return local.provider;
    const cached = this.sessionProviders.get(sessionId);
    if (cached) return cached;
    return (await this.details(sessionId))?.provider ?? 'claude';
  }

  private async details(sessionId: string): Promise<{ path: string | null; provider: string } | null> {
    try {
      const details = await this.cloud.data<{ sessionId: string; provider?: string; project?: { path?: string } | null }>('GET', `/api/providers/sessions/${sessionId}`);
      // 只接受应用会话 ID 本身，不接受 provider 内部 ID 的别名查询。
      if (details.sessionId !== sessionId) return null;
      const path = details.project?.path ?? null;
      const provider = details.provider === 'codex' ? 'codex' : 'claude';
      if (path) this.sessionPaths.set(sessionId, path);
      this.sessionProviders.set(sessionId, provider);
      return { path, provider };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
  }

  rememberSession(sessionId: string, projectPath: string, provider?: string) {
    this.sessionPaths.set(sessionId, projectPath);
    if (provider) this.sessionProviders.set(sessionId, provider);
  }

  async ownsSession(key: KeyRecord, sessionId: string): Promise<boolean> {
    const path = await this.sessionPath(sessionId);
    return path !== null && this.state.byId(key.id).projects.includes(path);
  }

  async assertSession(key: KeyRecord, sessionId: string): Promise<void> {
    if (!(await this.ownsSession(key, sessionId))) throw new NotFound('会话');
  }
}
