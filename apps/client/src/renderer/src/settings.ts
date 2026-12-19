import type { AppSettings } from '@shared/types';

/** 把字号设置写到 CSS 变量（与 smarttree 相同的 --font-size-base / --font-size-code）。 */
export function applyFontSettings(s: AppSettings) {
  document.documentElement.style.setProperty('--font-size-base', `${s.fontSize}px`);
  document.documentElement.style.setProperty('--font-size-code', `${s.codeFontSize}px`);
}
