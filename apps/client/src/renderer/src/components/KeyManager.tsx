import { App as AntApp, Button, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import type { ConnState, SavedKey } from '@shared/types';
import { cleanError } from '../util';

const cf = window.claudefans;
/** 电脑客户端最多保存几把 Key（与主进程 keys.ts 的 MAX_KEYS 一致）；手机只保存一把 */
const MAX_KEYS = cf.keys.list ? 3 : 1;
const CHANGED = 'cf-keys-changed';

type KeyList = { keys: SavedKey[]; current: string | null };

async function loadKeys(): Promise<KeyList> {
  if (cf.keys.list) return cf.keys.list();
  const k = await cf.keys.current();
  return { keys: k ? [k] : [], current: k?.id ?? null };
}

/** 已保存的 Key 与当前是哪把：连接的 Key 变化、或在 Key 窗口里增删后自动重读。 */
export function useKeyList(conn: ConnState): KeyList {
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  useEffect(() => {
    let alive = true;
    const load = () => void loadKeys().then((l) => alive && setList(l), () => undefined);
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
 * 切换前确认：同一时间只连一把 Key，网关在一把 Key 的电脑客户端全部断开约 45 秒后会停掉它的任务。
 * 当前 Key 有任务在跑时先提醒；确认（或没有任务）返回 true。
 */
async function confirmLeave(modal: ModalApi, conn: ConnState, target: string): Promise<boolean> {
  if (conn.status !== 'connected') return true;
  const running = await cf.api.running().catch(() => []);
  if (!running.length) return true;
  return new Promise((resolve) =>
    modal.confirm({
      title: `切换到“${target}”？`,
      content: `当前 Key 还有 ${running.length} 个对话在运行或排队。切换后约 45 秒，网关会停止这些任务（45 秒内切回来不受影响）。`,
      okText: '仍然切换',
      okButtonProps: { danger: true },
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  );
}

/** 切换到另一把已保存的 Key（电脑客户端）。 */
export function useSwitchKey(conn: ConnState) {
  const { message, modal } = AntApp.useApp();
  return async (key: SavedKey) => {
    if (!cf.keys.use || !(await confirmLeave(modal, conn, key.name))) return false;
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

/** Key 与连接：电脑客户端最多保存三把 Key，同一时间只连其中一把；手机只保存一把，粘贴新 Key 会替换旧的。 */
export function KeyManager({ open, conn, onClose }: { open: boolean; conn: ConnState; onClose(): void }) {
  const { message, modal } = AntApp.useApp();
  const [list, setList] = useState<KeyList>({ keys: [], current: null });
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const switchKey = useSwitchKey(conn);

  // 读不出来要说明原因，否则看着像 Key 丢了
  const load = () => void loadKeys().then(setList, (e) => message.error(`读取已保存的 Key 失败：${cleanError(e)}`));
  useEffect(() => {
    if (open) load();
  }, [open, conn.keyId]);

  const current = list.keys.find((k) => k.id === list.current) ?? null;
  const multi = MAX_KEYS > 1;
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
    // 手机：只保存一把，替换前确认
    if (!multi && current) {
      modal.confirm({
        title: '替换当前 Key？',
        content: `手机同一时间只保存一把 Key。保存新 Key 后，“${current.name}”会从本机删除并断开；服务器上的项目和对话不受影响。`,
        okText: '替换',
        onOk: save,
      });
      return;
    }
    // 电脑：保存后会切换到新 Key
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
      <Typography.Title level={5} style={{ marginTop: 16 }}>{!multi && current ? '更换 Key' : '添加 Key'}</Typography.Title>
      {multi && full ? (
        <Typography.Paragraph type="secondary">最多保存 {MAX_KEYS} 把 Key。要添加新的，请先删除一把。</Typography.Paragraph>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input.TextArea rows={3} placeholder="粘贴以 cf2. 开头的完整 Key" value={ticket} onChange={(e) => setTicket(e.target.value)} />
          {multi && current && <Typography.Text type="secondary">保存后会切换到新 Key。在侧栏顶部可以随时切换已保存的 Key。</Typography.Text>}
          <Button type="primary" loading={busy} disabled={!ticket.trim()} onClick={() => void add()}>验证并保存</Button>
        </Space>
      )}
    </Modal>
  );
}
