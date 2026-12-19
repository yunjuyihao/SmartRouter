import { cpSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { app } from 'electron';

/** 只是缓存，不必搬 */
const SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'Crashpad', 'logs', 'blob_storage']);

/**
 * 产品改名（claudefans → SmartRouter）后数据目录随之改变。新目录里还没有我们的数据、旧目录里有时，
 * 整体复制过来（包括 Local State：safeStorage 的加密密钥存在里面，少了它保存的密码和 Key 无法解密）。
 * 旧目录原样保留，出问题可以回退。必须在 requestSingleInstanceLock 之前调用。
 */
export function migrateUserData(oldName: string, marker: string): void {
  try {
    const target = app.getPath('userData');
    const source = join(app.getPath('appData'), oldName);
    if (source === target || !existsSync(join(source, marker)) || existsSync(join(target, marker))) return;
    cpSync(source, target, {
      recursive: true,
      force: false,
      errorOnExist: false,
      filter: (path) => !SKIP.has(basename(path)) && !/^Singleton/.test(basename(path)),
    });
  } catch (error) {
    console.error('迁移旧数据目录失败', error);
  }
}
