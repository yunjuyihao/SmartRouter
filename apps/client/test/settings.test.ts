import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/main/settings';
import { matchesShortcut } from '../src/shared/shortcuts';

describe('settings', () => {
  it('keeps valid values and clamps or drops invalid ones', () => {
    expect(normalizeSettings({ fontSize: 40, codeFontSize: 'x', shortcuts: { send: 'Ctrl+Enter', newline: 'rm -rf' }, notifyOnDone: false, extra: 1 })).toEqual({
      fontSize: 20,
      codeFontSize: DEFAULT_SETTINGS.codeFontSize,
      shortcuts: { send: 'Ctrl+Enter', newline: DEFAULT_SETTINGS.shortcuts.newline },
      notifyOnDone: false,
      hardwareAcceleration: true,
    });
    expect(normalizeSettings({ hardwareAcceleration: false }).hardwareAcceleration).toBe(false);
    expect(normalizeSettings({ hardwareAcceleration: 'no' }).hardwareAcceleration).toBe(true);
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('matches shortcuts with exact modifiers', () => {
    const key = (k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => ({ key: k, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt });
    expect(matchesShortcut(key('Enter'), 'Enter')).toBe(true);
    expect(matchesShortcut(key('Enter', { shift: true }), 'Enter')).toBe(false);
    expect(matchesShortcut(key('Enter', { ctrl: true }), 'Ctrl+Enter')).toBe(true);
    expect(matchesShortcut(key('Enter', { ctrl: true, shift: true }), 'Ctrl+Enter')).toBe(false);
  });
});
