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

/**
 * 2.0 起软件名改成英文，数据目录默认也会跟着换名。装过中文名版本的电脑继续用原来的目录
 * （SmartRouter客户端：Key、设置、加密密钥都在里面），不搬也不复制。必须在 requestSingleInstanceLock 之前调用。
 */
export function keepLegacyDataDir(name: string): void {
  try {
    const legacy = join(app.getPath('appData'), name);
    if (existsSync(legacy)) app.setPath('userData', legacy);
  } catch (error) {
    console.error('沿用旧数据目录失败', error);
  }
}
