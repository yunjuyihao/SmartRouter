import { ReloadOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Popconfirm, Tag, Tooltip } from 'antd';
import { useState, type ReactNode } from 'react';
import type { ServerView } from '@shared/types';
import { STATE_TEXT, ago, bytes, resetText, untilText, windowLabel } from '../format';
import { DeployDrawer } from './DeployDrawer';
import { MaintenanceDrawer } from './MaintenanceDrawer';
import { ServerDialog } from './ServerDialog';

const api = window.claudefans;
const clean = (e: unknown) => String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 单台服务器：第一行是身份、状态与全部按钮，第二行是全部指标。 */
export function ServerPanel({ server }: { server: ServerView }) {
  const { message, modal } = AntApp.useApp();
  const [editing, setEditing] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [maintaining, setMaintaining] = useState(false);
  const s = server;
  const state = STATE_TEXT[s.ssh.state] ?? STATE_TEXT.idle!;
  const offline = s.ssh.state !== 'ready';
  const run = (fn: () => Promise<unknown>) => fn().catch((e) => message.error(clean(e)));
  const r = s.resources.value;
  const memPct = r ? Math.round((100 * r.memoryUsedBytes) / r.memoryTotalBytes) : undefined;
  const diskPct = r && r.diskTotalBytes > 0 ? Math.round((100 * r.diskUsedBytes) / r.diskTotalBytes) : undefined;
  const cq = s.codexQuota.value;
  // Antigravity 按模型分组（Gemini、Claude and GPT）；服务器上没有 agy 时没有这几项
  const ag = s.agyQuota?.value?.groups ?? [];
  const loss = s.network.lossPercent;

  return (
    <div className="server-panel">
      <div className="sp-row">
        <span className="sp-title">#{s.index} {s.username}@{s.host}{s.port !== 22 ? `:${s.port}` : ''}</span>
        <Tag color={state.color} style={{ marginInlineEnd: 0 }}>{state.text}</Tag>
        <span className="sp-sub">
          {s.ssh.state === 'reconnecting' && s.ssh.error ? `${s.ssh.error.message}（第 ${s.ssh.attempts} 次重试）` : s.facts.value ? `${s.facts.value.osName} · ${s.facts.value.hostname}` : ''}
        </span>
        <span className="sp-spacer" />
        <Button size="small" type="primary" disabled={offline} onClick={() => setDeploying(true)}>部署模块</Button>
        <Button size="small" disabled={offline} onClick={() => setMaintaining(true)}>维护模块</Button>
        <Button size="small" onClick={() => run(() => api.reconnect(s.id))}>重连</Button>
        <Button size="small" onClick={() => setEditing(true)}>修改登录信息</Button>
        <Popconfirm title="移除这台服务器？" description="只删除本机保存的登录信息，不会改动服务器。" okText="移除" okButtonProps={{ danger: true }} onConfirm={() => run(() => api.removeServer(s.id))}>
          <Button size="small" danger>移除</Button>
        </Popconfirm>
      </div>

      <div className={`sp-row sp-metrics${offline ? ' stale' : ''}`}>
        <Metric label={`延迟·${s.network.method === 'icmp' ? 'ICMP' : 'TCP'}`} tip={`最近 ${s.network.samples} 次探测`}>
          {s.network.latencyMs === null ? <span className="bad">超时</span> : `${s.network.latencyMs} ms`}
        </Metric>
        <Metric label="丢包" tip={`最近 ${s.network.samples} 次探测`}>
          {loss === null ? '—' : <span className={loss >= 10 ? 'bad' : undefined}>{loss}%</span>}
        </Metric>
        <Metric
          label="IP 纯净度"
          tip={s.egress.value ? `出口 ${s.egress.value.ip} ${s.egress.value.location}${s.egress.value.subnetScore ? '（按网段评分）' : ''} · ${ago(s.egress.at)}` : s.egress.error}
        >
          {s.egress.value?.score != null ? `${s.egress.value.score}/100` : s.egress.loading ? '检测中' : '—'}
        </Metric>
        <Metric label="CPU">{r ? `${r.cpuPercent}%` : '—'}</Metric>
        <Metric label="内存" tip={r ? `${bytes(r.memoryUsedBytes)} / ${bytes(r.memoryTotalBytes)}` : s.resources.error}>
          <MiniBar percent={memPct} invert /> {memPct === undefined ? '—' : `${memPct}%`}
        </Metric>
        <Metric label="硬盘" tip={r ? `系统盘已用 ${bytes(r.diskUsedBytes)} / 共 ${bytes(r.diskTotalBytes)}，剩余 ${bytes(r.diskTotalBytes - r.diskUsedBytes)}` : s.resources.error}>
          <MiniBar percent={diskPct} invert /> {diskPct === undefined ? '—' : <span className={diskPct >= 90 ? 'bad' : undefined}>{diskPct}%</span>}
        </Metric>
        <Metric label="网关" tip={gatewayTip(s.gateway)}>
          <GatewayLoad g={s.gateway} />
        </Metric>
        <Metric label="Claude 5 小时" tip={quotaTip(s, s.quota.value?.fiveHourResetsAt)}>
          <QuotaMini used={s.quota.value?.fiveHourUsed} resetsAt={s.quota.value?.fiveHourResetsAt} sampledAt={s.quota.at} />
        </Metric>
        <Metric label="Claude 本周" tip={quotaTip(s, s.quota.value?.sevenDayResetsAt)}>
          <QuotaMini used={s.quota.value?.sevenDayUsed} resetsAt={s.quota.value?.sevenDayResetsAt} sampledAt={s.quota.at} />
        </Metric>
        <Metric label={`Codex ${windowLabel(cq?.primaryWindowMins, '5 小时')}`} tip={codexTip(s, cq?.primaryResetsAt)}>
          <QuotaMini used={cq?.primaryUsed} resetsAt={cq?.primaryResetsAt} sampledAt={s.codexQuota.at} />
        </Metric>
        <Metric label={`Codex ${windowLabel(cq?.secondaryWindowMins, '本周')}`} tip={codexTip(s, cq?.secondaryResetsAt)}>
          <QuotaMini used={cq?.secondaryUsed} resetsAt={cq?.secondaryResetsAt} sampledAt={s.codexQuota.at} />
        </Metric>
        {ag.flatMap((g) => {
          const name = g.name.replace(/ and /g, '/');
          return [
            <Metric key={`${g.name}-5h`} label={`AG ${name} 5 小时`} tip={agyTip(s, g.name, g.fiveHourResetsAt)}>
              <QuotaMini used={g.fiveHourUsed} resetsAt={g.fiveHourResetsAt} sampledAt={s.agyQuota.at} />
            </Metric>,
            <Metric key={`${g.name}-week`} label={`AG ${name} 本周`} tip={agyTip(s, g.name, g.weeklyResetsAt)}>
              <QuotaMini used={g.weeklyUsed} resetsAt={g.weeklyResetsAt} sampledAt={s.agyQuota.at} />
            </Metric>,
          ];
        })}
        <Tooltip title={ag.length ? '刷新 Claude、Codex 和 Antigravity 额度' : '刷新 Claude 和 Codex 额度'}>
          <Button size="small" type="text" icon={<ReloadOutlined spin={s.quota.loading} />} disabled={offline} onClick={() => run(() => api.refresh(s.id, 'quota'))} />
        </Tooltip>
      </div>

      <BlockedNotice server={s} onEdit={() => setEditing(true)} confirm={modal.confirm} run={run} />

      <DeployDrawer server={s} open={deploying} onClose={() => setDeploying(false)} />
      <MaintenanceDrawer server={s} open={maintaining} onClose={() => setMaintaining(false)} />
      <ServerDialog
        open={editing}
        title={`修改 #${s.index} 的登录信息`}
        initial={{ host: s.host, port: s.port, username: s.username }}
        onCancel={() => setEditing(false)}
        onSubmit={async (input) => {
          await api.updateLogin(s.id, input);
          setEditing(false);
        }}
      />
    </div>
  );
}

