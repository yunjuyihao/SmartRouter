// iPhone 网页版入口：与安卓版同一套界面（../../web/src），网络层换成浏览器实现（vite 把 ./native 换成 native-browser.ts）。
// 在 Safari 里（还没添加到主屏幕）先显示安装指引；从主屏幕图标打开时直接进入界面。
import { api, installLifecycle } from '../../web/src/api';

window.claudefans = api;

const [{ StrictMode }, { createRoot }, { App }, { ThemeRoot }, { Setup, needsSetup }] = await Promise.all([
  import('react'),
  import('react-dom/client'),
  import('@client/App'),
  import('@client/theme'),
  import('./Setup'),
]);
await import('katex/dist/katex.min.css');
await import('@client/styles.css');
await import('../../web/src/mobile.css');
await import('./webapp.css');

installLifecycle();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeRoot>{needsSetup() ? <Setup /> : <App />}</ThemeRoot>
  </StrictMode>,
);
