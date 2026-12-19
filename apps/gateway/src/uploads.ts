import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite } from './state.js';

/** 附件在服务器上保留三天，之后自动删除（只删经网关上传的文件）。 */
export const UPLOAD_TTL_MS = 3 * 86_400_000;

export interface UploadRecord {
  keyId: string;
  at: number;
  name?: string;
  /** Word / PPT / Excel 附件另存的文字版（同样在 CloudCLI 的附件目录里） */
  /** 旧版本（1.2）给 Word / PPT / Excel 另存的文字版：到期与原文件一并删除 */
  text?: { path: string; name: string };
  /** 图片内容的 sha256（对 Base64 文本算，见 historyimages.ts）：对话记录里认出这张图，直接给原路径 */
  digest?: string;
}

/**
 * 记下每个附件属于哪把 Key（发送时只能引用自己的附件），并持久化到 uploads.json：
 * 网关重启后附件仍然有效，到期清理也不会漏。
 */
export class UploadStore {
  private readonly file: string;
  private readonly map = new Map<string, UploadRecord>();
  private readonly roots: string[];

  constructor(
    stateDir: string,
    /** 允许删除的目录：CloudCLI 的附件目录，默认 ~/.cloudcli/assets */
    assetsDirs: string[] = [join(homedir(), '.cloudcli', 'assets')],
    private readonly ttlMs = UPLOAD_TTL_MS,
  ) {
    this.file = join(stateDir, 'uploads.json');
    this.roots = assetsDirs.map((d) => resolve(d));
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, UploadRecord>;
      for (const [p, v] of Object.entries(raw)) if (v && typeof v.keyId === 'string' && typeof v.at === 'number') this.map.set(p, v);
    } catch {
      /* 第一次运行或文件损坏：从空开始 */
    }
  }

  get(path: string): UploadRecord | undefined {
    return this.map.get(path);
  }

  /** 按图片指纹找这把 Key 上传、文件还在的那一张 */
  findImage(digest: string, keyId: string): { path: string; name?: string } | undefined {
    for (const [path, r] of this.map) if (r.digest === digest && r.keyId === keyId && existsSync(path)) return { path, name: r.name };
    return undefined;
  }

  set(path: string, record: UploadRecord) {
    this.map.set(path, record);
    this.save();
  }

  private save() {
    atomicWrite(this.file, JSON.stringify(Object.fromEntries(this.map)));
  }

  /** 只删附件目录里直接存放的文件，别的路径一律不碰。 */
  private removable(path: string): boolean {
    const p = resolve(path);
    return this.roots.includes(dirname(p));
  }

  /** 删除过期附件；返回删掉的文件数。 */
  sweep(now = Date.now()): number {
    let removed = 0;
    let changed = false;
    for (const [path, record] of this.map) {
      if (now - record.at < this.ttlMs) continue;
      for (const p of [path, record.text?.path]) {
        if (!p || !this.removable(p)) continue;
        try {
          if (existsSync(p)) {
            unlinkSync(p);
            removed++;
          }
        } catch {
          /* 删不掉下次再试也没用：记录照样移除 */
        }
      }
      this.map.delete(path);
      changed = true;
    }
    if (changed) this.save();
    return removed;
  }
}
