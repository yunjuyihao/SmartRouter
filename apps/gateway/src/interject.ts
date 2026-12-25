import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CloudCli } from './cloudcli.js';
import { codexLauncher, withCodexAppServer } from './codex-rpc.js';
import { INTERJECT_HOOK_PY } from './embedded.js';

type Frame = Record<string, unknown>;

export interface InterjectContext {
  cloud: CloudCli;
  stateDir: string;
  /** 通知这把 Key 的在线客户端 */
  notify(keyId: string, frame: Frame): void;
  /** 这一轮已经结束：请客户端把插话作为下一条消息发出（只发给一个在线客户端），没有在线客户端返回 false */
  fallback(keyId: string, frame: Frame): boolean;
  log(message: string): void;
  /** Claude Code 用户设置文件，默认 ~/.claude/settings.json */
  settingsPath?: string;
  /** Codex 配置目录，默认 ~/.codex */
  codexHome?: string;
  /** Codex 程序（可执行文件或 codex.js），用来确认钩子已受信任；默认用 CloudCLI 自带的，false 表示不确认 */
  codexBin?: string | false;
}

interface Pending {
  id: string;
  clientMessageId: string;
  text: string;
  keyId: string;
  sessionId: string;
  /** 收件箱里的文件；null 表示还没拿到 Claude 会话 ID，只能等这一轮结束后作为下一条消息发出 */
  file: string | null;
  at: number;
}

export interface DeliveredInterjection {
  id: string;
  text: string;
  deliveredAt: number;
}

const HOOK_TAG = 'smartrouter-interject.py';
const MAX_LOG = 200;

/**
 * 插话：Claude 正在工作时用户补充的信息。
 *
 * Codex 有同样的钩子（~/.codex/hooks.json，PostToolUse / Stop，输入输出格式与 Claude Code 相同，session_id 即 Codex 对话 ID），
 * 共用同一个钩子脚本和收件箱；Codex 只运行经过信任确认的钩子，网关登记后用 Codex 自己的接口确认信任。
 *
 * CloudCLI 在运行中会拒绝新消息，所以借助 Claude Code 的钩子送达：网关把每条插话写成收件箱里的一个文件，
 * PostToolUse 钩子在下一次工具调用后、Stop 钩子在 Claude 准备结束这一轮时认领并交给 Claude。
 * 网关每秒检查一次，文件被认领即视为已送达。这一轮结束时仍未送达的，改由客户端作为下一条普通消息发出，
 * 保证不丢。送达记录保存在状态目录（插话不会出现在 CloudCLI 的对话记录里，客户端据此显示）。
 */
export class Interjections {
  private readonly pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout | undefined;
  readonly inbox: string;
  private readonly logDir: string;
  readonly hookPath: string;

  constructor(private readonly ctx: InterjectContext) {
    this.inbox = join(ctx.stateDir, 'interject');
    this.logDir = join(ctx.stateDir, 'interjections');
    this.hookPath = join(ctx.stateDir, 'hooks', HOOK_TAG);
  }

  /** 写入钩子脚本，并在 Claude Code 用户设置和 Codex 钩子配置里登记（幂等；配置文件无法解析时不动它）。 */
  install(): void {
    mkdirSync(this.inbox, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.hookPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.hookPath, INTERJECT_HOOK_PY.replace('__INBOX__', JSON.stringify(this.inbox)), { mode: 0o700 });
    this.installClaude();
    void this.installCodex().catch((error) => this.ctx.log('登记 Codex 插话钩子失败：' + (error as Error).message));
  }

  /**
   * 钩子命令。结尾的 || true 不能少：退出码 2 在 Claude Code 和 Codex 里都表示"拦下、接着干"，
   * 脚本万一不在（python3 找不到文件时正是退出码 2）会让这一轮无休止地继续，白白耗光额度。
   */
  private command(event: 'post' | 'stop') {
    return `python3 -I ${JSON.stringify(this.hookPath)} ${event} || true`;
  }

