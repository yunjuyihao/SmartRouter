import resourceStatsScript from '../../../vps/probes/resource_stats.py?raw';
import sessionFactsScript from '../../../vps/probes/session_facts.py?raw';
import workAccountScript from '../../../vps/probes/work_account.py?raw';
import claudeUsageScript from '../../../vps/probes/claude_usage.py?raw';
import gatewayRuntimeScript from '../../../vps/gateway/gateway_runtime.py?raw';
import gatewayQuotaScript from '../../../vps/gateway/gateway_quota.py?raw';
import type { SshSupervisor } from './ssh/supervisor.js';

/** POSIX shell 单引号转义。 */
export function quote(value: string): string {
  return "'" + value.replace(/'/g, `'"'"'`) + "'";
}

export interface SessionFacts {
  osId: string;
  osName: string;
  osVersion: string;
  arch: string;
  hostname: string;
  isRoot: boolean;
  sudo: boolean;
  loginUser: string;
}

export interface ResourceStats {
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
}

export interface WorkAccount {
  username: string | null;
  home?: string;
}

export interface QuotaWindows {
  state: 'available' | 'unavailable';
  /** 已用百分比 0–100 */
  windows: { five_hour?: { used: number; resets_at?: number }; seven_day?: { used: number; resets_at?: number } };
  reason?: string;
}

function lastJsonLine<T>(stdout: string): T {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  if (!line) throw new Error('服务器没有返回数据');
  return JSON.parse(line) as T;
}

export async function runPython<T>(ssh: SshSupervisor, script: string, opts: { prefix?: string; timeoutMs: number }): Promise<T> {
  // 脚本经 stdin 传入，避免命令行长度与转义问题；只读脚本允许断线重试。
  const result = await ssh.exec(`${opts.prefix ?? ''}python3 -I -`, { stdin: script, timeoutMs: opts.timeoutMs, retryOnDisconnect: true });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split('\n').pop() || `远端脚本退出码 ${result.code}`);
  return lastJsonLine<T>(result.stdout);
}

export const readSessionFacts = (ssh: SshSupervisor) => runPython<SessionFacts>(ssh, sessionFactsScript, { timeoutMs: 15_000 });

export const readResources = (ssh: SshSupervisor) => runPython<ResourceStats>(ssh, resourceStatsScript, { timeoutMs: 8_000 });

export function adminPrefix(facts: SessionFacts): string | null {
  if (facts.isRoot) return '';
  if (facts.sudo) return 'sudo -n ';
  return null;
}

export const readWorkAccount = (ssh: SshSupervisor, prefix: string) => runPython<WorkAccount>(ssh, workAccountScript, { prefix, timeoutMs: 10_000 });

/** 以工作账户身份运行 Claude Code 的 /usage，读取 5 小时与本周额度。 */
export function readQuota(ssh: SshSupervisor, prefix: string, account: { username: string; home: string }): Promise<QuotaWindows> {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(account.username) || !account.home.startsWith('/')) throw new Error('工作账户信息无效');
  const asUser = `${prefix}runuser -u ${quote(account.username)} -- env -i HOME=${quote(account.home)} PATH=/usr/bin:/bin LANG=C.UTF-8 `;
  return runPython<QuotaWindows>(ssh, claudeUsageScript, { prefix: asUser, timeoutMs: 75_000 });
}

/** 服务器实际出口 IP（经服务器自身网络访问）。 */
export async function readEgressIp(ssh: SshSupervisor): Promise<string> {
  const command =
    "for u in https://api.ipify.org https://ifconfig.me/ip https://ipv4.icanhazip.com; do " +
    'ip=$(curl --noproxy "*" -4 -fsS --connect-timeout 4 --max-time 8 "$u" 2>/dev/null | tr -d "[:space:]") && [ -n "$ip" ] && { printf %s "$ip"; exit 0; }; ' +
    'done; exit 1';
  const result = await ssh.exec(command, { timeoutMs: 35_000, retryOnDisconnect: true });
  const ip = result.stdout.trim();
  if (result.code !== 0 || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) throw new Error('无法确认服务器出口 IP');
  return ip;
}

export interface GatewayRuntime {
  installed: boolean;
  active?: number;
  queued?: number;
  /** total/perKey 是 Claude 的；codexTotal/codexPerKey 是 Codex 的（0.28.0 起分开算）；agyTotal/agyPerKey 是 Antigravity 的（0.35.0 起） */
  limits?: { total: number; perKey: number; codexTotal?: number; codexPerKey?: number; agyTotal?: number; agyPerKey?: number; queue: number; memoryPercent?: number };
  /** 按对话类型分的运行/排队数（0.28.0 起；agy 0.35.0 起） */
  byProvider?: Record<'claude' | 'codex', { active: number; queued: number }> & { agy?: { active: number; queued: number } };
  /** 有并发名额、在等内存降下来的排队数（0.43.0 起） */
  memoryWaiting?: number | null;
  /** 网关缓存的最近一次额度（0.20.0 起；只读缓存，不触发查询） */
  quota?: GatewayQuota | null;
  error?: string;
}

/** 网关给出的额度（时间都是毫秒） */
export interface GatewayQuota {
  state: 'available' | 'unavailable';
  fiveHourUsed?: number;
  sevenDayUsed?: number;
  fiveHourResetsAt?: number;
  sevenDayResetsAt?: number;
  reason?: string;
  at: number;
  stale?: boolean;
  /** 服务器上 Codex 订阅的额度（网关 0.25.0 起；服务器上没有 Codex 时没有这一项） */
  codex?: GatewayCodexQuota;
  /** 服务器上 Antigravity 的额度（网关 0.35.0 起；服务器上没有 agy 时没有这一项） */
  agy?: GatewayAgyQuota;
}

/** 网关给出的 Antigravity 额度：按模型分组（Gemini、Claude and GPT），各有 5 小时与每周两个窗口 */
export interface GatewayAgyQuota {
  state: 'available' | 'unavailable';
  groups?: AgyQuotaGroup[];
  reason?: string;
  at: number;
  stale?: boolean;
}

export interface AgyQuotaGroup {
  name: string;
  fiveHourUsed?: number;
  fiveHourResetsAt?: number;
  weeklyUsed?: number;
  weeklyResetsAt?: number;
}

/** 网关给出的 Codex 额度：primary 一般是 5 小时窗口，secondary 一般是一周 */
export interface GatewayCodexQuota {
  state: 'available' | 'unavailable';
  primaryUsed?: number;
  primaryWindowMins?: number;
  primaryResetsAt?: number;
  secondaryUsed?: number;
  secondaryWindowMins?: number;
  secondaryResetsAt?: number;
  plan?: string;
  reason?: string;
  at: number;
  stale?: boolean;
}

/** 请网关查询一次额度。fallback=true：没有网关或网关版本过旧，需要直接运行查询脚本。 */
export const readGatewayQuota = (ssh: SshSupervisor, prefix: string) =>
  runPython<{ quota?: GatewayQuota | null; fallback?: boolean; error?: string }>(ssh, gatewayQuotaScript, { prefix, timeoutMs: 90_000 });

/** SmartRouter 网关当前运行/排队数（root 直连管理通道，不启动 Node，适合频繁轮询）。 */
export const readGatewayRuntime = (ssh: SshSupervisor, prefix: string) => runPython<GatewayRuntime>(ssh, gatewayRuntimeScript, { prefix, timeoutMs: 15_000 });