function Metric({ label, tip, children }: { label: string; tip?: ReactNode; children: ReactNode }) {
  const body = (
    <span className="metric">
      <span className="metric-label">{label}</span>
      <span className="metric-value">{children}</span>
    </span>
  );
  return tip ? <Tooltip title={tip}>{body}</Tooltip> : body;
}

/** 迷你进度条：invert=true 时数值越高越红（内存），否则数值越低越红（剩余额度）。 */
function MiniBar({ percent, invert }: { percent?: number; invert?: boolean }) {
  const p = percent ?? 0;
  const good = invert ? 100 - p : p;
  const color = percent === undefined ? 'transparent' : good > 50 ? '#52c41a' : good > 20 ? '#faad14' : '#f5222d';
  return (
    <span className="mini-bar">
      <i style={{ width: `${p}%`, background: color }} />
    </span>
  );
}

function QuotaMini({ used, resetsAt, sampledAt = 0 }: { used?: number; resetsAt?: number; sampledAt?: number }) {
  // 已过重置时间、数值还是重置前采样的：额度必然已恢复，先按满额显示，等下一次刷新
  const reset = typeof resetsAt === 'number' && resetsAt <= Date.now() && sampledAt < resetsAt;
  const left = reset ? 100 : used === undefined ? undefined : Math.max(0, Math.min(100, Math.round(100 - used)));
  return (
    <>
      <MiniBar percent={left} /> {left === undefined ? '—' : `${left}%`}
      {resetsAt ? <span className="metric-sub">{resetText(resetsAt)}</span> : null}
    </>
  );
}

