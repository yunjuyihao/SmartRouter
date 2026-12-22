import { Alert, App as AntApp, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, Popconfirm, Select, Space, Spin, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { CloudLoginView, JobView, ServerInfoView, ServerView } from '@shared/types';
import { JobLog } from './JobLog';

const api = window.claudefans;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 维护模式：更改账密、远程桌面、打开 CloudCLI、检查并更新 Claude Code、检查并更新 GPT 模型、出入口 IP。 */
export function MaintenanceDrawer({ server, open, onClose }: { server: ServerView; open: boolean; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [info, setInfo] = useState<ServerInfoView>();
  const [error, setError] = useState<string>();
  const [job, setJob] = useState<JobView>();
  const [cloud, setCloud] = useState<CloudLoginView>();
  const [busy, setBusy] = useState<string>();

  const load = () => {
    setError(undefined);
    api.ops.inspect(server.id).then((i) => {
      setInfo(i);
      if (i.cloudReady) api.ops.cloudLogin(server.id).then(setCloud, () => undefined);
    }, (e) => setError(clean(e)));
  };
  useEffect(() => {
    if (!open) return;
    load();
    void api.ops.job(server.id).then(setJob);
    return api.ops.onJob((id, j) => {
      if (id !== server.id) return;
      setJob(j);
      if (!j.running) load();
    });
  }, [open, server.id]);

  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) message.success(ok);
    } catch (e) {
      message.error(clean(e));
    } finally {
      setBusy(undefined);
    }
  };
  const running = job?.running ?? false;

  /** 检查并更新 GPT 模型：有新版会重启 CloudCLI，先确认 */
  const updateModels = async () => {
    const active = server.gateway.value?.active ?? 0;
    const ok = await modal.confirm({
      title: '检查并更新 GPT 模型',
      content: (
        <>
          <p>Codex 有新版本时会先升级（下载约 400 MB，几分钟），然后重启 CloudCLI：所有正在进行的对话（Claude 和 Codex）都会中断。没有新版本时只更新模型清单，不重启。</p>
          {active > 0 && <p style={{ color: '#d4380d' }}>这台服务器上现在有 {active} 个对话正在运行。</p>}
        </>
      ),
      okText: '开始',
      cancelText: '取消',
    });
    if (ok) await act('codex', () => api.ops.deploy(server.id, 'codex_models', {}), '已开始检查并更新 GPT 模型');
  };

  return (
    <Drawer open={open} onClose={onClose} title={`#${server.index} ${server.host} · 维护模块`} width={760} destroyOnHidden>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {!info && !error && <Spin />}
      {info && (
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          {!info.statuses.account && <Alert type="warning" showIcon message="这台服务器还没有部署工作用户，请先在部署模块中完成部署。" />}
          <AccountCard info={info} disabled={running || !info.statuses.account} onSubmit={(v) => act('account', () => api.ops.changeAccount(server.id, v), '已开始更新工作用户')} />

          <Card size="small" title="远程桌面">
            <Typography.Paragraph type="secondary">经 SSH 加密隧道连接服务器的 XFCE 桌面，使用 Windows 自带的“远程桌面连接”，自动填入工作用户账号。</Typography.Paragraph>
            <Button type="primary" loading={busy === 'rdp'} disabled={!info.desktopReady} onClick={() => void act('rdp', () => api.ops.rdp(server.id))}>
              打开远程桌面
            </Button>
            {!info.desktopReady && <Typography.Text type="secondary" style={{ marginLeft: 12 }}>请先在部署模块安装虚拟桌面</Typography.Text>}
          </Card>

          <Card size="small" title="CloudCLI 网页界面">
            <Typography.Paragraph type="secondary">经 SSH 加密隧道在本机浏览器打开服务器上的 CloudCLI，不对公网开放。</Typography.Paragraph>
            <Space>
              <Button type="primary" loading={busy === 'cloud'} disabled={!info.cloudReady} onClick={() => void act('cloud', async () => message.info('已打开 ' + (await api.ops.openCloud(server.id))))}>
                打开 CloudCLI
              </Button>
              {!info.cloudReady && <Typography.Text type="secondary">请先在部署模块安装 CloudCLI</Typography.Text>}
            </Space>
            {info.cloudReady && (
              <Descriptions size="small" column={1} style={{ marginTop: 12 }}>
                <Descriptions.Item label="网页用户名">{cloud?.username ? <Typography.Text copyable>{cloud.username}</Typography.Text> : '还没有（在部署模块重新运行“安装 CloudCLI”会自动创建）'}</Descriptions.Item>
                {cloud?.username && (
                  <Descriptions.Item label="网页密码">
                    {cloud.password ? (
                      <Space size={4}>
                        <Input.Password readOnly value={cloud.password} size="small" variant="borderless" style={{ width: 240, paddingLeft: 0 }} />
                        <Typography.Text copyable={{ text: cloud.password }} />
                      </Space>
                    ) : (
                      <Typography.Text type="secondary">{cloud.passwordChanged ? '服务器上保存的密码已经失效（网页上改过密码），请用你改后的密码' : '服务器上没有保存这个密码，是你自己创建账户时设置的'}</Typography.Text>
                    )}
                  </Descriptions.Item>
                )}
              </Descriptions>
            )}
          </Card>

          <Card size="small" title="Claude Code 与 Claude 模型">
            <Typography.Paragraph type="secondary">
              把服务器上的 Claude Code 更新到官方最新版。对话里选的 Opus、Sonnet 会自动用上这一版支持的最新模型。不重启 CloudCLI，正在进行的对话不受影响，下一条消息起用新版。
            </Typography.Paragraph>
            <Space wrap>
              <Button type="primary" loading={busy === 'claude'} disabled={running || !info.statuses.claude} onClick={() => void act('claude', () => api.ops.deploy(server.id, 'claude_update', {}), '已开始检查并更新 Claude Code')}>
                检查并更新 Claude Code
              </Button>
              {!info.statuses.claude && <Typography.Text type="secondary">请先在部署模块运行“安装 Claude Code”</Typography.Text>}
            </Space>
            {info.statuses.claude && info.claudeVersion && (
              <div style={{ marginTop: 8 }}>
                <Typography.Text type="secondary">当前 Claude Code {info.claudeVersion.replace(/\s*\(Claude Code\)$/, '')}</Typography.Text>
              </div>
            )}
          </Card>

          <Card size="small" title="Codex 与 GPT 模型">
            <Typography.Paragraph type="secondary">
              把 CloudCLI 里的 Codex 升级到 npm 上的最新版（CloudCLI 本身不升级），再按服务器上已登录的 Codex 账号实际能用的模型，更新对话里的模型清单。需要先在服务器上以工作用户运行 codex login 登录。
            </Typography.Paragraph>
            <Space wrap>
              <Button type="primary" loading={busy === 'codex'} disabled={running || !info.cloudReady || !info.statuses.codex} onClick={() => void updateModels()}>
                检查并更新 GPT 模型
              </Button>
              {!info.cloudReady ? (
                <Typography.Text type="secondary">请先在部署模块安装 CloudCLI</Typography.Text>
              ) : !info.statuses.codex ? (
                <Typography.Text type="secondary">请先在部署模块运行“安装 Codex”</Typography.Text>
              ) : null}
            </Space>
            {info.codexVersion && (
              <div style={{ marginTop: 8 }}>
                <Typography.Text type="secondary">
                  当前 Codex {info.codexVersion}
                  {info.codexModels?.length
                    ? ` · ${info.codexModelsAt ? new Date(info.codexModelsAt).toLocaleString() : ''} 更新了 ${info.codexModels.length} 个模型（默认 ${info.codexModels[0]}）`
                    : ' · 还没有更新过模型清单'}
                </Typography.Text>
              </div>
            )}
          </Card>

          <IpCard info={info} disabled={running || !info.statuses.account} onApply={(p) => act('ip', () => api.ops.ipPolicy(server.id, p))} />
          <JobLog job={job} />
        </Space>
      )}
    </Drawer>
  );
}

