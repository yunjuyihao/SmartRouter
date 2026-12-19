// iPhone 网页版的首次使用指引：添加到主屏幕 → 在主屏幕 App 里粘贴 Key（网关证书由 Let's Encrypt 签发，Safari 直接信任，不用装证书）。
import { Button, Typography } from 'antd';

const DONE = 'smartrouter.setupDone';

const standalone = () =>
  (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;

const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** 从主屏幕打开时不显示；在浏览器里打开、且没点过"跳过"时显示。 */
export function needsSetup(): boolean {
  if (standalone()) return false;
  try {
    return localStorage.getItem(DONE) !== '1';
  } catch {
    return true;
  }
}

export function Setup() {
  const skip = () => {
    try {
      localStorage.setItem(DONE, '1');
    } catch {
      /* 无痕浏览存不下：这次直接进入 */
    }
    location.reload();
  };
  return (
    <div className="setup">
      <div className="setup-card">
        <div className="setup-brand">
          Smart<span>Router</span>
        </div>
        <Typography.Title level={4} style={{ marginTop: 4 }}>
          在 iPhone 上使用
        </Typography.Title>
        {!isApple() && (
          <Typography.Paragraph type="secondary">
            这是给 iPhone 准备的网页版。电脑请安装 SmartRouter Client，安卓手机请安装 SmartRouter 安卓版。
          </Typography.Paragraph>
        )}
        <Typography.Paragraph type="secondary">第一次使用需要下面两步，只做一次。请使用 Safari。</Typography.Paragraph>
        <ol className="setup-steps">
          <li>
            <b>添加到主屏幕</b>
            <div>点 Safari 底部的分享按钮 → "添加到主屏幕"。</div>
          </li>
          <li>
            <b>粘贴 Key</b>
            <div>从主屏幕的 SmartRouter 图标打开，会自动弹出"Key 与连接"，粘贴别人发给你的 Key，点"验证并保存"。</div>
            <div className="setup-note">在 Safari 里粘贴的 Key 不会带到主屏幕上的 App 里，请在主屏幕 App 里粘贴。</div>
          </li>
        </ol>
        <Button block onClick={skip}>
          跳过，先在浏览器里使用
        </Button>
      </div>
    </div>
  );
}
