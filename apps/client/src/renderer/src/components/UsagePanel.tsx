import { Alert, Drawer, Segmented, Spin, Table, Tooltip, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { UsageSummary, UsageTotals } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;

export const yuan = (v: number) => `¥${v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(3)}`;
export const tokens = (v: number) => (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(v));
const allTokens = (t: UsageTotals) => t.input + t.output + t.cacheRead + t.cacheWrite;

/** 这把 Key 的用量：Claude、Codex、Antigravity 分开统计，各按官方 API 标准价折算，1 美元 = 7 元（Codex 折算需要网关 0.26.0，Antigravity 需要 0.35.0）。 */
export function UsagePanel({ open, onClose }: { open: boolean; onClose(): void }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<UsageSummary>();
  const [error, setError] = useState<string>();
  const [which, setWhich] = useState<'claude' | 'codex' | 'agy'>('claude');
  useEffect(() => {
    if (!open) return;
    setError(undefined);
    cf.api.usage(days).then(setData, (e) => setError(cleanError(e)));
  }, [open, days]);

  const codex = which === 'codex' && Boolean(data?.codex);
  const agy = which === 'agy' && Boolean(data?.agy);
  const view = codex ? data?.codex : agy ? data?.agy : data;
  // 旧网关没有的那一家不出现在切换里
  const tabs = [
    { label: 'Claude', value: 'claude' },
    ...(data?.codex ? [{ label: 'Codex', value: 'codex' }] : []),
    ...(data?.agy ? [{ label: 'Antigravity', value: 'agy' }] : []),
  ];
  const amount = (t: UsageTotals) => t.costCny;
  const max = Math.max(...(view?.byDay.map(amount) ?? [0]), 0.0001);
  return (
    <Drawer open={open} onClose={onClose} title="Token 用量" width={640} destroyOnHidden>
      {error && <Alert type="error" showIcon message={error} />}
      {!data && !error && <Spin style={{ display: 'block', margin: 40 }} />}
      {tabs.length > 1 && (
        <Segmented block style={{ marginBottom: 16 }} value={which} onChange={(v) => setWhich(v as 'claude' | 'codex' | 'agy')} options={tabs} />
      )}
      {data?.indexing !== undefined && <Alert type="info" showIcon style={{ marginBottom: 16 }} message={`服务器正在统计以前的用量（${data.indexing}%），下面的数字会偏少，过几分钟再看`} />}
      {data && view && (
        <>
          <div className="usage-cards">
            {[
              ['今日', view.today],
              ['近 7 天', view.last7],
              [`近 ${data.days} 天`, view.totals],
            ].map(([label, t]) => (
              <div className="usage-card" key={label as string}>
                <div className="label">{label as string}</div>
                <div className="value">{yuan((t as UsageTotals).costCny)}</div>
                <div className="sub">{`${tokens(allTokens(t as UsageTotals))} tokens · ${(t as UsageTotals).requests} 次`}</div>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', margin: '20px 0 4px' }}>
            <Typography.Text strong style={{ flex: 1 }}>每日费用</Typography.Text>
            <Segmented size="small" value={days} onChange={(v) => setDays(Number(v))} options={[{ label: '7 天', value: 7 }, { label: '30 天', value: 30 }, { label: '90 天', value: 90 }]} />
          </div>
          <div className="bars">
            {view.byDay.map((d, i) => (
              <Tooltip key={d.date} title={`${d.date}：${yuan(d.costCny)} · ${tokens(allTokens(d))} tokens · ${d.requests} 次`}>
                <div className="bar" style={{ height: `${(100 * amount(d)) / max}%`, animationDelay: `${i * 12}ms` }} />
              </Tooltip>
            ))}
          </div>
          <div className="bar-axis">
            <span>{view.byDay[0]?.date.slice(5)}</span>
            <span>{view.byDay[view.byDay.length - 1]?.date.slice(5)}</span>
          </div>
          <Typography.Text strong style={{ display: 'block', margin: '20px 0 8px' }}>按模型</Typography.Text>
          <Table
            size="small"
            rowKey="model"
            pagination={false}
            dataSource={view.byModel}
            locale={{ emptyText: '这段时间还没有用量' }}
            columns={[
              { title: '模型', dataIndex: 'model' },
              { title: '输入', render: (_, m) => tokens(m.input) },
              { title: '输出', render: (_, m) => tokens(m.output) },
              { title: '缓存读', render: (_, m) => tokens(m.cacheRead) },
              { title: '缓存写', render: (_, m) => tokens(m.cacheWrite) },
              { title: '费用', render: (_, m) => (m.priced ? yuan(m.costCny) : '未知价格') },
            ]}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 16, fontSize: 12 }}>
            {codex
              ? `按 OpenAI 官方 API 标准价折算，汇率固定为 1 美元 = ${data.rate} 元。只统计这把 Key 名下的项目。Codex 实际使用服务器上登录的 ChatGPT 订阅，并不按此计费，这里的数字用于了解用量规模。`
              : agy
              ? `经 Antigravity 使用的 Gemini 模型按 Gemini API、Claude 模型按 Claude API 的官方标准价折算（汇率固定为 1 美元 = ${data.rate} 元）。只统计这把 Key 名下的项目。Antigravity 实际使用服务器上登录的 Google 账号额度，并不按此计费，这里的数字用于了解用量规模。`
              : `按 Claude 官方 API 标准价折算，汇率固定为 1 美元 = ${data.rate} 元。只统计这把 Key 名下的项目。使用 Claude 订阅时实际并不按此计费，这里的数字用于了解用量规模。`}
          </Typography.Paragraph>
        </>
      )}
    </Drawer>
  );
}
