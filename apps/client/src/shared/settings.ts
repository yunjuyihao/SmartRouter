import type { AppSettings } from './types';

export const DEFAULT_SETTINGS: AppSettings = {
  fontSize: 15,
  codeFontSize: 13,
  shortcuts: { send: 'Enter', newline: 'Shift+Enter' },
  notifyOnDone: true,
  hardwareAcceleration: true,
};

const SHORTCUT = /^(?:(?:Ctrl|Shift|Alt)\+){0,3}Enter$/;

/** 把任意输入整理成合法设置：未知字段丢弃，越界数值夹到范围内。 */
export function normalizeSettings(raw: unknown, base: AppSettings = DEFAULT_SETTINGS): AppSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<AppSettings>;
  const clamp = (v: unknown, min: number, max: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d);
  const key = (v: unknown, d: string) => (typeof v === 'string' && SHORTCUT.test(v) ? v : d);
  const sc = (r.shortcuts ?? {}) as Partial<AppSettings['shortcuts']>;
  return {
    fontSize: clamp(r.fontSize, 11, 20, base.fontSize),
    codeFontSize: clamp(r.codeFontSize, 10, 18, base.codeFontSize),
    shortcuts: { send: key(sc.send, base.shortcuts.send), newline: key(sc.newline, base.shortcuts.newline) },
    notifyOnDone: typeof r.notifyOnDone === 'boolean' ? r.notifyOnDone : base.notifyOnDone,
    hardwareAcceleration: typeof r.hardwareAcceleration === 'boolean' ? r.hardwareAcceleration : base.hardwareAcceleration,
  };
}
