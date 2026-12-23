import { readFileSync } from 'node:fs';
import type { MemoryUse } from './admission.js';

/** 解析 /proc/meminfo。已用 = 总量 - 可用（系统缓存不算已用），与管理端显示的内存占用同一算法 */
export function parseMeminfo(text: string): MemoryUse | undefined {
  const bytes = (name: string) => {
    const m = text.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'));
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const total = bytes('MemTotal');
  const available = bytes('MemAvailable');
  if (!total || available === undefined) return undefined;
  return { usedBytes: Math.max(0, total - available), totalBytes: total };
}

/** 整机内存占用；读不到（非 Linux）时返回 undefined */
export function systemMemory(): MemoryUse | undefined {
  try {
    return parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    return undefined;
  }
}
