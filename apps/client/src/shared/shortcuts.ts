/** 按键事件是否匹配形如 "Ctrl+Enter" 的快捷键（修饰键必须完全一致，照搬 smarttree）。 */
export function matchesShortcut(e: { key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, shortcut: string): boolean {
  const parts = shortcut.split('+');
  const key = parts[parts.length - 1];
  return e.key === key && e.ctrlKey === parts.includes('Ctrl') && e.shiftKey === parts.includes('Shift') && e.altKey === parts.includes('Alt');
}
