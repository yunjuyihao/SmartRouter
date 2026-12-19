// 移植自 smarttree（src/renderer/src/components/UsageRing.tsx）：输入栏里的上下文小圆环，数字放在提示里；
// 空闲时点一下等于发送 /compact 压缩对话。
// 手机上没有悬停：第一次点弹出说明，说明开着时再点一次才压缩，点别处收起说明。
import { Spin, Tooltip } from 'antd';
import { useEffect, useRef, useState } from 'react';

const SIZE = 18;
const STROKE = 2;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** 超过这个比例圆环变红：快到上限，Claude 会自动压缩 */
const WARN_RATIO = 0.85;

export function UsageRing({ used, limit, onCompact, compacting, note }: { used: number; limit: number; onCompact?: () => void; compacting?: boolean; note?: string }) {
  const mobile = window.claudefans.platform === 'mobile';
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!mobile || !open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [mobile, open]);
  const tap = () => {
    if (!open) return setOpen(true);
    setOpen(false);
    onCompact?.();
  };
  const tokens = Math.max(0, Math.round(used));
  const bounded = limit > 0;
  const percent = bounded ? Math.round((tokens / limit) * 100) : 0;
  const ratio = bounded ? Math.min(1, tokens / limit) : 0;
  const color = bounded && ratio >= WARN_RATIO ? '#d1604a' : 'var(--text-3)';
  const title = (
    <div style={{ fontSize: 12, lineHeight: 1.65 }}>
      <div>上下文已用约 {tokens.toLocaleString()} tokens</div>
      <div>{bounded ? `上限 ${limit.toLocaleString()} tokens（${percent}%）` : '上限未知'}</div>
      {bounded && <div>剩余约 {Math.max(0, limit - tokens).toLocaleString()} tokens</div>}
      {note && <div>{note}</div>}
      {onCompact && <div>{compacting ? '正在压缩对话…' : mobile ? '再点一次圆环立即压缩对话（/compact）' : '点击立即压缩对话（/compact）'}</div>}
    </div>
  );
  const label = `上下文已用约 ${tokens} tokens${bounded ? `，上限 ${limit}，占 ${percent}%` : ''}${onCompact ? '；按下可压缩对话' : ''}`;
  const ring = (
    <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
      <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke="var(--border)" strokeWidth={STROKE} />
      {bounded && (
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke={color}
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={`${CIRCUMFERENCE * ratio} ${CIRCUMFERENCE}`}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          style={{ transition: 'stroke-dasharray 240ms ease, stroke 240ms ease' }}
        />
      )}
    </svg>
  );
  if (mobile) {
    return (
      <Tooltip title={title} placement="topRight" open={open} trigger={[]}>
        <span ref={box} style={{ display: 'inline-flex' }}>
          <button type="button" className="usage-ring usage-ring-button" aria-label={label} disabled={compacting} onClick={tap}>
            {compacting ? <Spin size="small" /> : ring}
          </button>
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip title={title} placement="topRight">
      {onCompact ? (
        <button type="button" className="usage-ring usage-ring-button" aria-label={label} disabled={compacting} onClick={onCompact}>
          {compacting ? <Spin size="small" /> : ring}
        </button>
      ) : (
        <span className="usage-ring" tabIndex={0} aria-label={label}>
          {ring}
        </span>
      )}
    </Tooltip>
  );
}
