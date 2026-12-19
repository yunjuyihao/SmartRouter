// 字号与快捷键两页照搬 smarttree（src/renderer/src/components/SettingsModal.tsx 的"画面""快捷键"），
// 另加 smarttree"实验室"里的"任务完成通知"，以及电脑端的"高级"（显卡加速、诊断记录）。
import { Button, Form, Input, Modal, Slider, Switch, Tabs, Typography, App as AntApp } from 'antd';
import { useEffect, useState } from 'react';
import type { AppSettings } from '@shared/types';
import { applyFontSettings } from '../settings';
import { cleanError } from '../util';

const cf = window.claudefans;

export function SettingsModal({ open, onClose, onSaved }: { open: boolean; onClose(): void; onSaved(s: AppSettings): void }) {
  const { message, modal } = AntApp.useApp();
  const [value, setValue] = useState<AppSettings | null>(null);
  const [initialGpu, setInitialGpu] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open)
      void cf.settings.get().then((s) => {
        setValue(s);
        setInitialGpu(s.hardwareAcceleration);
      });
  }, [open]);

  if (!value) return null;
  const set = (patch: Partial<AppSettings>) => setValue({ ...value, ...patch });
  const values = Object.values(value.shortcuts);
  const dup = values.filter((v, i) => v && values.indexOf(v) !== i);

  const save = async () => {
    if (dup.length) return;
    setSaving(true);
    try {
      const saved = await cf.settings.set(value);
      applyFontSettings(saved);
      onSaved(saved);
      onClose();
      if (saved.hardwareAcceleration !== initialGpu && cf.app.relaunch) {
        const relaunch = cf.app.relaunch;
        modal.confirm({
          title: '重启客户端后生效',
          content: `显卡加速已${saved.hardwareAcceleration ? '打开' : '关闭'}，需要重启客户端才会生效。正在进行的任务会被停止。`,
          okText: '现在重启',
          cancelText: '稍后',
          onOk: () => relaunch(),
        });
      }
    } catch (e) {
      message.error(cleanError(e));
    } finally {
      setSaving(false);
    }
  };

  const displayTab = (
    <Form layout="vertical">
      <Form.Item label={`全局字号：${value.fontSize}px`}>
        <Slider min={11} max={20} value={value.fontSize} onChange={(fontSize) => set({ fontSize })} />
      </Form.Item>
      <Form.Item label={`代码块字号：${value.codeFontSize}px`}>
        <Slider min={10} max={18} value={value.codeFontSize} onChange={(codeFontSize) => set({ codeFontSize })} />
      </Form.Item>
    </Form>
  );

  const shortcutsTab = (
    <Form layout="vertical">
      {(
        [
          { key: 'send', label: '发送消息' },
          { key: 'newline', label: '换行' },
        ] as const
      ).map(({ key, label }) => (
        <Form.Item key={key} label={label}>
          <Input
            value={value.shortcuts[key]}
            readOnly
            placeholder="点击后按下快捷键"
            onKeyDown={(e) => {
              e.preventDefault();
              const parts: string[] = [];
              if (e.ctrlKey) parts.push('Ctrl');
              if (e.shiftKey) parts.push('Shift');
              if (e.altKey) parts.push('Alt');
              if (e.key !== 'Control' && e.key !== 'Shift' && e.key !== 'Alt') parts.push(e.key === 'Enter' ? 'Enter' : e.key);
              if (parts.length > 0 && parts.includes('Enter')) set({ shortcuts: { ...value.shortcuts, [key]: parts.join('+') } });
            }}
            style={{ cursor: 'pointer' }}
          />
        </Form.Item>
      ))}
      {dup.length > 0 && (
        <Typography.Text type="danger" style={{ display: 'block', marginTop: 8 }}>
          ⚠️ 快捷键冲突：{[...new Set(dup)].join('、')} 被重复使用
        </Typography.Text>
      )}
    </Form>
  );

  const notifyTab = (
    <Form layout="vertical">
      <Form.Item label="任务完成通知" extra="一轮对话结束时在右下角弹出系统通知。窗口正在前台时不弹，避免挡住你正在看的内容；最小化或隐藏到托盘时会弹。">
        <Switch aria-label="任务完成通知" checked={value.notifyOnDone} onChange={(notifyOnDone) => set({ notifyOnDone })} />
      </Form.Item>
    </Form>
  );

  const advancedTab = (
    <Form layout="vertical">
      <Form.Item label="显卡加速" extra="界面用显卡绘制。个别电脑的显卡驱动不兼容，会出现打开就卡住、输入框点了没反应、画面不刷新等情况，关闭后一般就正常了。重启客户端后生效。">
        <Switch aria-label="显卡加速" checked={value.hardwareAcceleration} onChange={(hardwareAcceleration) => set({ hardwareAcceleration })} />
      </Form.Item>
      {cf.app.openDiagnostics && (
        <Form.Item label="诊断记录" extra="界面卡住、崩溃或安装本机远程控制失败时会记录在这里。遇到问题时把这个文件发给管理员。">
          <Button onClick={() => void cf.app.openDiagnostics?.()}>打开诊断记录所在文件夹</Button>
        </Form.Item>
      )}
    </Form>
  );

  return (
    <Modal
      title="设置"
      open={open}
      onCancel={onClose}
      onOk={() => void save()}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      okButtonProps={{ disabled: dup.length > 0 }}
      width={560}
      destroyOnHidden
      styles={{ body: { maxHeight: '60vh', overflow: 'auto' } }}
    >
      <Tabs
        items={[
          { key: 'display', label: '画面', children: displayTab },
          // 手机：软键盘没有组合键，完成通知暂未提供
          ...(window.claudefans.platform === 'mobile'
            ? []
            : [
                { key: 'shortcuts', label: '快捷键', children: shortcutsTab },
                { key: 'notify', label: '通知', children: notifyTab },
                { key: 'advanced', label: '高级', children: advancedTab },
              ]),
        ]}
      />
    </Modal>
  );
}