  private installClaude(): void {
    const path = this.ctx.settingsPath ?? join(homedir(), '.claude', 'settings.json');
    let settings: Record<string, unknown> = {};
    if (existsSync(path)) {
      try {
        settings = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('不是对象');
      } catch (error) {
        this.ctx.log(`Claude Code 设置文件无法解析，未登记插话钩子：${(error as Error).message}`);
        return;
      }
    }
    const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, unknown>;
    const command = (event: 'post' | 'stop') => this.command(event);
    let changed = false;
    const ensure = (name: string, event: 'post' | 'stop', matcher?: string) => {
      const list = Array.isArray(hooks[name]) ? (hooks[name] as Array<Record<string, unknown>>) : [];
      // 去掉旧的 SmartRouter 条目（路径可能变过），再加入当前的
      const others = list
        .map((group) => ({ ...group, hooks: (Array.isArray(group.hooks) ? group.hooks : []).filter((h) => !String((h as { command?: unknown }).command ?? '').includes(HOOK_TAG)) }))
        .filter((group) => (group.hooks as unknown[]).length > 0);
      const ours = { ...(matcher !== undefined ? { matcher } : {}), hooks: [{ type: 'command', command: command(event), timeout: 10 }] };
      const next = [...others, ours];
      if (JSON.stringify(next) !== JSON.stringify(list)) {
        hooks[name] = next;
        changed = true;
      }
    };
    ensure('PostToolUse', 'post', '*');
    ensure('Stop', 'stop');
    if (!changed) return;
    settings.hooks = hooks;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + '.smartrouter-tmp';
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o600 });
    renameSync(tmp, path);
    this.ctx.log('已在 Claude Code 用户设置中登记插话钩子');
  }

  /**
   * 在 ~/.codex/hooks.json 里登记插话钩子（保留用户自己的钩子），再确认信任：
   * Codex 只运行确认过的钩子，确认记录是 config.toml 里 hooks.state.<钩子>.trusted_hash。
   * 用 Codex 自己的 app-server 读出钩子的当前摘要并写入，不自己猜摘要算法、也不自己改 TOML。
   * 没装 Codex 时什么也不做。
   */
  async installCodex(): Promise<void> {
    const launcher = codexLauncher(this.ctx.codexBin);
    if (!launcher) return;
    const home = this.ctx.codexHome ?? join(homedir(), '.codex');
    const path = join(home, 'hooks.json');
    let config: Record<string, unknown> = {};
    if (existsSync(path)) {
      try {
        config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('不是对象');
      } catch (error) {
        this.ctx.log(`Codex 钩子配置无法解析，未登记插话钩子：${(error as Error).message}`);
        return;
      }
    }
    const hooks = (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks) ? config.hooks : {}) as Record<string, unknown>;
    let changed = false;
    for (const [name, event] of [['PostToolUse', 'post'], ['Stop', 'stop']] as const) {
      const list = Array.isArray(hooks[name]) ? (hooks[name] as Array<Record<string, unknown>>) : [];
      const others = list
        .map((group) => ({ ...group, hooks: (Array.isArray(group.hooks) ? group.hooks : []).filter((h) => !String((h as { command?: unknown }).command ?? '').includes(HOOK_TAG)) }))
        .filter((group) => (group.hooks as unknown[]).length > 0);
      // Codex 的 matcher 是正则；不写即匹配全部工具
      const next = [...others, { hooks: [{ type: 'command', command: this.command(event), timeout: 10 }] }];
      if (JSON.stringify(next) !== JSON.stringify(list)) {
        hooks[name] = next;
        changed = true;
      }
    }
    if (changed) {
      config.hooks = hooks;
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const tmp = path + '.smartrouter-tmp';
      writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: existsSync(path) ? statSync(path).mode & 0o777 : 0o600 });
      renameSync(tmp, path);
      this.ctx.log('已在 Codex 钩子配置中登记插话钩子');
    }
    const trusted = await trustCodexHooks(launcher, home, this.ctx.codexHome !== undefined, HOOK_TAG);
    if (trusted > 0) this.ctx.log(`已确认 Codex 信任插话钩子（${trusted} 个）`);
  }

  /** 接收一条插话。Claude 会话 ID 拿不到时（新会话刚启动）只登记，等这一轮结束作为下一条消息发出。 */
  async submit(keyId: string, sessionId: string, text: string, clientMessageId: string): Promise<void> {
    const id = `${Date.now().toString().padStart(14, '0')}-${Math.random().toString(16).slice(2, 10)}`;
    let file: string | null = null;
    const providerId = await this.providerId(sessionId);
    if (providerId) {
      const dir = join(this.inbox, providerId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      file = join(dir, id + '.json');
      const tmp = join(dir, '.' + id + '.tmp');
      writeFileSync(tmp, JSON.stringify({ text }), { mode: 0o600 });
      renameSync(tmp, file);
    }
    this.pending.set(id, { id, clientMessageId, text, keyId, sessionId, file, at: Date.now() });
    this.ensureTimer();
  }

  private async providerId(sessionId: string): Promise<string | undefined> {
    // 新会话的第一轮刚启动时 Claude 还没报告会话 ID，稍等重试
    for (let i = 0; i < 4; i++) {
      try {
        const id = (await this.ctx.cloud.data<{ sessionId?: string }>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`))?.sessionId;
        if (typeof id === 'string' && /^[\w-]{8,80}$/.test(id)) return id;
      } catch {
        /* 还没有 */
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return undefined;
  }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), 1_000);
    this.timer.unref?.();
  }

  /** 文件被钩子认领即已送达。 */
  private check() {
    const delivered = new Map<string, Pending[]>();
    for (const p of this.pending.values()) {
      if (p.file && !existsSync(p.file)) {
        this.pending.delete(p.id);
        const key = p.keyId + '\n' + p.sessionId;
        delivered.set(key, [...(delivered.get(key) ?? []), p]);
      }
    }
    for (const list of delivered.values()) {
      const first = list[0]!;
      this.record(first.sessionId, list.map((p) => ({ id: p.id, text: p.text, deliveredAt: Date.now() })));
      this.ctx.notify(first.keyId, { kind: 'cf_interject_delivered', sessionId: first.sessionId, clientMessageIds: list.map((p) => p.clientMessageId), items: list.map((p) => ({ id: p.id, clientMessageId: p.clientMessageId, text: p.text })) });
    }
    if (!this.pending.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 一轮结束（complete）：先看是否刚被认领；仍在收件箱里的收回，交给客户端作为下一条消息发出。 */
  sessionFinished(sessionId: string, aborted = false): void {
    // 用户点了停止：未送达的插话作废，不能停下来又自动发出去
    if (aborted) {
      for (const p of [...this.pending.values()]) {
        if (p.sessionId !== sessionId) continue;
        if (p.file) rmSync(p.file, { force: true });
        this.pending.delete(p.id);
      }
      return;
    }
    // 给正在执行的 Stop 钩子一点时间认领
    setTimeout(() => {
      this.check();
      const left = [...this.pending.values()].filter((p) => p.sessionId === sessionId);
      if (!left.length) return;
      const taken: Pending[] = [];
      for (const p of left) {
        if (p.file) {
          try {
            unlinkSync(p.file); // 收回；删除失败说明钩子刚好认领了，下一次检查会记为已送达
          } catch {
            continue;
          }
        }
        this.pending.delete(p.id);
        taken.push(p);
      }
      if (!taken.length) return;
      const keyId = taken[0]!.keyId;
      const frame = { kind: 'cf_interject_fallback', sessionId, clientMessageIds: taken.map((p) => p.clientMessageId), content: taken.map((p) => p.text).join('\n\n') };
      if (!this.ctx.fallback(keyId, frame)) this.ctx.log(`会话 ${sessionId} 有 ${taken.length} 条插话未送达且客户端不在线，已丢弃`);
    }, 1_500).unref?.();
  }

  /** 还有未送达插话的会话。 */
  pendingSessions(): string[] {
    return [...new Set([...this.pending.values()].map((p) => p.sessionId))];
  }

  /** 这把 Key 停止全部任务时：未送达的插话一并作废。 */
  dropForKey(keyId: string): void {
    for (const p of [...this.pending.values()]) {
      if (p.keyId !== keyId) continue;
      if (p.file) rmSync(p.file, { force: true });
      this.pending.delete(p.id);
    }
  }

  delivered(sessionId: string): DeliveredInterjection[] {
    try {
      return JSON.parse(readFileSync(this.logFile(sessionId), 'utf8')) as DeliveredInterjection[];
    } catch {
      return [];
    }
  }

  private logFile(sessionId: string) {
    return join(this.logDir, sessionId.replace(/[^\w-]/g, '_') + '.json');
  }

  private record(sessionId: string, items: DeliveredInterjection[]) {
    try {
      mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      const list = [...this.delivered(sessionId), ...items].slice(-MAX_LOG);
      const file = this.logFile(sessionId);
      writeFileSync(file + '.tmp', JSON.stringify(list), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    } catch (error) {
      this.ctx.log('记录插话失败：' + (error as Error).message);
    }
  }

  /** 清理空的收件箱目录（启动时）。 */
  sweep() {
    try {
      for (const name of readdirSync(this.inbox)) {
        const dir = join(this.inbox, name);
        try {
          // 网关重启前未送达的插话已无人跟踪，清掉，避免以后被意外送达
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      /* 目录还不存在 */
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

interface CodexHookInfo {
  key?: string;
  command?: string;
  currentHash?: string;
  trustStatus?: string;
  isManaged?: boolean;
}

/**
 * 经 Codex app-server（JSON-RPC，一行一条）列出钩子，把命令里带 tag 的、还没受信任的确认为受信任。返回确认的个数。
 * 20 秒内没完成就放弃（插话仍可用：这一轮结束后作为下一条消息发出）。
 */
export function trustCodexHooks(launcher: string[], home: string, setHome: boolean, tag: string, timeoutMs = 20_000): Promise<number> {
  return withCodexAppServer(
    launcher,
    home,
    setHome,
    async (call) => {
      const listed = (await call('hooks/list', {})) as { data?: Array<{ hooks?: CodexHookInfo[] }> } | undefined;
      const value: Record<string, { trusted_hash: string }> = {};
      for (const entry of listed?.data ?? []) {
        for (const hook of entry.hooks ?? []) {
          if (!hook.key || !hook.currentHash || !String(hook.command ?? '').includes(tag) || hook.isManaged || hook.trustStatus === 'trusted') continue;
          value[hook.key] = { trusted_hash: hook.currentHash };
        }
      }
      const count = Object.keys(value).length;
      if (count) await call('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }] });
      return count;
    },
    timeoutMs,
  );
}
