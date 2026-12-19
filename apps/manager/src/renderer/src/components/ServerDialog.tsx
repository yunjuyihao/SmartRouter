import { Form, Input, InputNumber, Modal } from 'antd';
import { useEffect, useState } from 'react';
import type { NewServerInput } from '@shared/types';

interface Props {
  open: boolean;
  title: string;
  initial?: Partial<NewServerInput>;
  onCancel(): void;
  onSubmit(input: NewServerInput): Promise<void>;
}

/** 添加服务器与修改登录信息共用。 */
export function ServerDialog({ open, title, initial, onCancel, onSubmit }: Props) {
  const [form] = Form.useForm<NewServerInput>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (open) {
      form.setFieldsValue({ host: '', port: 22, username: 'root', password: '', ...initial });
      setError(undefined);
    }
  }, [open]);

  const submit = async () => {
    const values = await form.validateFields();
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit({ ...values, host: values.host.trim(), username: values.username.trim() });
    } catch (e) {
      setError(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title={title} onCancel={onCancel} onOk={submit} confirmLoading={busy} okText="保存" destroyOnHidden>
      <Form form={form} layout="vertical" requiredMark={false}>
        <Form.Item label="IP 地址" name="host" rules={[{ required: true, message: '请填写服务器 IP 或域名' }]}>
          <Input placeholder="例如 203.0.113.10" autoFocus disabled={Boolean(initial?.host)} />
        </Form.Item>
        <Form.Item label="SSH 端口" name="port" rules={[{ required: true }]}>
          <InputNumber min={1} max={65535} style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item label="用户名" name="username" rules={[{ required: true, message: '请填写用户名' }]}>
          <Input />
        </Form.Item>
        <Form.Item label="密码" name="password" rules={[{ required: true, message: '请填写密码' }]}>
          <Input.Password autoComplete="off" />
        </Form.Item>
        {error && <div style={{ color: '#d4380d' }}>{error}</div>}
      </Form>
    </Modal>
  );
}
