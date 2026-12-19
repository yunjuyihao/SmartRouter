import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppSettings } from '../shared/types';

export { DEFAULT_SETTINGS, normalizeSettings } from '../shared/settings';
import { normalizeSettings, DEFAULT_SETTINGS } from '../shared/settings';

/** 客户端设置，保存在 userData/settings.json（先写临时文件再改名，断电也不会写坏）。 */
export class Settings {
  private readonly file: string;
  private value: AppSettings;

  constructor(dir: string) {
    this.file = join(dir, 'settings.json');
    try {
      this.value = normalizeSettings(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      this.value = { ...DEFAULT_SETTINGS };
    }
  }

  get(): AppSettings {
    return structuredClone(this.value);
  }

  set(patch: unknown): AppSettings {
    const p = (patch && typeof patch === 'object' ? patch : {}) as Partial<AppSettings>;
    this.value = normalizeSettings({ ...this.value, ...p, shortcuts: { ...this.value.shortcuts, ...(p.shortcuts ?? {}) } }, this.value);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.value, null, 2));
    renameSync(tmp, this.file);
    return this.get();
  }
}
