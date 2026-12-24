import { CheckCircleFilled, ClockCircleOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Checkbox, Drawer, Form, Input, List, Modal, Select, Space, Spin, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { JobView, ServerInfoView, ServerView } from '@shared/types';
import { JobLog } from './JobLog';

const api = window.claudefans;
const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** 部署步骤：原 Safe Code 的步骤，CloudCLI 一步额外安装 python3-websocket；Codex、Antigravity 各单独一步。检查并更新 GPT 模型在维护模块。 */
const STEPS = [
  { id: 'account', title: '更新系统并设置工作用户', desc: '先完成系统更新，再创建开发账户和配置机器名称。' },
  { id: 'localization', title: '本土化设置', desc: '选择服务器所在地的时区与系统语言。' },
  { id: 'desktop', title: '安装虚拟桌面', desc: '安装 XFCE 与 xrdp，只能经 SSH 隧道访问。' },
  { id: 'chrome', title: '安装 Chrome', desc: '使用 Google 官方软件源安装浏览器。' },
  { id: 'input', title: '安装中文输入法', desc: '安装拼音输入法与中文字体。' },
  { id: 'claude', title: '安装 Claude Code', desc: '安装官方原生程序（校验 SHA-256）、Git 和 tmux；所有项目默认上下文 300k 自动压缩、提示缓存 5 分钟。' },
  { id: 'cloud', title: '安装 CloudCLI', desc: '安装 CloudCLI 网页界面与 python3-websocket，作为系统服务运行；自动创建网页账户（在维护模块查看）。' },
  {
    id: 'codex',
    title: '安装 Codex',
    desc: '直接安装 npm 上最新版的 Codex（约 400 MB，与 CloudCLI 共用一份），终端输入 codex 即可使用；装完实际运行一次确认。已装好且能正常运行时跳过（升级在维护模块）。装好后在服务器上运行 codex login 登录，再到维护模块"检查并更新 GPT 模型"。',
  },
  {
    id: 'agy',
    title: '安装 Antigravity',
    desc: '用 Google 官方安装脚本给工作用户安装 Antigravity CLI（agy，约 400 MB，下载经 SHA-512 校验），之后它自己在后台更新；已装好时跳过。装好后在远程桌面的终端输入 agy，用 Google 账号登录一次，网关即可调用（不用重启网关）。',
  },
  {
    id: 'ssh_guard',
    title: 'SSH 防爆破',
    desc: '安装 fail2ban：同一 IP 1 小时内输错 3 次 SSH 密码，封禁 1 小时。管理端当前的 IP 自动加入白名单；换了网络后点"重新安装"即可更新。',
  },
] as const;

const LOCALES = [
  { value: 'jp', label: '日本', timezone: 'Asia/Tokyo', locale: 'ja_JP.UTF-8' },
  { value: 'us_la', label: '美国 · 洛杉矶', timezone: 'America/Los_Angeles', locale: 'en_US.UTF-8' },
  { value: 'us_ny', label: '美国 · 纽约', timezone: 'America/New_York', locale: 'en_US.UTF-8' },
  { value: 'sg', label: '新加坡', timezone: 'Asia/Singapore', locale: 'en_SG.UTF-8' },
  { value: 'gb', label: '英国', timezone: 'Europe/London', locale: 'en_GB.UTF-8' },
  { value: 'de', label: '德国', timezone: 'Europe/Berlin', locale: 'de_DE.UTF-8' },
  { value: 'kr', label: '韩国', timezone: 'Asia/Seoul', locale: 'ko_KR.UTF-8' },
];

/** 各步骤是否已完成。CloudCLI 不在 statuses 里，部署端单独用 cloudReady（safe-code-cloudcli 服务在运行）报告；
 *  Codex 的 statuses.codex 是"终端用的 codex 找得到平台程序"（旧版部署端没有这一项，按未完成显示）。 */
const stepDone = (info: ServerInfoView, id: string) => (id === 'cloud' ? info.cloudReady : Boolean(info.statuses[id]));

/** 这两步不依赖工作用户，其余都要先设置工作用户。 */
const needsAccount = (id: string) => id !== 'account' && id !== 'ssh_guard';

export function DeployDrawer({ server, open, onClose }: { server: ServerView; open: boolean; onClose(): void }) {
  const { message } = AntApp.useApp();
  const [info, setInfo] = useState<ServerInfoView>();
  const [error, setError] = useState<string>();
  const [job, setJob] = useState<JobView>();
  const [selected, setSelected] = useState<string[]>([]);
  const [account, setAccount] = useState({ username: 'workspace', password: '', hostname: '' });
  const [region, setRegion] = useState<string>();
  const [accountOpen, setAccountOpen] = useState(false);

  const load = () => {
    setError(undefined);
    api.ops.inspect(server.id).then(setInfo, (e) => setError(clean(e)));
  };
  useEffect(() => {
    if (!open) return;
    load();
    void api.ops.job(server.id).then(setJob);
    return api.ops.onJob((id, j) => {
      if (id !== server.id) return;
      setJob(j);
      if (!j.running) load(); // 任务结束后刷新各步骤状态
    });
  }, [open, server.id]);

  const running = job?.running ?? false;
  const optionsFor = (step: string): Record<string, unknown> | null => {
    if (step === 'account') return { username: account.username, password: account.password, hostname: account.hostname };
    if (step === 'localization') {
      const l = LOCALES.find((x) => x.value === region);
      return l ? { timezone: l.timezone, locale: l.locale } : null;
    }
    return {};
  };

  const start = async (steps: string[]) => {
    const needsLocale = steps.includes('localization') && !region;
    if (needsLocale) return void message.warning('请先选择服务器所在地（本土化设置）');
    if (steps.includes('account') && account.password && account.password.length < 12) return void message.warning('工作密码至少 12 位');
    try {
      if (steps.length === 1) await api.ops.deploy(server.id, steps[0]!, optionsFor(steps[0]!)!);
      else await api.ops.deployAll(server.id, steps.map((step) => ({ step, options: optionsFor(step)! })));
    } catch (e) {
      message.error(clean(e));
    }
  };

  const accountReady = info?.statuses.account;
  return (
    <Drawer open={open} onClose={onClose} title={`#${server.index} ${server.host} · 部署模块`} width={760} destroyOnHidden>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {!info && !error && <Spin />}
      {info && (
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Typography.Text type="secondary">
            {info.osName} · {info.architecture} · {info.cpuCount} 核 · 内存 {(info.memoryBytes / 2 ** 30).toFixed(1)} GB · 可用磁盘 {(info.diskFreeBytes / 2 ** 30).toFixed(0)} GB
            {info.username && ` · 工作用户 ${info.username}`}
          </Typography.Text>
          <List
            bordered
            dataSource={[...STEPS]}
            renderItem={(s) => {
              const ok = stepDone(info, s.id);
              return (
                <List.Item
                  actions={[
                    s.id === 'account' && <Button key="c" size="small" onClick={() => setAccountOpen(true)}>自定义</Button>,
                    s.id === 'localization' && <Select key="r" size="small" style={{ width: 140 }} placeholder="选择所在地" value={region} onChange={setRegion} options={LOCALES} />,
                    <Button
                      key="i"
                      size="small"
                      type={ok ? 'default' : 'primary'}
                      disabled={running || (needsAccount(s.id) && !accountReady) || (s.id === 'codex' && !info.cloudReady)}
                      onClick={() => void start([s.id])}
                    >
                      {ok ? '重新安装' : '安装'}
                    </Button>,
                  ].filter(Boolean)}
                >
                  <List.Item.Meta
                    avatar={<Checkbox disabled={running || (needsAccount(s.id) && !accountReady && !selected.includes('account'))} checked={selected.includes(s.id)} onChange={(e) => setSelected((v) => (e.target.checked ? [...v, s.id] : v.filter((x) => x !== s.id)))} />}
                    title={<Space>{ok ? <CheckCircleFilled style={{ color: '#52c41a' }} /> : <ClockCircleOutlined style={{ color: '#bbb' }} />}{s.title}{ok && <Tag color="green">已完成</Tag>}{s.id === 'agy' && ok && info.agyLoggedIn === false && <Tag color="orange">未登录</Tag>}{s.id === 'ssh_guard' && info.sshGuard && <Tag>正在封禁 {info.sshGuard.banned} 个 IP，累计 {info.sshGuard.total} 个</Tag>}</Space>}
                    description={s.desc}
                  />
                </List.Item>
              );
            }}
          />
          <Space>
            <Button type="primary" disabled={running || selected.length === 0} onClick={() => void start(STEPS.map((s) => s.id).filter((id) => selected.includes(id)))}>
              一键部署所选（{selected.length}）
            </Button>
            <Button onClick={() => setSelected(STEPS.filter((s) => !stepDone(info, s.id)).map((s) => s.id))} disabled={running}>选中未完成的</Button>
            <Button onClick={load}>刷新状态</Button>
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            安装在服务器上作为后台任务运行：SSH 断开、关闭这个窗口或管理端都不会中断；重新打开时会自动接着显示进度。
          </Typography.Text>
          <JobLog job={job} />
        </Space>
      )}
      <Modal open={accountOpen} title="工作用户设置" onCancel={() => setAccountOpen(false)} onOk={() => setAccountOpen(false)} okText="保存">
        <Form layout="vertical">
          <Form.Item label="工作用户名" extra="2–31 位小写字母、数字、下划线或短横线">
            <Input value={account.username} onChange={(e) => setAccount((a) => ({ ...a, username: e.target.value.trim() }))} />
          </Form.Item>
          <Form.Item label="工作密码" extra="至少 12 位；留空则自动生成（可在维护模块查看/修改）">
            <Input.Password value={account.password} onChange={(e) => setAccount((a) => ({ ...a, password: e.target.value }))} autoComplete="off" />
          </Form.Item>
          <Form.Item label="机器名称" extra="留空则自动生成">
            <Input value={account.hostname} onChange={(e) => setAccount((a) => ({ ...a, hostname: e.target.value.trim() }))} />
          </Form.Item>
        </Form>
      </Modal>
    </Drawer>
  );
}
