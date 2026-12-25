import { App as AntApp, Button, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { ConnState, SavedKey } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
const mobile = cf.platform === 'mobile';
/** 最多保存几把 Key（与电脑 main/keys.ts、手机 web/src/keys.ts 的 MAX_KEYS 一致） */
const MAX_KEYS = 3;
const CHANGED = 'cf-keys-changed';

type KeyList = { keys: SavedKey[]; current: string | null };

/** 已保存的 Key 与当前是哪把：连接的 Key 变化、或在 Key 窗口里增删后自动重读。 */
export function useKeyList(conn: ConnState): KeyList {
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  useEffect(() => {
    let alive = true;
    const load = () => void cf.keys.list().then((l) => alive && setList(l), () => undefined);
    load();
    window.addEventListener(CHANGED, load);
    return () => {
      alive = false;
      window.removeEventListener(CHANGED, load);
    };
  }, [conn.keyId]);
  return list;
}

const changed = () => window.dispatchEvent(new Event(CHANGED));

type ModalApi = ReturnType<typeof AntApp.useApp>['modal'];

/**
 * 切换前确认（同一时间只连一把 Key），没有要提醒的或用户确认后返回 true：
 * - 还没得到服务器确认的消息只留在当前连接里，切换后不会重发；
 * - 电脑：网关在一把 Key 的电脑客户端全部断开约 45 秒后会停掉它的任务。手机断开不影响任务，不用提醒。
 */
async function confirmLeave(modal: ModalApi, conn: ConnState, target: string): Promise<boolean> {
  const running = mobile || conn.status !== 'connected' ? [] : await cf.api.running().catch(() => []);
  if (!running.length && !conn.outbox) return true;
  return new Promise((resolve) =>
    modal.confirm({
      title: `切换到“${target}”？`,
      content: (
        <>
          {conn.outbox > 0 && <div>有 {conn.outbox} 条消息还没送到服务器，切换后不会再发出，需要重新发送。</div>}
          {running.length > 0 && <div>当前 Key 还有 {running.length} 个对话在运行或排队。切换后约 45 秒，网关会停止这些任务（45 秒内切回来，或手机还连着这把 Key 时不受影响）。</div>}
        </>
      ),
      okText: '仍然切换',
      okButtonProps: { danger: true },
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  );
}

/** 切换到另一把已保存的 Key。 */
export function useSwitchKey(conn: ConnState) {
  const { message, modal } = AntApp.useApp();
  return async (key: SavedKey) => {
    if (!(await confirmLeave(modal, conn, key.name))) return false;
    try {
      await cf.keys.use(key.id);
      changed();
      message.success(`已切换到 ${key.name}`);
      return true;
    } catch (e) {
      message.error(cleanError(e));
      return false;
    }
  };
}

/** Key 与连接：最多保存三把 Key，同一时间只连其中一把。 */
export function KeyManager({ open, conn, onClose }: { open: boolean; conn: ConnState; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const switchKey = useSwitchKey(conn);

  // 读不出来要说明原因，否则看着像 Key 丢了
  const load = () => void cf.keys.list().then(setList, (e) => message.error(`读取已保存的 Key 失败：${cleanError(e)}`));
  useEffect(() => {
    if (open) load();
  }, [open, conn.keyId]);

  const current = list.keys.find((k) => k.id === list.current) ?? null;
  const full = list.keys.length >= MAX_KEYS;

  const save = async () => {
    setBusy(true);
    try {
      const saved = await cf.keys.set(ticket);
      setTicket('');
      load();
      changed();
      message.success(`已保存并连接：${saved.name}`);
      onClose();
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    // 保存后会切换到新 Key
    if (current && !(await confirmLeave(modal, conn, '新 Key'))) return;
    await save();
  };

  const remove = async (k: SavedKey) => {
    try {
      await cf.keys.remove(k.id);
      load();
      changed();
    } catch (e) {
      message.error(cleanError(e));
    }
  };

  const online = conn.status === 'connected';
  const statusTag = <Tag color={online ? 'green' : conn.status === 'disconnected' ? 'default' : 'orange'}>{online ? '已连接' : conn.status === 'disconnected' ? '未连接' : '连接中'}</Tag>;
  return (
    // 不要打开/关闭动画：个别电脑和鸿蒙手机上动画会卡在中途，对话框看得见却点不动
    <Modal open={open} title="Key 与连接" onCancel={onClose} footer={null} width={660} destroyOnHidden transitionName="" maskTransitionName="">
      {list.keys.length ? (
        <div className="key-list">
          {list.keys.map((k) => {
            const isCurrent = k.id === list.current;
            return (
              <div className={`key-item${isCurrent ? ' current' : ''}`} key={k.id}>
                <div className="key-info">
                  <Space size={6} wrap>
                    <Typography.Text strong>{k.name}</Typography.Text>
                    {isCurrent ? statusTag : null}
                  </Space>
                  <Typography.Text type="secondary" className="key-meta">{k.origin} · Key ID {k.id}</Typography.Text>
                </div>
                <Space size={6}>
                  {isCurrent ? (
                    conn.status === 'disconnected' ? (
                      <Button type="primary" size="small" onClick={() => void cf.conn.connect().then(onClose)}>连接</Button>
                    ) : (
                      <Button size="small" onClick={() => void cf.conn.disconnect()}>断开</Button>
                    )
                  ) : (
                    <Button type="primary" size="small" onClick={() => void switchKey(k).then((ok) => ok && onClose())}>切换</Button>
                  )}
                  <Popconfirm
                    title="删除这把 Key？"
                    description={isCurrent && list.keys.length > 1 ? '只删除本机保存的副本，服务器上的对话不受影响。删除后改连另一把 Key。' : '只删除本机保存的副本，服务器上的对话不受影响。'}
                    onConfirm={() => void remove(k)}
                  >
                    <Button danger size="small">删除</Button>
                  </Popconfirm>
                </Space>
              </div>
            );
          })}
        </div>
      ) : (
        <Typography.Paragraph type="secondary">还没有保存 Key。把管理端签发的 Key 粘贴到下方。</Typography.Paragraph>
      )}
      <Typography.Title level={5} style={{ marginTop: 16 }}>添加 Key</Typography.Title>
      {full ? (
        <Typography.Paragraph type="secondary">最多保存 {MAX_KEYS} 把 Key。要添加新的，请先删除一把。</Typography.Paragraph>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input.TextArea rows={3} placeholder="粘贴以 cf2. 开头的完整 Key" value={ticket} onChange={(e) => setTicket(e.target.value)} />
          {current && <Typography.Text type="secondary">保存后会切换到新 Key。在侧栏顶部可以随时切换已保存的 Key。</Typography.Text>}
          <Button type="primary" loading={busy} disabled={!ticket.trim()} onClick={() => void add()}>验证并保存</Button>
        </Space>
      )}
    </Modal>
  );
}
