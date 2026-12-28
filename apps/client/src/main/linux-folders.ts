import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Project } from '../shared/types';

/**
 * Linux 客户端在本机记住用户选过的项目文件夹。它是本机沙箱的授权来源：即使服务器把某个项目
 * 的 localFolder 改成别的路径，客户端也不会仅凭服务器字段就把它挂进沙箱。
 *
 * 数据沿用手工 Linux 移植版的文件名和位置，避免升级后出现两套目录授权文件。
 */
export class LinuxFolders {
  private readonly file: string;
  private data: Record<string, Record<string, string>> = {};

  constructor(dataDir: string) {
    this.file = join(dataDir, 'linux-folders.json');
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const clean: Record<string, Record<string, string>> = {};
          for (const [keyId, byProject] of Object.entries(parsed as Record<string, unknown>)) {
            if (!byProject || typeof byProject !== 'object' || Array.isArray(byProject)) continue;
            for (const [projectPath, folder] of Object.entries(byProject as Record<string, unknown>)) {
              if (typeof folder === 'string' && folder) (clean[keyId] ??= {})[projectPath] = folder;
            }
          }
          this.data = clean;
        }
      }
    } catch {
      /* 文件损坏时当作空表，不因为坏文件阻止启动 */
    }
  }

  get(keyId: string, projectPath: string): string | undefined {
    const folder = this.data[keyId]?.[projectPath];
    return typeof folder === 'string' && folder ? folder : undefined;
  }

  /** 服务器上同一个项目仍指向本机选择过的那个目录时，才返回本机授权。 */
  approved(keyId: string, projectPath: string, serverFolder: string | null | undefined): string | undefined {
    const folder = this.get(keyId, projectPath);
    return folder && folder === serverFolder ? folder : undefined;
  }

  set(keyId: string, projectPath: string, folder: string): void {
    (this.data[keyId] ??= {})[projectPath] = folder;
    this.save();
  }

  /** 删除已经从服务器消失的项目的本机授权。 */
  prune(keyId: string, projectPaths: Iterable<string>): void {
    const existing = this.data[keyId];
    if (!existing) return;
    const keep = new Set(projectPaths);
    let changed = false;
    for (const projectPath of Object.keys(existing)) {
      if (keep.has(projectPath)) continue;
      delete existing[projectPath];
      changed = true;
    }
    if (!Object.keys(existing).length) delete this.data[keyId];
    if (changed) this.save();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
    chmodSync(this.file, 0o600);
  }
}

/**
 * 从服务器项目列表计算本机沙箱应该挂载的目录。项目不在列表里就撤销本机授权；项目的服务端路径
 * 与本机选择不同就暂时不挂载。
 */
export function approvedFolders(projects: Array<Pick<Project, 'path' | 'localFolder'>>, keyId: string, store: LinuxFolders): string[] {
  store.prune(keyId, projects.map((project) => project.path));
  return [...new Set(projects.map((project) => store.approved(keyId, project.path, project.localFolder)).filter((folder): folder is string => Boolean(folder)))];
}
