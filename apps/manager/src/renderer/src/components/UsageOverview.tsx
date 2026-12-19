import { ClaudeFilled, GeminiFilled, OpenAIOutlined } from '@ant-design/icons';
import { Alert, Card, Empty, Modal, Segmented, Space, Spin, Tag, Tooltip, Typography } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import type { GatewayUsageView, ServerView, UsageTotals } from '@shared/types';

const api = window.claudefans;
const yuan = (v: number) => `¥${v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(3)}`;
const tok = (v: number) => (v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(v));
const all = (t: { input: number; output: number; cacheRead: number; cacheWrite: number }) => t.input + t.output + t.cacheRead + t.cacheWrite;
const pct = (v: number) => (v >= 0.995 ? '100%' : v > 0 && v < 0.001 ? '<0.1%' : `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`);

/** 模型的固定配色（按全部服务器里的总费用排序后依次取，换口径、换服务器都不变色）；超出的归入"其他"。 */
const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
const OTHER = '#bfbfbf';

type Provider = 'claude' | 'codex' | 'agy';
type ModelRow = UsageTotals & { model: string; priced: boolean };
type Basis = 'cost' | 'tokens';

interface Row {
  server: ServerView;
  data?: GatewayUsageView;
  error?: string;
}

const models = (data: GatewayUsageView | undefined, p: Provider): ModelRow[] => (p === 'claude' ? data?.byModel : p === 'codex' ? data?.codex?.byModel : data?.agy?.byModel) ?? [];

/** 每个服务商下，按全部服务器的总费用（同价再按 token）给模型排序，前几个分到固定颜色。 */
function colorMap(rows: Row[], p: Provider): Map<string, string> {
  const sum = new Map<string, { cost: number; tokens: number }>();
  for (const r of rows)
    for (const m of models(r.data, p)) {
      const s = sum.get(m.model) ?? { cost: 0, tokens: 0 };
      s.cost += m.costCny;
      s.tokens += all(m);
      sum.set(m.model, s);
    }
  const order = [...sum.entries()].sort((a, b) => b[1].cost - a[1].cost || b[1].tokens - a[1].tokens).map(([m]) => m);
  return new Map(order.slice(0, SERIES.length).map((m, i) => [m, SERIES[i]!]));
}

