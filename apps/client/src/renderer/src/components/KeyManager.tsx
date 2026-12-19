import { App as AntApp, Button, Descriptions, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { ConnState, SavedKey } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;

/** Key 与连接：同一时间只保存一把 Key，粘贴新 Key 会替换旧的。 */
export function KeyManager({ open, conn, onClose }: { open: boolean; conn: ConnState; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [current, setCurrent] = useState<SavedKey | null>(null);
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => void cf.keys.current().then(setCurrent);
  useEffect(() => {
    if (open) load();
  }, [open]);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await cf.keys.set(ticket);
      setTicket('');
      load();
      message.success(`已保存并连接：${saved.name}`);
      onClose();
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmReplace = () => {
    if (!current) return void save();
    modal.confirm({
      title: '替换当前 Key？',
      content: `客户端同一时间只保存一把 Key。保存新 Key 后，“${current.name}”会从本机删除并断开；服务器上的项目和对话不受影响。`,
      okText: '替换',
      onOk: save,
    });
  };

  const online = conn.status === 'connected';
  return (
    // 不要打开/关闭动画：个别电脑和鸿蒙手机上动画会卡在中途，对话框看得见却点不动
    <Modal open={open} title="Key 与连接" onCancel={onClose} footer={null} width={620} destroyOnHidden transitionName="" maskTransitionName="">
      {current ? (
        <Descriptions size="small" column={1} bordered style={{ marginBottom: 16 }}>
          <Descriptions.Item label="当前 Key">
            <Space>
              {current.name}
              <Tag color={online ? 'green' : conn.status === 'disconnected' ? 'default' : 'orange'}>{online ? '已连接' : conn.status === 'disconnected' ? '未连接' : '连接中'}</Tag>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="网关">{current.origin}</Descriptions.Item>
          <Descriptions.Item label="Key ID">{current.id}</Descriptions.Item>
          <Descriptions.Item label="操作">
            <Space>
              {conn.status === 'disconnected' ? (
                <Button type="primary" size="small" onClick={() => void cf.conn.connect().then(onClose)}>连接</Button>
              ) : (
                <Button size="small" onClick={() => void cf.conn.disconnect()}>断开</Button>
              )}
              <Popconfirm title="删除这把 Key？" description="只删除本机保存的副本，服务器上的对话不受影响。" onConfirm={() => void cf.keys.remove().then(load)}>
                <Button danger size="small">删除</Button>
              </Popconfirm>
            </Space>
          </Descriptions.Item>
        </Descriptions>
      ) : (
        <Typography.Paragraph type="secondary">还没有保存 Key。把管理端签发的 Key 粘贴到下方。</Typography.Paragraph>
      )}
      <Typography.Title level={5}>{current ? '更换 Key' : '添加 Key'}</Typography.Title>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Input.TextArea rows={3} placeholder="粘贴以 cf2. 开头的完整 Key" value={ticket} onChange={(e) => setTicket(e.target.value)} />
        <Button type="primary" loading={busy} disabled={!ticket.trim()} onClick={confirmReplace}>验证并保存</Button>
      </Space>
    </Modal>
  );
}
