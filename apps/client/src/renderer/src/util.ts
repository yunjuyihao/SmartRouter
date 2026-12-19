export const cleanError = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');


export function shortJson(value: unknown, limit = 4000): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  return text.length > limit ? text.slice(0, limit) + `\n…（共 ${text.length} 字，已截断）` : text;
}

/** 工具调用的一行摘要，例如 Bash 的命令、Read 的路径。 */
export function toolSummary(_name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? i.query;
  return typeof pick === 'string' ? pick.split('\n')[0]!.slice(0, 120) : '';
}

/** 额度重置时间：当天只显示时刻，其他日子带上月/日。 */
export function resetText(at?: number): string {
  if (!at) return '';
  if (at <= Date.now()) return '已重置';
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

/** 距重置还有多久，例如"3 小时 12 分后重置"。 */
export function untilText(at?: number): string {
  if (!at) return '';
  const m = Math.round((at - Date.now()) / 60_000);
  if (m <= 0) return '已到重置时间';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return `${d ? `${d} 天 ` : ''}${h ? `${h} 小时 ` : ''}${m % 60} 分后重置`;
}