/** 全部服务器的用量构成：每台服务器分 Claude Code、Codex 和 Antigravity，看各模型的占比和缓存命中（按官方 API 标准价，1 美元 = 7 元）。 */
export function UsageOverview({ open, servers, onClose }: { open: boolean; servers: ServerView[]; onClose(): void }) {
  const [days, setDays] = useState(30);
  const [basis, setBasis] = useState<Basis>('cost');
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    if (!open) return;
    setRows(servers.map((server) => ({ server })));
    for (const server of servers) {
      if (server.ssh.state !== 'ready') {
        setRows((rs) => rs.map((r) => (r.server.id === server.id ? { ...r, error: 'SSH 未连接' } : r)));
        continue;
      }
      api.gateway.usage(server.id, days).then(
        (data) => setRows((rs) => rs.map((r) => (r.server.id === server.id ? { ...r, data, error: undefined } : r))),
        (e) => setRows((rs) => rs.map((r) => (r.server.id === server.id ? { ...r, error: String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') } : r))),
      );
    }
  }, [open, days]);
  const cost = (d?: GatewayUsageView) => (d ? d.totals.costCny + (d.codex?.totals.costCny ?? 0) + (d.agy?.totals.costCny ?? 0) : 0);
  const todayCost = (d?: GatewayUsageView) => (d ? d.today.costCny + (d.codex?.today.costCny ?? 0) + (d.agy?.today.costCny ?? 0) : 0);
  const total = rows.reduce((s, r) => s + cost(r.data), 0);
  const today = rows.reduce((s, r) => s + todayCost(r.data), 0);
  const colors = { claude: colorMap(rows, 'claude'), codex: colorMap(rows, 'codex'), agy: colorMap(rows, 'agy') };
  return (
    <Modal open={open} title="用量统计（全部服务器）" onCancel={onClose} footer={null} width={1120} destroyOnHidden>
      <Space style={{ marginBottom: 12 }} size="large" wrap>
        <Segmented value={days} onChange={(v) => setDays(Number(v))} options={[{ label: '近 7 天', value: 7 }, { label: '近 30 天', value: 30 }, { label: '近 90 天', value: 90 }]} />
        <Segmented value={basis} onChange={(v) => setBasis(v as Basis)} options={[{ label: '按费用占比', value: 'cost' }, { label: '按 Token 占比', value: 'tokens' }]} />
        <Typography.Text>合计 <b>{yuan(total)}</b></Typography.Text>
        <Typography.Text>今日 <b>{yuan(today)}</b></Typography.Text>
      </Space>
      <div className="uo-list">
        {rows.map((r) => (
          <Card
            key={r.server.id}
            size="small"
            title={`#${r.server.index} ${r.server.host}`}
            extra={r.data && <Typography.Text type="secondary">合计 <b style={{ color: 'rgba(0,0,0,.88)' }}>{yuan(cost(r.data))}</b> · 今日 {yuan(todayCost(r.data))}</Typography.Text>}
          >
            {r.error ? (
              <Typography.Text type="secondary">{/admin|op|未知管理操作/.test(r.error) ? '网关需更新到 0.4.0' : r.error}</Typography.Text>
            ) : !r.data ? (
              <Spin size="small" />
            ) : (
              <div className="uo-providers">
                <ProviderBlock name="Claude Code" icon={<ClaudeFilled style={{ color: '#d97757' }} />} totals={r.data.totals} byModel={r.data.byModel} colors={colors.claude} basis={basis} />
                {r.data.codex ? (
                  <ProviderBlock name="Codex" icon={<OpenAIOutlined />} totals={r.data.codex.totals} byModel={r.data.codex.byModel ?? []} colors={colors.codex} basis={basis} />
                ) : (
                  <div className="uo-provider">
                    <div className="uo-head"><OpenAIOutlined /> <b>Codex</b></div>
                    <Typography.Text type="secondary">网关更新后才能统计 Codex</Typography.Text>
                  </div>
                )}
                {r.data.agy ? (
                  <ProviderBlock name="Antigravity" icon={<GeminiFilled style={{ color: '#4a8af4' }} />} totals={r.data.agy.totals} byModel={r.data.agy.byModel ?? []} colors={colors.agy} basis={basis} />
                ) : (
                  <div className="uo-provider">
                    <div className="uo-head"><GeminiFilled style={{ color: '#4a8af4' }} /> <b>Antigravity</b></div>
                    <Typography.Text type="secondary">网关更新到 0.35.0 后才能统计 Antigravity</Typography.Text>
                  </div>
                )}
              </div>
            )}
          </Card>
        ))}
        {!rows.length && <Empty description="还没有服务器" />}
      </div>
      <Alert
        style={{ marginTop: 12 }}
        type="info"
        showIcon
        message="Claude 按 Anthropic、Codex 按 OpenAI 的官方 API 标准价折算，Antigravity 里的 Gemini 模型按 Google、Claude 模型按 Anthropic 的价格，汇率固定 1 美元 = 7 元。只统计划给各 Key 的项目；实际用的是订阅，并不按此计费。缓存命中率 = 缓存读 ÷ 全部输入（输入 + 缓存读 + 缓存写）。联网搜索、图片生成按次计费、没有 token，只在按费用占比时出现。"
      />
    </Modal>
  );
}

/** 一个服务商（Claude Code、Codex 或 Antigravity）在一台服务器上的用量：总数、缓存命中率、各模型占比。 */
function ProviderBlock({ name, icon, totals, byModel, colors, basis }: { name: string; icon: ReactNode; totals: UsageTotals; byModel: ModelRow[]; colors: Map<string, string>; basis: Basis }) {
  const head = (
    <div className="uo-head">
      {icon} <b>{name}</b>
      <span className="uo-spacer" />
      <b>{yuan(totals.costCny)}</b>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>{tok(all(totals))} tokens · {totals.requests} 次</Typography.Text>
    </div>
  );
  if (!totals.requests)
    return (
      <div className="uo-provider">
        {head}
        <Typography.Text type="secondary">这段时间没有用量</Typography.Text>
      </div>
    );
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const hit = prompt ? totals.cacheRead / prompt : 0;
  const value = (m: UsageTotals) => (basis === 'cost' ? m.costCny : all(m));
  // 颜色跟着模型走：分到颜色的单列，其余合成"其他"
  const named = byModel.filter((m) => colors.has(m.model) && value(m) > 0).sort((a, b) => value(b) - value(a));
  const rest = byModel.filter((m) => !colors.has(m.model) && value(m) > 0);
  const segs = [
    ...named.map((m) => ({ key: m.model, label: m.model, color: colors.get(m.model)!, v: value(m), m, priced: m.priced })),
    ...(rest.length
      ? [{ key: '\0other', label: `其他 ${rest.length} 个`, color: OTHER, v: rest.reduce((s, m) => s + value(m), 0), m: sumTotals(rest), priced: rest.every((m) => m.priced) }]
      : []),
  ];
  const sum = segs.reduce((s, x) => s + x.v, 0);
  return (
    <div className="uo-provider">
      {head}
      <div className="uo-cache">
        <span className="metric-label">缓存命中率</span>
        <b className="uo-hit">{pct(hit)}</b>
        <Tooltip title={`缓存读 ${tok(totals.cacheRead)} / 全部输入 ${tok(prompt)}`}>
          <span className="uo-meter"><i style={{ width: `${hit * 100}%` }} /></span>
        </Tooltip>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          输入 {tok(totals.input)} · 缓存读 {tok(totals.cacheRead)} · 缓存写 {tok(totals.cacheWrite)} · 输出 {tok(totals.output)}
        </Typography.Text>
      </div>
      {sum > 0 ? (
        <>
          <div className="uo-stack">
            {segs.map((s) => (
              <Tooltip key={s.key} title={`${s.label}：${pct(s.v / sum)} · ${yuan(s.m.costCny)} · ${tok(all(s.m))} tokens · ${s.m.requests} 次`}>
                <i style={{ flexGrow: s.v, background: s.color }} />
              </Tooltip>
            ))}
          </div>
          <div className="uo-legend">
            {segs.map((s) => (
              <div key={s.key} className="uo-legend-row">
                <i style={{ background: s.color }} />
                <span className="uo-model">{s.label}{!s.priced && <Tag style={{ marginLeft: 6 }}>未知价格</Tag>}</span>
                <b>{pct(s.v / sum)}</b>
                <span className="uo-val">{basis === 'cost' ? yuan(s.m.costCny) : `${tok(all(s.m))} tokens`}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>{basis === 'cost' ? '这段时间的模型都没有价格' : '这段时间没有 token 用量'}</Typography.Text>
      )}
    </div>
  );
}

function sumTotals(list: UsageTotals[]): UsageTotals {
  const t: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, costUsd: 0, costCny: 0 };
  for (const m of list) {
    t.input += m.input;
    t.output += m.output;
    t.cacheRead += m.cacheRead;
    t.cacheWrite += m.cacheWrite;
    t.requests += m.requests;
    t.costUsd += m.costUsd;
    t.costCny += m.costCny;
  }
  return t;
}
