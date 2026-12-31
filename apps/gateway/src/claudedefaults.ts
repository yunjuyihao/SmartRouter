import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * 服务器上所有 Claude 项目的默认值（工作用户的 ~/.claude/settings.json）：上下文到 300k 时自动压缩，提示缓存 5 分钟。
 * 0.50.0 起由网关启动时补上（以前在部署模块"安装 Claude Code"里写）。只补没有的项，改过的保留。
 *
 * 第三项默认值"压缩后裁剪对话记录"（CLAUDE_CODE_TRANSCRIPT_LOCAL_GC）写在这里不起作用，
 * 必须在启动 Claude 的环境变量里，由网关安装器设到 CloudCLI 服务上，见 vps/gateway/install_gateway.py。
 */
export const CLAUDE_DEFAULTS = { autoCompactWindow: 300_000, promptCacheTtl: '5m' };

/** 返回这次补上的项。文件不是有效的 JSON 对象时抛错，不改动它。 */
export function applyClaudeDefaults(path = join(homedir(), '.claude', 'settings.json')): string[] {
  const exists = existsSync(path);
  const raw = exists ? readFileSync(path, 'utf8') : '';
  const settings = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('格式不对');
  const missing = Object.entries(CLAUDE_DEFAULTS).filter(([name]) => !(name in settings));
  if (!missing.length) return [];
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.smartrouter-tmp';
  writeFileSync(temp, JSON.stringify({ ...settings, ...Object.fromEntries(missing) }, null, 2) + '\n', { mode: exists ? statSync(path).mode & 0o777 : 0o600 });
  renameSync(temp, path);
  return missing.map(([name]) => name);
}
