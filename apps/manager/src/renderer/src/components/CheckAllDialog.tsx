import { Alert, Button, Modal, Space, Table, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { GatewayStatusView, ServerView } from '@shared/types';
import { cleanError, gatewayTag } from './GatewayCenter';

const api = window.claudefans;

interface Row {
  server: ServerView;
  status?: GatewayStatusView;
  checking: boolean;
  updating?: boolean;
  result?: { ok: boolean; text: string };
}

/**
 * 检查和更新全体服务器的网关：并行检查，逐台更新（一台失败不影响其他台；
 * 每台的安装器在新版启动失败时自动回滚）。未安装的服务器不会被自动安装。
 */
export function CheckAllDialog({ open, servers, onClose }: { open: boolean; servers: ServerView[]; onClose(): void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [updating, setUpdating] = useState(false);
  const patch = (id: string, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.server.id === id ? { ...r, ...p } : r)));

  const check = () => {
    setRows(servers.map((server) => ({ server, checking: server.ssh.state === 'ready' })));
    for (const server of servers) {
      if (server.ssh.state !== 'ready') continue;
      void api.gateway
        .status(server.id)
        .then((status) => patch(server.id, { status, checking: false }))
        .catch((e) => patch(server.id, { checking: false, result: { ok: false, text: cleanError(e) } }));
    }
  };

  useEffect(() => {
    if (open) check();
  }, [open]);

  const targets = rows.filter((r) => r.status && r.status.cloudcli && (r.status.needsUpdate || (r.status.installed && !r.status.active)));

  const updateAll = async () => {
    setUpdating(true);
    for (const row of targets) {
      patch(row.server.id, { updating: true, result: undefined });
      try {
        const r = await api.gateway.install(row.server.id);
        patch(row.server.id, { updating: false, result: { ok: true, text: `已更新到 ${r.version}` } });
      } catch (e) {
        patch(row.server.id, { updating: false, result: { ok: false, text: cleanError(e) } });
      }
      try {
        patch(row.server.id, { status: await api.gateway.status(row.server.id) });
      } catch {
        /* 状态刷新失败不影响结果显示 */
      }
    }
    setUpdating(false);
  };

  const bundled = rows.find((r) => r.status)?.status?.bundledVersion;
  return (
    <Modal
      open={open}
      title="检查和更新全体服务器的网关"
      width={860}
      onCancel={updating ? undefined : onClose}
      closable={!updating}
      maskClosable={false}
      footer={
        <Space>
          <Button onClick={check} disabled={updating}>重新检查</Button>
          <Button type="primary" disabled={!targets.length || updating} loading={updating} onClick={() => void updateAll()}>
            {targets.length ? `更新 ${targets.length} 台` : '没有需要更新的'}
          </Button>
        </Space>
      }
    >
      {bundled && <Typography.Paragraph type="secondary">管理端内置网关版本 {bundled}。只更新已安装（或手动运行待接管）的网关；未安装的请在“全体网关管理”里单独安装。</Typography.Paragraph>}
      <Table<Row>
        size="small"
        rowKey={(r) => r.server.id}
        dataSource={rows}
        pagination={false}
        columns={[
          { title: '服务器', render: (_, r) => `#${r.server.index} ${r.server.host}` },
          {
            title: '网关',
            render: (_, r) =>
              r.server.ssh.state !== 'ready' ? <Tag>SSH 未连接</Tag> : r.checking ? <Tag color="processing">检查中</Tag> : gatewayTag(r.status),
          },
          {
            title: '结果',
            render: (_, r) =>
              r.updating ? (
                <Tag color="processing">更新中</Tag>
              ) : r.result ? (
                <Typography.Text type={r.result.ok ? 'success' : 'danger'}>{r.result.text}</Typography.Text>
              ) : r.status?.error ? (
                <Typography.Text type="danger">{r.status.error}</Typography.Text>
              ) : null,
          },
        ]}
      />
      {rows.some((r) => r.server.ssh.state !== 'ready') && <Alert style={{ marginTop: 12 }} type="info" showIcon message="SSH 未连接的服务器已跳过，连接后可重新检查。" />}
    </Modal>
  );
}
