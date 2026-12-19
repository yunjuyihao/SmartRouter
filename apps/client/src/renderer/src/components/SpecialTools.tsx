// 与 CloudCLI 一致的专门卡片：提问（AskUserQuestion）、任务清单（TodoWrite）、计划（ExitPlanMode），
// 以及这一轮结束后仍在运行的后台任务条。
import { CheckCircleFilled, CheckSquareOutlined, ClockCircleOutlined, FileTextOutlined, LoadingOutlined, QuestionCircleOutlined, StopOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { BackgroundTask } from '@shared/chat';
import { MessageContent } from '../rich/MessageContent';

interface Question {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string }>;
}

const record = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** 回答：CloudCLI 把答案并进了输入（answers）；实时那一刻只有一句确认文字，从里面解析。 */
function answersOf(input: Record<string, unknown>, result?: { content: string }): Record<string, string> {
  const folded = record(input.answers);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(folded)) out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  if (Object.keys(out).length || !result) return out;
  const pattern = /"([^"]+)"\s*=\s*"([^"]*)"/g;
  let m = pattern.exec(result.content);
  while (m) {
    out[m[1]!] = m[2]!;
    m = pattern.exec(result.content);
  }
  return out;
}

export function QuestionRecord({ input, result }: { input: unknown; result?: { content: string; isError: boolean } }) {
  const data = record(input);
  const questions = (Array.isArray(data.questions) ? data.questions : []) as Question[];
  const answers = answersOf(data, result);
  const answered = Object.keys(answers).length > 0;
  return (
    <div className="msg special-card">
      <div className="special-head">
        <QuestionCircleOutlined /> 提问
        <span className="special-state">{answered ? '已回答' : result?.isError ? '未回答' : '等待回答'}</span>
      </div>
      {questions.map((q) => {
        const picked = (answers[q.question] ?? '').split(', ').filter(Boolean);
        const known = new Set((q.options ?? []).map((o) => o.label));
        return (
          <div className="q-block" key={q.question}>
            <div className="q-text">{q.header && <span className="q-header">{q.header}</span>}{q.question}</div>
            <div className="q-options">
              {(q.options ?? []).map((o) => (
                <span key={o.label} className={`q-option${picked.includes(o.label) ? ' picked' : ''}`} title={o.description}>
                  {picked.includes(o.label) && <CheckCircleFilled />} {o.label}
                </span>
              ))}
              {picked.filter((p) => !known.has(p)).map((p) => (
                <span key={p} className="q-option picked"><CheckCircleFilled /> {p}</span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function Checklist({ input }: { input: unknown }) {
  const todos = (Array.isArray(record(input).todos) ? record(input).todos : []) as Array<{ content?: string; activeForm?: string; status?: string }>;
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <div className="msg special-card">
      <div className="special-head">
        <CheckSquareOutlined /> 任务清单
        <span className="special-state">{done} / {todos.length}</span>
      </div>
      <ul className="todo-list">
        {todos.map((t, i) => (
          <li key={i} className={`todo ${t.status ?? 'pending'}`}>
            {t.status === 'completed' ? <CheckCircleFilled /> : t.status === 'in_progress' ? <LoadingOutlined /> : <span className="todo-dot" />}
            <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PlanRecord({ input, result }: { input: unknown; result?: { content: string; isError: boolean } }) {
  const plan = typeof record(input).plan === 'string' ? (record(input).plan as string) : '';
  return (
    <details className="msg special-card plan-card" open>
      <summary className="special-head">
        <FileTextOutlined /> 计划
        <span className="special-state">{result ? (result.isError ? '未批准' : '已批准') : '等待确认'}</span>
      </summary>
      <MessageContent content={plan} />
    </details>
  );
}

/** 这一轮结束后仍在运行的后台任务：Claude Code 会在它们结束后自己再开一轮。 */
export function BackgroundBar({ tasks, online, onStop }: { tasks: BackgroundTask[]; online: boolean; onStop(taskId?: string): void }) {
  if (!tasks.length) return null;
  const kind = (t: BackgroundTask) => (t.workflowName ? `工作流 ${t.workflowName}` : t.taskType === 'local_agent' || t.taskType === 'agent' ? '子代理' : t.taskType === 'local_bash' || t.taskType === 'shell' ? '后台命令' : '后台任务');
  return (
    <div className="background-bar">
      <div className="background-head">
        <ClockCircleOutlined /> 后台还有 {tasks.length} 个任务在运行，完成后会接着回复；现在发的消息会作为插话送达
        <span style={{ flex: 1 }} />
        {tasks.length > 1 && (
          <Button size="small" type="text" danger icon={<StopOutlined />} disabled={!online} onClick={() => onStop()}>全部停止</Button>
        )}
      </div>
      {tasks.map((t) => (
        <div className="background-task" key={t.taskId}>
          <LoadingOutlined />
          <span className="kind">{kind(t)}</span>
          <Tooltip title={t.description}>
            <span className="text">{t.description || t.taskId}</span>
          </Tooltip>
          <Button size="small" type="text" danger disabled={!online} onClick={() => onStop(t.taskId)}>停止</Button>
        </div>
      ))}
    </div>
  );
}
