// 手机客户端入口：先装上手机版 window.claudefans，再渲染与电脑客户端相同的界面（侧栏在手机上是抽屉）。
import { api, installLifecycle } from './api';
import { markStage } from './native';

window.claudefans = api;

const [{ StrictMode }, { createRoot }, { App }, { ThemeRoot }] = await Promise.all([
  import('react'),
  import('react-dom/client'),
  import('@client/App'),
  import('@client/theme'),
]);
await import('katex/dist/katex.min.css');
await import('@client/styles.css');
await import('./mobile.css');
markStage('界面代码已加载');

installLifecycle();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeRoot>
      <App />
    </ThemeRoot>
  </StrictMode>,
);
// 首次绘制完成
requestAnimationFrame(() => setTimeout(() => markStage('界面已显示'), 0));
