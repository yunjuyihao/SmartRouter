// 右键"复制"，移植自 smarttree ChatBubble：右键按下时先记下选区（菜单获得焦点后选区会丢失），
// 有选区只复制选中部分，没有选区复制整条消息；复制为 Markdown 纯文本 + Word 可识别的富文本。
import { CopyOutlined } from '@ant-design/icons';
import { App as AntApp, Dropdown } from 'antd';
import { useRef, type ReactNode } from 'react';
import { copyAsWord } from './copyAsWord';
import { getMessageSelection, type MessageCopySource } from './messageSelection';

/** index：消息序号，供右侧上下翻页按钮定位（data-msg-index）。 */
export function CopyMenu({ markdown, className, index, children }: { markdown: string; className?: string; index?: number; children: ReactNode }) {
  const { message } = AntApp.useApp();
  const ref = useRef<HTMLDivElement>(null);
  // 选区丢失绝不能变成"悄悄复制整条消息"
  const captured = useRef<{ source: MessageCopySource | null } | null>(null);
  const prepared = useRef(false);

  const full = (): MessageCopySource => ({ markdown, html: ref.current?.querySelector('.msg-md')?.innerHTML });
  const capture = () => {
    const selection = window.getSelection();
    const hasSelection = !!selection && selection.rangeCount > 0 && !selection.isCollapsed;
    const selected = getMessageSelection(ref.current);
    captured.current = { source: selected || (hasSelection ? null : full()) };
  };
  const copy = async () => {
    const snapshot = captured.current;
    const source = snapshot ? snapshot.source : getMessageSelection(ref.current);
    captured.current = null;
    prepared.current = false;
    if (!source) {
      message.warning('未能取得选中内容，请重新选择后复制；未复制整条消息');
      return;
    }
    try {
      const { fallbacks } = await copyAsWord(source);
      if (fallbacks) message.warning('已复制；部分公式使用兼容格式，Markdown 原文已保留');
      else message.success('已复制');
    } catch (error) {
      message.error((error as Error)?.message || '复制失败，请重试');
    }
  };

  return (
    <div
      ref={ref}
      className={className}
      data-msg-index={index}
      onPointerDownCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        prepared.current = event.button === 2;
        if (event.button === 2) capture();
        else captured.current = null;
      }}
      onKeyDownCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          capture();
          prepared.current = true;
        }
      }}
      onContextMenuCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (!prepared.current) capture();
        prepared.current = false;
      }}
    >
      <Dropdown trigger={['contextMenu']} transitionName="" menu={{ items: [{ key: 'copy', label: '复制', icon: <CopyOutlined />, onClick: () => void copy() }] }}>
        <div>{children}</div>
      </Dropdown>
    </div>
  );
}
