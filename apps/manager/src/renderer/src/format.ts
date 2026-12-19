export function bytes(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

export function ago(at?: number): string {
  if (!at) return '';
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  return `${Math.round(s / 3600)} 小时前`;
}

export const STATE_TEXT: Record<string, { text: string; color: string; badge: 'success' | 'processing' | 'warning' | 'error' | 'default' }> = {
  ready: { text: '已连接', color: 'green', badge: 'success' },
  connecting: { text: '连接中', color: 'blue', badge: 'processing' },
  reconnecting: { text: '重连中', color: 'orange', badge: 'warning' },
  blocked: { text: '需要处理', color: 'red', badge: 'error' },
  idle: { text: '未连接', color: 'default', badge: 'default' },
};

/** 额度窗口长度（分钟）的叫法，例如 300 → "5 小时"、10080 → "本周"。 */
export function windowLabel(mins: number | undefined, fallback: string): string {
  if (!mins) return fallback;
  if (mins === 7 * 1440) return '本周';
  if (mins % 1440 === 0) return `${mins / 1440} 天`;
  if (mins % 60 === 0) return `${mins / 60} 小时`;
  return `${mins} 分钟`;
}

/** 额度重置时间：当天只显示时刻，其他日子带上月/日；已过则提示待刷新。 */
export function resetText(at?: number): string {
  if (!at) return '';
  if (at <= Date.now()) return '已重置';
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? `${hm} 重置` : `${d.getMonth() + 1}/${d.getDate()} ${hm} 重置`;
}

/** 距重置还有多久，例如"3 小时 12 分后"。 */
export function untilText(at?: number): string {
  if (!at) return '';
  const m = Math.round((at - Date.now()) / 60_000);
  if (m <= 0) return '已到重置时间，刷新后显示新额度';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return `${d ? `${d} 天 ` : ''}${h ? `${h} 小时 ` : ''}${m % 60} 分后重置`;
}
