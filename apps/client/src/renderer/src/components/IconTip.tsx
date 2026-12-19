import { Tooltip, type TooltipProps } from 'antd';

/**
 * 图标按钮的文字提示。手机上没有鼠标悬停，一点按钮就会弹出灰色提示、挡住界面，所以手机上不显示；
 * 电脑上照旧是 antd 的 Tooltip。
 */
export function IconTip(props: TooltipProps) {
  if (window.claudefans.platform === 'mobile') return <>{props.children}</>;
  return <Tooltip {...props} />;
}
