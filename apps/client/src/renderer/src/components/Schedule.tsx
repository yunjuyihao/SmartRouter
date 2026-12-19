// 定时发送：对接 CloudCLI 的定时消息（/api/scheduled-messages）。时间按绝对时刻保存，到点由服务器上的 CloudCLI 发出，
// 本机关机也会照常发送；但 Claude 要通过本机远程控制操作你电脑上的文件夹，所以到点时客户端最好在线。
import { ClockCircleOutlined, DeleteOutlined } from '@ant-design/icons';
import { App as AntApp, Button, DatePicker, Empty, List, Modal, Popover, Space, Tooltip, Typography } from 'antd';
import { IconTip } from './IconTip';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import type { Project, ScheduledMessage, SendOptions } from '@shared/types';
import { cleanError } from '../util';
import { sessionTitle } from './Sidebar';

const cf = window.claudefans;

const when = (iso: string) => {
  const d = dayjs(iso);
  return d.isSame(dayjs(), 'day') ? `今天 ${d.format('HH:mm')}` : d.isSame(dayjs().add(1, 'day'), 'day') ? `明天 ${d.format('HH:mm')}` : d.format('M月D日 HH:mm');
};

/** 一个对话的定时消息：CloudCLI 有变动时（新建、取消、已发送、失败）自动刷新。 */
export function useScheduled(sessionId: string | undefined) {
  const [list, setList] = useState<ScheduledMessage[]>([]);
  const load = useCallback(() => {
    if (!sessionId) return;
    void cf.api.scheduled(sessionId).then(setList, () => undefined);
  }, [sessionId]);
  useEffect(() => {
    load();
    return cf.chat.onFrame((f) => {
      if (f.kind === 'scheduled_messages_changed' && f.sessionId === sessionId) load();
    });
  }, [load, sessionId]);
  return { list, reload: load };
}

/** 输入框上方的提示条：待发送的定时消息与发送失败的提示。 */
export function ScheduleBanner({ sessionId, list, reload }: { sessionId: string; list: ScheduledMessage[]; reload(): void }) {
  const { message } = AntApp.useApp();
  const shown = list.filter((m) => m.status === 'pending' || m.status === 'failed');
  if (!shown.length) return null;
  const cancel = (m: ScheduledMessage) =>
    void cf.api.cancelScheduled(sessionId, m.id).then(reload, (e) => {
      message.error(cleanError(e));
      reload();
    });
  return (
    <div className="schedule-banner">
      {shown.map((m) => (
        <div key={m.id} className={`schedule-item${m.status === 'failed' ? ' failed' : ''}`}>
          <ClockCircleOutlined />
          <span className="when">{m.status === 'failed' ? '未能发送' : `${when(m.scheduledFor)} 发送`}</span>
          <Tooltip title={m.status === 'failed' ? m.failureReason || '原因未知' : m.content}>
            <span className="text">{m.status === 'failed' ? `${m.content}（${m.failureReason || '原因未知'}）` : m.content}</span>
          </Tooltip>
          <Button size="small" type="text" onClick={() => cancel(m)}>{m.status === 'failed' ? '知道了' : '取消'}</Button>
        </div>
      ))}
    </div>
  );
}

