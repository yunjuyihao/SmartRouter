import type { GatewayLimits, GatewayLoadByProvider } from '@shared/types';

/** 正在运行的对话数 / 并发上限，Claude、Codex、agy 分开显示（网关 0.28.0 起分开算）；更早的网关只有合算的总数 */
export function LoadText({ load }: { load: { active?: number; queued?: number; limits?: GatewayLimits; byProvider?: GatewayLoadByProvider; memoryWaiting?: number | null } }) {
  const { byProvider: b, limits: l } = load;
  if (!b || !l || l.codexTotal === undefined) {
    return (
      <>
        <span className={l && (load.active ?? 0) >= l.total ? 'warn' : undefined}>运行 {load.active ?? 0}{l ? `/${l.total}` : ''}</span>
        <span className={load.queued ? 'warn' : undefined}>排队 {load.queued ?? 0}</span>
      </>
    );
  }
  const items: Array<[string, { active: number; queued: number }, number]> = [
    ['Claude', b.claude, l.total],
    ['Codex', b.codex, l.codexTotal],
  ];
  if (b.agy && l.agyTotal !== undefined) items.push(['agy', b.agy, l.agyTotal]);
  return (
    <span className="load-text">
      {items.map(([name, v, max]) => (
        <span key={name} className={v.active >= max || v.queued ? 'warn' : undefined}>
          {name} {v.active}/{max}{v.queued ? `（排队 ${v.queued}）` : ''}
        </span>
      ))}
      {load.memoryWaiting ? <span className="bad">内存紧张</span> : null}
    </span>
  );
}
