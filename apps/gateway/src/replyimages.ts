/**
 * AI 回复里的图片：![说明](/服务器上的路径.png)。客户端按路径向网关要，网关读出来给它显示。
 *
 * AI 本来就能读这台服务器上的文件，这里仍然只放行图片，并且不给别的 Key 的项目、附件和临时文件。
 */
import { createHash } from 'node:crypto';
import { constants, readFileSync, readdirSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { UpstreamError } from './cloudcli.js';
import type { HistoryImages } from './historyimages.js';
import { encodeProjectDir } from './usage.js';

/** 单张图片上限：再大在差网络上也传不完 */
export const REPLY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export interface ReplyImageRequest {
  sessionId: string;
  /** AI 写的路径：绝对路径、~/、file:// 或相对项目目录 */
  path: string;
  /** 客户端已有的那一份的标记：没变就不再传一遍 */
  known?: string;
  project: string;
  /** 这把 Key 的项目 */
  owned: string[];
  /** 服务器上的全部项目 */
  all: string[];
  /** Antigravity 由网关启动，和网关用同一个 /tmp */
  agy: boolean;
  ownsUpload(path: string): boolean;
}
export type ReplyImage = { dataUrl: string; tag: string } | { same: true; tag: string };

const missing = (message = '图片已不在服务器上') => new UpstreamError(404, message, 'NOT_FOUND');
const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : dir + '/');

/** 看内容认图片格式（扩展名不可信）；不是图片返回 undefined。 */
export function imageType(data: Buffer): string | undefined {
  if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  const head = data.toString('latin1', 0, 12);
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
  // SVG 在 <img> 里显示时不会执行脚本、也不会加载外部内容
  if (/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE svg[^>]*>\s*)*<svg[\s>]/i.test(data.toString('utf8', 0, 4096))) return 'image/svg+xml';
  return undefined;
}

/** 把 AI 写的路径变成服务器上的绝对路径 */
export function serverPath(raw: string, project: string, home: string): string {
  let p = raw.trim();
  if (!p || p.length > 4096 || p.includes('\0')) throw missing();
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/(localhost)?/i, '').replace(/^\/(?=[A-Za-z]:[\\/])/, '');
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) throw new UpstreamError(404, '这张图片在电脑上，没有放到服务器上', 'LOCAL_FILE');
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  return posix.resolve('/', project, p);
}

/**
 * CloudCLI 服务看到的根目录。网关和 CloudCLI 两个服务都开了 PrivateTmp，/tmp 各是各的：
 * Claude、Codex 存在 /tmp 的截图，网关要从 CloudCLI 主进程的 /proc/<pid>/root 进去读（同一个系统用户，允许）。
 */
export class CloudRoot {
  private pid: string | undefined;
  constructor(private readonly proc = '/proc') {}

