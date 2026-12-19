import { BarChartOutlined, CloudSyncOutlined, InfoCircleOutlined, PlusOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { App as AntApp, Button, Empty, Space, Spin, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { AppInfo, ServerView } from '@shared/types';
import { CheckAllDialog } from './components/CheckAllDialog';
import { UsageOverview } from './components/UsageOverview';
import { GatewayCenter } from './components/GatewayCenter';
import { ServerDialog } from './components/ServerDialog';
import { ServerPanel } from './components/ServerPanel';

const api = window.claudefans;

export function App() {
  const { modal } = AntApp.useApp();
  const [servers, setServers] = useState<ServerView[] | undefined>();
  const [adding, setAdding] = useState(false);
  const [info, setInfo] = useState<AppInfo>();
  const [gatewaysOpen, setGatewaysOpen] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);

  useEffect(() => {
    void api.listServers().then(setServers);
    void api.appInfo().then(setInfo);
    const off = api.onServers(setServers);
    const online = () => api.networkOnline();
    window.addEventListener('online', online);
    return () => {
      off();
      window.removeEventListener('online', online);
    };
  }, []);


  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden' }}>
      {/* 一体式标题栏：可拖动窗口；右侧留给系统的最小化/最大化/关闭按钮 */}
      <div className="titlebar">SmartRouter Manager</div>
      <header className="app-header">
        <h1>SmartRouter</h1>
        <Space wrap>
          <Button icon={<SafetyCertificateOutlined />} onClick={() => setGatewaysOpen(true)}>
            全体网关管理
          </Button>
          <Button icon={<CloudSyncOutlined />} onClick={() => setCheckOpen(true)}>
            检查和更新全体服务器的网关
          </Button>
          <Button icon={<BarChartOutlined />} onClick={() => setUsageOpen(true)}>
            用量统计
          </Button>
          <Button icon={<InfoCircleOutlined />} onClick={() => setAboutOpen(modal, info)}>
            关于
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setAdding(true)}>
            添加服务器
          </Button>
        </Space>
      </header>
      <main className="app-body" style={{ flex: 1, overflow: 'auto' }}>
        {servers === undefined ? (
          <Spin />
        ) : servers.length === 0 ? (
          <Empty description="还没有服务器" style={{ marginTop: 120 }}>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setAdding(true)}>
              添加第一台服务器
            </Button>
          </Empty>
        ) : (
          // 所有服务器上下排列，每台两行
          <div className="server-list">
            {servers.map((s) => (
              <ServerPanel key={s.id} server={s} />
            ))}
          </div>
        )}
      </main>
      <GatewayCenter open={gatewaysOpen} servers={servers ?? []} onClose={() => setGatewaysOpen(false)} />
      <UsageOverview open={usageOpen} servers={servers ?? []} onClose={() => setUsageOpen(false)} />
      <CheckAllDialog open={checkOpen} servers={servers ?? []} onClose={() => setCheckOpen(false)} />
      <ServerDialog
        open={adding}
        title="添加服务器"
        onCancel={() => setAdding(false)}
        onSubmit={async (input) => {
          const view = await api.addServer(input);
          setAdding(false);
        }}
      />
    </div>
  );
}

function setAboutOpen(modal: ReturnType<typeof AntApp.useApp>['modal'], info?: AppInfo) {
  modal.info({
    title: '关于',
    icon: null,
    content: (
      <div>
        <Typography.Title level={4} style={{ marginTop: 0 }}>
          {info ? `${info.name} v${info.version}` : 'SmartRouter'}
        </Typography.Title>
        <p>作者：{info?.author ?? '云居一号'}</p>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          基于 Safe Code（MIT License）发展而来。
        </Typography.Text>
      </div>
    ),
  });
}