function quotaTip(s: ServerView, resetsAt?: number) {
  if (s.quota.error) return s.quota.error;
  if (!s.quota.at) return '还没有查询过：点右边的刷新按钮查询一次（不会自动查询）';
  return (
    <>
      <div>Claude 剩余额度 · 更新于 {ago(s.quota.at)}</div>
      {resetsAt ? <div>{new Date(resetsAt).toLocaleString()} · {untilText(resetsAt)}</div> : null}
    </>
  );
}

const PLAN_NAMES: Record<string, string> = { plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', go: 'Go', free: 'Free' };

function codexTip(s: ServerView, resetsAt?: number) {
  const c = s.codexQuota;
  if (!c.at) return c.error ?? '还没有查询过：点右边的刷新按钮查询一次（不会自动查询）';
  const plan = c.value?.plan ? `（${PLAN_NAMES[c.value.plan] ?? c.value.plan}）` : '';
  return (
    <>
      <div>Codex 剩余额度{plan} · 更新于 {ago(c.at)}</div>
      {resetsAt ? <div>{new Date(resetsAt).toLocaleString()} · {untilText(resetsAt)}</div> : null}
      {c.error ? <div>{c.error}</div> : null}
    </>
  );
}

function agyTip(s: ServerView, group: string, resetsAt?: number) {
  const g = s.agyQuota;
  return (
    <>
      <div>Antigravity（{group} 模型）剩余额度 · 更新于 {ago(g.at)}</div>
      {resetsAt ? <div>{new Date(resetsAt).toLocaleString()} · {untilText(resetsAt)}</div> : null}
      {g.error ? <div>{g.error}</div> : null}
    </>
  );
}

function GatewayLoad({ g }: { g: ServerView['gateway'] }) {
  const v = g.value;
  if (!v) return <>—</>;
  if (!v.installed) return <span className="metric-sub">未安装</span>;
  if (v.error || v.active === undefined) return <span className="bad">无响应</span>;
  // 网关 0.28.0 起 Claude、Codex 分开算并发（0.35.0 起还有 Antigravity）：任意一类满了就提示；更早的网关只有合算的总数
  const b = v.byProvider;
  const l = v.limits;
  const agyFull = Boolean(b?.agy && l?.agyTotal !== undefined && b.agy.active >= l.agyTotal);
  const full = l && (b && l.codexTotal !== undefined ? b.claude.active >= l.total || b.codex.active >= l.codexTotal || agyFull : v.active >= l.total);
  return (
    <>
      <span className={full ? 'warn' : undefined}>运行 {v.active}</span>
      <span className={v.queued ? 'warn' : undefined}>排队 {v.queued ?? 0}</span>
    </>
  );
}

function gatewayTip(g: ServerView['gateway']) {
  const v = g.value;
  if (!v) return g.error;
  if (!v.installed) return '这台服务器还没有安装 SmartRouter 网关';
  if (v.error) return v.error;
  const l = v.limits;
  return (
    <>
      <div>SmartRouter 网关正在运行与排队的对话 · 更新于 {ago(g.at)}</div>
      {v.byProvider ? (
        <div>
          Claude 运行 {v.byProvider.claude.active} · 排队 {v.byProvider.claude.queued}；Codex 运行 {v.byProvider.codex.active} · 排队 {v.byProvider.codex.queued}
          {v.byProvider.agy ? `；Antigravity 运行 ${v.byProvider.agy.active} · 排队 ${v.byProvider.agy.queued}` : ''}
        </div>
      ) : null}
      {l && l.codexTotal !== undefined ? (
        <div>
          Claude 并发 {l.total}（每 Key {l.perKey}）· Codex 并发 {l.codexTotal}（每 Key {l.codexPerKey}）
          {l.agyTotal !== undefined ? ` · Antigravity 并发 ${l.agyTotal}（每 Key ${l.agyPerKey}）` : ''} · 排队上限 {l.queue}
        </div>
      ) : l ? (
        <div>总并发 {l.total} · 每 Key 并发 {l.perKey} · 排队上限 {l.queue}</div>
      ) : null}
    </>
  );
}

function BlockedNotice({
  server: s,
  onEdit,
  confirm,
  run,
}: {
  server: ServerView;
  onEdit(): void;
  confirm: ReturnType<typeof AntApp.useApp>['modal']['confirm'];
  run(fn: () => Promise<unknown>): void;
}) {
  if (s.ssh.state !== 'blocked' || !s.ssh.error) return null;
  const e = s.ssh.error;
  if (e.code === 'hostkey_unknown' && e.fingerprint) {
    return (
      <Alert
        type="info"
        showIcon
        message="首次连接，请核对服务器指纹"
        description={
          <>
            <div className="mono">{e.fingerprint}</div>
            <div>可在服务商控制台执行 <span className="mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</span> 对照。</div>
          </>
        }
        action={<Button type="primary" onClick={() => run(() => api.trustHostKey(s.id, e.fingerprint!))}>信任并连接</Button>}
      />
    );
  }
  if (e.code === 'hostkey_changed' && e.fingerprint) {
    return (
      <Alert
        type="error"
        showIcon
        message="服务器指纹已变化，已停止连接"
        description={
          <>
            <div>如果你没有重装这台服务器，连接可能被劫持，请勿继续。</div>
            <div className="mono">原指纹：{e.previous}</div>
            <div className="mono">新指纹：{e.fingerprint}</div>
          </>
        }
        action={
          <Button
            danger
            onClick={() =>
              confirm({
                title: '确认已重装服务器？',
                content: '信任新指纹后将用新指纹替换原记录。',
                okText: '信任新指纹',
                okButtonProps: { danger: true },
                onOk: () => api.trustHostKey(s.id, e.fingerprint!),
              })
            }
          >
            我已重装，信任新指纹
          </Button>
        }
      />
    );
  }
  return (
    <Alert
      type="error"
      showIcon
      message={e.message}
      action={e.code === 'auth' ? <Button onClick={onEdit}>修改登录信息</Button> : undefined}
    />
  );
}