function AccountCard({ info, disabled, onSubmit }: { info: ServerInfoView; disabled: boolean; onSubmit(v: { username?: string; password?: string; hostname?: string }): void }) {
  const [form] = Form.useForm<{ username: string; password: string; hostname: string }>();
  useEffect(() => form.setFieldsValue({ username: info.username, hostname: info.hostname, password: '' }), [info.username, info.hostname]);
  return (
    <Card size="small" title="更改账密（工作用户）">
      <Descriptions size="small" column={2} style={{ marginBottom: 8 }}>
        <Descriptions.Item label="当前工作用户">{info.username || '—'}</Descriptions.Item>
        <Descriptions.Item label="机器名称">{info.hostname}</Descriptions.Item>
      </Descriptions>
      <Form form={form} layout="inline" onFinish={(v) => onSubmit({ username: v.username?.trim() || undefined, password: v.password || undefined, hostname: v.hostname?.trim() || undefined })}>
        <Form.Item name="username" label="用户名" rules={[{ pattern: /^[a-z][a-z0-9_-]{1,30}$/, message: '2–31 位小写字母、数字、下划线或短横线' }]}>
          <Input style={{ width: 140 }} />
        </Form.Item>
        <Form.Item name="password" label="新密码" rules={[{ min: 12, message: '至少 12 位' }]}>
          <Input.Password style={{ width: 170 }} placeholder="留空则不修改" autoComplete="off" />
        </Form.Item>
        <Form.Item name="hostname" label="机器名称">
          <Input style={{ width: 140 }} />
        </Form.Item>
        <Form.Item>
          <Popconfirm title="确认更改？" description="改用户名会新建一个工作用户（原账户与项目完整保留）；只改密码会立即生效。" onConfirm={() => form.submit()}>
            <Button disabled={disabled}>应用</Button>
          </Popconfirm>
        </Form.Item>
      </Form>
    </Card>
  );
}

