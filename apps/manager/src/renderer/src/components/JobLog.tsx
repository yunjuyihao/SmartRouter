import { Alert, Card, Tag } from 'antd';
import { useEffect, useRef } from 'react';
import type { JobView } from '@shared/types';

export const OP_TEXT: Record<string, string> = {
  account: '工作用户',
  localization: '本土化设置',
  desktop: '虚拟桌面',
  chrome: 'Chrome',
  input: '中文输入法',
  input_remove: '卸载中文输入法',
  claude: 'Claude Code',
  cloud: 'CloudCLI',
  ip: '出入口 IP',
};
export const opText = (op: string) => op.split('+').map((o) => OP_TEXT[o] ?? o).join(' → ');

/** 服务器后台任务的实时日志。任务在服务器上独立运行，关掉窗口或断线都不会中断。 */
export function JobLog({ job }: { job?: JobView }) {
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [job?.lines.length]);
  if (!job) return null;
  return (
    <Card
      size="small"
      title={
        <span>
          {opText(job.op)} {job.running ? <Tag color="processing">进行中</Tag> : job.error ? <Tag color="red">失败</Tag> : <Tag color="green">完成</Tag>}
        </span>
      }
    >
      {job.error && <Alert type="error" showIcon message={job.error} style={{ marginBottom: 8, whiteSpace: 'pre-wrap' }} />}
      <pre ref={box} style={{ maxHeight: 280, overflow: 'auto', margin: 0, fontSize: 12, background: '#1f1f1f', color: '#e6e6e6', padding: 10, borderRadius: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {job.lines.join('\n') || '等待服务器输出…'}
      </pre>
    </Card>
  );
}
