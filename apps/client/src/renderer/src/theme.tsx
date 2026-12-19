import { App as AntApp, ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';
type Resolved = 'light' | 'dark';

const STORAGE = 'claudefans.theme';

/** 两套主题的主要颜色：暖色调、低对比的柔和配色。界面其余颜色在 styles.css 的 CSS 变量里。 */
const PALETTE: Record<Resolved, { accent: string; bg: string; panel: string; elevated: string; border: string; text: string }> = {
  light: { accent: '#c96442', bg: '#faf9f5', panel: '#ffffff', elevated: '#ffffff', border: '#e5e1d6', text: '#2b2924' },
  dark: { accent: '#d97757', bg: '#262624', panel: '#30302e', elevated: '#333331', border: '#3d3c38', text: '#ecebe4' },
};

const ThemeCtx = createContext<{ mode: ThemeMode; resolved: Resolved; setMode(m: ThemeMode): void }>({ mode: 'system', resolved: 'light', setMode: () => undefined });

export const useTheme = () => useContext(ThemeCtx);

function readMode(): ThemeMode {
  try {
    const v = localStorage.getItem(STORAGE);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function ThemeRoot({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(readMode);
  const media = useMemo(() => window.matchMedia('(prefers-color-scheme: dark)'), []);
  const [systemDark, setSystemDark] = useState(media.matches);
  useEffect(() => {
    const on = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    media.addEventListener('change', on);
    return () => media.removeEventListener('change', on);
  }, [media]);
  const resolved: Resolved = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    // 标题栏右上角的系统按钮跟随主题
    const chrome = resolved === 'dark' ? ['#1f1e1d', '#b5b2a7', '#262624'] : ['#f3f1ea', '#6f6a5e', '#faf9f5'];
    window.claudefansWindow?.setChrome(chrome[0]!, chrome[1]!, chrome[2]!);
  }, [resolved]);
  const setMode = (m: ThemeMode) => {
    setModeState(m);
    try {
      localStorage.setItem(STORAGE, m);
    } catch {
      /* 偏好保存失败不影响使用 */
    }
  };
  const p = PALETTE[resolved];
  return (
    <ThemeCtx.Provider value={{ mode, resolved, setMode }}>
      <ConfigProvider
        locale={zhCN}
        theme={{
          algorithm: resolved === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
          token: {
            colorPrimary: p.accent,
            colorBgBase: p.bg,
            colorBgContainer: p.panel,
            colorBgElevated: p.elevated,
            colorBorder: p.border,
            colorBorderSecondary: p.border,
            colorTextBase: p.text,
            borderRadius: 10,
            fontFamily: '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif',
            motionDurationMid: '0.18s',
            // 关掉所有组件的打开/关闭动画（对话框、确认框、提示消息等）：个别电脑和鸿蒙手机上动画会卡在中途，
            // 对话框看得见却点不动（贴 Key、换 Key 时的确认框都遇到过）
            motion: false,
          },
          components: { Modal: { borderRadiusLG: 16 }, Button: { primaryShadow: 'none', defaultShadow: 'none' } },
        }}
      >
        <AntApp>{children}</AntApp>
      </ConfigProvider>
    </ThemeCtx.Provider>
  );
}
