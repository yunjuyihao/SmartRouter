import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 客户端拿到的图片路径前缀：/v1/assets/image 认出它就到这里取 */
export const HISTORY_IMAGE_PREFIX = 'cf-history/';
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const TYPE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const NAME = /^cf-history\/([0-9a-f]{64})\.(png|jpg|gif|webp)$/;
/** 多久没被看过就删（删了也不要紧：下次拉对话记录时会从记录里重新存出来） */
export const HISTORY_IMAGE_TTL_MS = 7 * 86_400_000;
/** 整个目录最多占多少磁盘，超出先删最久没看的 */
export const HISTORY_IMAGE_MAX_BYTES = 200 * 1024 * 1024;

/** 对话记录里一张 Base64 图片的指纹：sha256(Base64 文本)，与上传时对原文件 Base64 算的一致。 */
export const imageDigest = (base64: string) => createHash('sha256').update(base64).digest('hex');

/** 拆开 data:image/...;base64,... */
export function parseImageDataUrl(dataUrl: string): { type: string; base64: string } | undefined {
  const m = /^data:(image\/[a-z+.-]+);base64,/i.exec(dataUrl);
  if (!m) return undefined;
  return { type: m[1]!.toLowerCase(), base64: dataUrl.slice(m[0].length) };
}

/**
 * Claude 对话记录里的图片是整张 Base64（CloudCLI 从会话文件原样读出），每拉一次记录就整张再传一遍，
 * 贴过截图的对话每轮结束都要重新下载几 MB。网关把它们存成文件，记录里只给路径，客户端按路径取一次、缓存起来。
 * 文件名是图片内容的 sha256：知道文件名就等于已经有这张图，不会泄露别人的图片。
 */
export class HistoryImages {
  constructor(
    private readonly dir: string,
    private readonly ttlMs = HISTORY_IMAGE_TTL_MS,
    private readonly maxBytes = HISTORY_IMAGE_MAX_BYTES,
  ) {}

  /** 存下一张图（已存过就只刷新时间），返回给客户端的路径；不是认得的图片格式返回 undefined。 */
  stash(type: string, base64: string, digest = imageDigest(base64)): string | undefined {
    const ext = EXT[type];
    if (!ext) return undefined;
    const name = `${digest}.${ext}`;
    const file = join(this.dir, name);
    try {
      if (existsSync(file)) {
        touch(file);
      } else {
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(file, Buffer.from(base64, 'base64'));
      }
    } catch {
      return undefined; // 写不了（磁盘满等）：照旧把 Base64 留在记录里
    }
    return HISTORY_IMAGE_PREFIX + name;
  }

  /** 按客户端给的路径读图；路径不合规或文件已删返回 undefined。 */
  read(path: string): { type: string; data: Buffer } | undefined {
    const m = NAME.exec(path);
    if (!m) return undefined;
    const file = join(this.dir, `${m[1]}.${m[2]}`);
    try {
      const data = readFileSync(file);
      touch(file);
      return { type: TYPE[m[2]!]!, data };
    } catch {
      return undefined;
    }
  }

  /** AI 回复里放在 /tmp 的图片留一份（见 replyimages.ts）；name 由网关生成，不来自客户端 */
  keep(name: string, data: Buffer): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, name), data);
    } catch {
      /* 留不下来只影响原文件没了之后的显示 */
    }
  }

  recall(name: string): Buffer | undefined {
    const file = join(this.dir, name);
    try {
      const data = readFileSync(file);
      touch(file);
      return data;
    } catch {
      return undefined;
    }
  }

  /** 删掉过期的，再把总量压到上限以内；返回删掉的文件数。 */
  sweep(now = Date.now()): number {
    let entries: Array<{ file: string; at: number; size: number }>;
    try {
      entries = readdirSync(this.dir).flatMap((n) => {
        const file = join(this.dir, n);
        try {
          const s = statSync(file);
          return s.isFile() ? [{ file, at: s.mtimeMs, size: s.size }] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return 0; // 目录还没有
    }
    entries.sort((a, b) => b.at - a.at); // 最近看过的在前
    let removed = 0;
    let total = 0;
    for (const e of entries) {
      total += e.size;
      if (now - e.at < this.ttlMs && total <= this.maxBytes) continue;
      try {
        unlinkSync(e.file);
        removed++;
      } catch {
        /* 下次再试 */
      }
    }
    return removed;
  }
}

function touch(file: string) {
  try {
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    /* 只影响清理顺序 */
  }
}