function IpCard({ info, disabled, onApply }: { info: ServerInfoView; disabled: boolean; onApply(p: { ingressIp: string; egressIp: string; lockIngress: boolean; lockEgress: boolean }): void }) {
  // 只保留公网 IPv4（部署端已过滤，这里再兜底一次，排除 10.x、172.16–31.x、192.168.x 等私有地址）
  const ips = (info.assignedIps ?? []).filter((ip) => {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return !(a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254));
  });
  const current = info.ipPolicy;
  const [ingress, setIngress] = useState(current?.ingressIp ?? ips[0]);
  const [egress, setEgress] = useState(current?.egressIp ?? ips[0]);
  const [lockIngress, setLockIngress] = useState(current?.lockIngress ?? false);
  const [lockEgress, setLockEgress] = useState(current?.lockEgress ?? false);
  const options = ips.map((ip) => ({ value: ip, label: ip }));
  return (
    <Card size="small" title="出入口 IP 设置">
      <Typography.Paragraph type="secondary">
        入口用于 SSH 接入，出口用于服务器访问外网（例如选用住宅 IP 作为出口）。只能从服务商已分配给这台服务器的 IP 中选择。
        切换时服务器先启动 120 秒自动回退保护，管理端经新入口建立全新连接并验证出口后才提交，失败自动回退。
      </Typography.Paragraph>
      {ips.length < 2 && <Alert type="info" showIcon style={{ marginBottom: 8 }} message={`这台服务器只分配了 ${ips.length} 个 IPv4 地址，入口与出口只能相同。`} />}
      {current && <Typography.Paragraph>当前：入口 {current.ingressIp}{current.lockIngress ? '（已锁定）' : ''} · 出口 {current.egressIp}{current.lockEgress ? '（已锁定）' : ''} {info.ipPolicyHealthy ? '· 规则生效中' : '· 规则未生效'}</Typography.Paragraph>}
      <Space wrap>
        <span>入口</span>
        <Select style={{ width: 170 }} value={ingress} onChange={setIngress} options={options} />
        <span>出口</span>
        <Select style={{ width: 170 }} value={egress} onChange={setEgress} options={options} />
      </Space>
      <div style={{ marginTop: 8 }}>
        <Checkbox checked={lockIngress} onChange={(e) => setLockIngress(e.target.checked)}>只允许经入口 IP 登录 SSH</Checkbox>
        <Checkbox checked={lockEgress} onChange={(e) => setLockEgress(e.target.checked)}>所有出站流量只走出口 IP（出口不可用时阻断，而不是换用别的 IP）</Checkbox>
      </div>
      <Popconfirm title="应用出入口设置？" description="切换期间 SSH 可能短暂中断；验证失败会自动回退。" onConfirm={() => ingress && egress && onApply({ ingressIp: ingress, egressIp: egress, lockIngress, lockEgress })}>
        <Button type="primary" style={{ marginTop: 10 }} disabled={disabled || !ingress || !egress}>应用</Button>
      </Popconfirm>
    </Card>
  );
}