  private isMain(pid: string): boolean {
    try {
      if (!/cloudcli\.service\s*$/.test(readFileSync(`${this.proc}/${pid}/cgroup`, 'utf8'))) return false;
      const stat = readFileSync(`${this.proc}/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] === '1';
    } catch {
      return false;
    }
  }

  find(): string | undefined {
    if (!this.pid || !this.isMain(this.pid)) {
      try {
        this.pid = readdirSync(this.proc).find((n) => /^\d+$/.test(n) && this.isMain(n));
      } catch {
        this.pid = undefined;
      }
    }
    return this.pid && `${this.proc}/${this.pid}/root`;
  }
}

export class ReplyImages {
  private readonly home: string;
  private readonly root: string;
  private readonly cloudRoot: () => string | undefined;

  constructor(
    private readonly opts: {
      stateDir: string;
      workRoot: string;
      /** /tmp 里的图片看过一次就留一份：CloudCLI 一重启，它的 /tmp 就清空了 */
      copies: HistoryImages;
      /** 以下仅测试用 */
      home?: string;
      root?: string;
      cloudRoot?: () => string | undefined;
    },
  ) {
    this.home = opts.home ?? homedir();
    this.root = opts.root ?? '';
    const cloud = new CloudRoot();
    this.cloudRoot = opts.cloudRoot ?? (() => cloud.find());
  }

  async read(req: ReplyImageRequest): Promise<ReplyImage> {
    const path = serverPath(req.path, req.project, this.home);
    const temp = inside(path, '/tmp') || inside(path, '/var/tmp');
    if (!temp) {
      const real = await this.real(path);
      if (!(await this.allowed(real, path, req))) throw missing();
      return this.load(this.root + real, req.known);
    }
    // Claude Code 的临时目录按项目分开：/tmp/claude-<uid>/<项目>/…
    const project = /^\/(?:var\/)?tmp\/claude-\d+\/([^/]+)\//.exec(path)?.[1];
    if (project && !this.ownsEncoded(project, req)) throw missing();
    const copy = 'reply-' + createHash('sha256').update(`${req.sessionId}\n${path}`).digest('hex');
    try {
      const image = await this.load(((req.agy ? undefined : this.cloudRoot()) ?? this.root) + path, req.known);
      if ('dataUrl' in image) this.opts.copies.keep(copy, Buffer.from(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1), 'base64'));
      return image;
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.status !== 404) throw error;
      const data = this.opts.copies.recall(copy);
      const type = data && imageType(data);
      if (!data || !type) throw error;
      const tag = 'kept-' + data.length;
      return req.known === tag ? { same: true, tag } : { dataUrl: `data:${type};base64,${data.toString('base64')}`, tag };
    }
  }

  /** 解开符号链接后的路径（不带测试用的前缀） */
  private async real(path: string): Promise<string> {
    try {
      const real = await realpath(this.root + path);
      return this.root ? real.slice((await realpath(this.root)).length).replace(/\\/g, '/') : real;
    } catch {
      throw missing();
    }
  }

  private ownsEncoded(name: string, req: ReplyImageRequest): boolean {
    return req.owned.some((p) => name === encodeProjectDir(p) || name.startsWith(encodeProjectDir(p) + '-'));
  }

  private async allowed(real: string, path: string, req: ReplyImageRequest): Promise<boolean> {
    const { home } = this;
    const owned = [...req.owned, ...(await Promise.all(req.owned.map((p) => this.real(p).catch(() => p))))];
    if (inside(real, this.opts.stateDir)) return false;
    if (inside(real, `${home}/.cloudcli/assets`)) return req.ownsUpload(path) || req.ownsUpload(real);
    const transcripts = `${home}/.claude/projects/`;
    if (real.startsWith(transcripts)) return this.ownsEncoded(real.slice(transcripts.length).split('/')[0]!, req);
    // Codex 画的图统一放在这里，按对话 ID 分目录
    if (inside(real, `${home}/.codex/generated_images`)) return true;
    // 属于哪个项目看最里层的那个；网关给各 Key 建项目的目录里，不属于任何现有项目的也不给
    const project = [...req.all, ...owned].filter((p) => inside(real, p)).sort((a, b) => b.length - a.length)[0];
    if (project) return owned.includes(project);
    return !inside(real, this.opts.workRoot);
  }

  private async load(file: string, known?: string): Promise<ReplyImage> {
    // NOFOLLOW：上面已经解开过链接；NONBLOCK：碰到管道不会卡住
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => {
      throw missing();
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw missing();
      const tag = `${Math.trunc(info.mtimeMs)}-${info.size}`;
      if (known === tag) return { same: true, tag };
      if (info.size > REPLY_IMAGE_MAX_BYTES) throw new UpstreamError(413, '图片超过 10 MB，没有显示', 'TOO_LARGE');
      const data = await handle.readFile();
      const type = imageType(data);
      if (!type) throw missing('这个文件不是能显示的图片');
      return { dataUrl: `data:${type};base64,${data.toString('base64')}`, tag };
    } finally {
      await handle.close();
    }
  }
}
