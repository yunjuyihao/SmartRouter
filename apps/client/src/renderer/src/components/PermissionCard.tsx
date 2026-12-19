import { Button, Card, Checkbox, Input, Radio, Space, Typography } from 'antd';
import { useState } from 'react';
import type { PendingPermission } from '@shared/chat';
import { MessageContent } from '../rich/MessageContent';
import { shortJson } from '../util';

const cf = window.claudefans;

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string }>;
}

/** 工具审批、Claude 提问（AskUserQuestion）、计划确认（ExitPlanMode）三种卡片。 */
export function PermissionCard({ permission, disabled }: { permission: PendingPermission; disabled: boolean }) {
  const { requestId, toolName, input } = permission;
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [sent, setSent] = useState(false);
  const answer = (allow: boolean, updatedInput?: unknown, message?: string) => {
    setSent(true);
    cf.chat.answer({ requestId, allow, updatedInput, message });
  };
  const data = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

  if (toolName === 'AskUserQuestion' && Array.isArray(data.questions)) {
    const questions = data.questions as Question[];
    const ready = questions.every((q) => (answers[q.question]?.length ?? 0) > 0 || other[q.question]?.trim());
    const submit = () => {
      const result: Record<string, string> = {};
      for (const q of questions) {
        const picked = [...(answers[q.question] ?? [])];
        if (other[q.question]?.trim()) picked.push(other[q.question]!.trim());
        result[q.question] = picked.join(', ');
      }
      answer(true, { ...data, answers: result });
    };
    return (
      <Card size="small" title="想问你" style={{ margin: '12px 0', borderColor: '#c2566f' }}>
        <Space direction="vertical" style={{ width: '100%' }}>
          {questions.map((q) => (
            <div key={q.question}>
              <Typography.Text strong>{q.question}</Typography.Text>
              <div style={{ marginTop: 6 }}>
                {q.multiSelect ? (
                  <Checkbox.Group value={answers[q.question]} onChange={(v) => setAnswers((a) => ({ ...a, [q.question]: v as string[] }))}>
                    <Space direction="vertical">
                      {(q.options ?? []).map((o) => (
                        <Checkbox key={o.label} value={o.label}>
                          {o.label}
                          {o.description && <Typography.Text type="secondary"> — {o.description}</Typography.Text>}
                        </Checkbox>
                      ))}
                    </Space>
                  </Checkbox.Group>
                ) : (
                  <Radio.Group value={answers[q.question]?.[0]} onChange={(e) => setAnswers((a) => ({ ...a, [q.question]: [e.target.value as string] }))}>
                    <Space direction="vertical">
                      {(q.options ?? []).map((o) => (
                        <Radio key={o.label} value={o.label}>
                          {o.label}
                          {o.description && <Typography.Text type="secondary"> — {o.description}</Typography.Text>}
                        </Radio>
                      ))}
                    </Space>
                  </Radio.Group>
                )}
                <Input size="small" style={{ marginTop: 6 }} placeholder="其他（自己填写）" value={other[q.question]} onChange={(e) => setOther((o) => ({ ...o, [q.question]: e.target.value }))} />
              </div>
            </div>
          ))}
          <Space>
            <Button type="primary" disabled={disabled || sent || !ready} onClick={submit}>
              提交回答
            </Button>
            <Button disabled={disabled || sent} onClick={() => answer(false, undefined, '用户跳过了这个问题')}>
              跳过
            </Button>
          </Space>
        </Space>
      </Card>
    );
  }

  if (toolName === 'ExitPlanMode') {
    const plan = typeof data.plan === 'string' ? data.plan : shortJson(data);
    return (
      <Card size="small" title="计划，等你确认" style={{ margin: '12px 0', borderColor: '#c2566f' }}>
        <MessageContent className="msg-assistant" content={plan} />
        <Input.TextArea rows={2} placeholder="不同意时可以写下修改意见（可选）" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
        <Space style={{ marginTop: 8 }}>
          <Button type="primary" disabled={disabled || sent} onClick={() => answer(true, data)}>
            批准并执行
          </Button>
          <Button disabled={disabled || sent} onClick={() => answer(false, undefined, feedback.trim() || '用户没有批准这个计划，请继续规划')}>
            继续修改计划
          </Button>
        </Space>
      </Card>
    );
  }

  return (
    <Card size="small" title={`请求使用工具：${toolName}`} style={{ margin: '12px 0', borderColor: '#faad14' }}>
      <pre style={{ maxHeight: 260, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12, margin: 0 }}>{shortJson(input)}</pre>
      <Space style={{ marginTop: 8 }}>
        <Button type="primary" disabled={disabled || sent} onClick={() => answer(true, input)}>
          允许
        </Button>
        <Button danger disabled={disabled || sent} onClick={() => answer(false, undefined, '用户拒绝了这次工具调用')}>
          拒绝
        </Button>
      </Space>
    </Card>
  );
}