/** 输入栏里的时钟按钮：把当前输入的内容定时发送。 */
export function SchedulePicker({ sessionId, draft, options, disabled, onScheduled }: { sessionId: string; draft: string; options: SendOptions; disabled?: boolean; onScheduled(): void }) {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [time, setTime] = useState<Dayjs | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async (at: Dayjs) => {
    if (!draft.trim()) return message.warning('先在输入框里写好要发送的内容');
    if (at.isBefore(dayjs().add(30, 'second'))) return message.warning('请选择一个将来的时间');
    setSaving(true);
    try {
      const { model, effort, permissionMode } = options;
      await cf.api.schedule(sessionId, draft.trim(), at.toISOString(), { model, effort, permissionMode });
      message.success(`已定时：${when(at.toISOString())} 发送`);
      setOpen(false);
      setTime(null);
      onScheduled();
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setSaving(false);
    }
  };
  const quick: Array<[string, () => Dayjs]> = [
    ['30 分钟后', () => dayjs().add(30, 'minute')],
    ['1 小时后', () => dayjs().add(1, 'hour')],
    ['明早 9:00', () => dayjs().add(1, 'day').hour(9).minute(0).second(0)],
  ];
  const content = (
    <div style={{ width: 260 }}>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
        到点由服务器发送，期间本机可以关机；但要操作你电脑上的文件夹，到点时客户端最好在线。
      </Typography.Paragraph>
      <Space wrap style={{ marginBottom: 8 }}>
        {quick.map(([label, at]) => (
          <Button key={label} size="small" disabled={saving} onClick={() => void submit(at())}>{label}</Button>
        ))}
      </Space>
      <Space.Compact style={{ width: '100%' }}>
        <DatePicker
          showTime={{ format: 'HH:mm' }}
          format="YYYY-MM-DD HH:mm"
          value={time}
          onChange={setTime}
          disabledDate={(d) => d.isBefore(dayjs(), 'day')}
          style={{ flex: 1 }}
          placeholder="选择发送时间"
        />
        <Button type="primary" disabled={!time || saving} loading={saving} onClick={() => time && void submit(time)}>定时</Button>
      </Space.Compact>
    </div>
  );
  return (
    <Popover open={open} onOpenChange={(v) => setOpen(v && !disabled)} trigger="click" placement="topLeft" title="定时发送当前内容" content={content}>
      <IconTip title="定时发送">
        <Button size="small" type="text" icon={<ClockCircleOutlined />} disabled={disabled} />
      </IconTip>
    </Popover>
  );
}

/** 全部定时任务（这把 Key 的所有对话）。 */
export function ScheduledOverview({ open, projects, onClose, onOpenSession }: { open: boolean; projects: Project[]; onClose(): void; onOpenSession(target: { projectId: string; sessionId: string }): void }) {
  const { message } = AntApp.useApp();
  const [list, setList] = useState<ScheduledMessage[] | null>(null);
  const load = useCallback(() => void cf.api.scheduled().then(setList, (e) => message.error(cleanError(e))), [message]);
  useEffect(() => {
    if (!open) return;
    setList(null);
    load();
    return cf.chat.onFrame((f) => f.kind === 'scheduled_messages_changed' && load());
  }, [open, load]);
  const where = (sessionId: string) => {
    for (const p of projects) {
      const s = p.sessions?.find((x) => x.id === sessionId);
      if (s) return { project: p, title: `${p.displayName} · ${sessionTitle(s)}` };
    }
    return undefined;
  };
  return (
    <Modal open={open} title="定时任务" footer={null} onCancel={onClose} width={620} destroyOnHidden>
      {list && list.length === 0 ? (
        <Empty description="没有待发送的定时消息。在对话的输入栏点时钟按钮即可定时发送。" />
      ) : (
        <List
          loading={!list}
          dataSource={[...(list ?? [])].sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor))}
          renderItem={(m) => {
            const at = where(m.sessionId);
            return (
              <List.Item
                actions={[
                  at ? (
                    <a key="open" onClick={() => { onOpenSession({ projectId: at.project.projectId, sessionId: m.sessionId }); onClose(); }}>打开对话</a>
                  ) : null,
                  <Button key="del" size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => void cf.api.cancelScheduled(m.sessionId, m.id).then(load, (e) => message.error(cleanError(e)))}>取消</Button>,
                ].filter(Boolean)}
              >
                <List.Item.Meta title={<span><ClockCircleOutlined /> {when(m.scheduledFor)}{at ? <Typography.Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>{at.title}</Typography.Text> : null}</span>} description={<Typography.Paragraph ellipsis={{ rows: 2 }} style={{ marginBottom: 0 }}>{m.content}</Typography.Paragraph>} />
              </List.Item>
            );
          }}
        />
      )}
    </Modal>
  );
}
