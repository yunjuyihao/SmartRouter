// AI 回复里用服务器路径写的图片（![说明](/home/…/图.png)）：按路径向网关要来显示，点开看大图。
import { createContext } from 'react';
import type { ReplyImage } from '@shared/types';

/** 这些消息属于哪个对话：图片按对话向网关要 */
export const ReplyImageSession = createContext<string | null>(null);

/** 网址、data: 之类照原样；其余（/、~/、相对路径、C:\）都当作文件路径 */
export const isServerPath = (src: string) => Boolean(src) && !src.startsWith('//') && !src.startsWith('#') && !/^(?![A-Za-z]:)[A-Za-z][\w+.-]*:/.test(src);

/** markdown-it 把中文、空格转成了 %XX，AI 自己也可能这样写：还原成真正的路径 */
export function decodePath(src: string): string {
  try {
    return decodeURIComponent(src);
  } catch {
    return src;
  }
}

/** Markdown 的图片地址里不能直接有空格，也不认 file://：AI 直接写的文件路径用 <> 包起来 */
export function quoteImagePaths(text: string): string {
  return text.replace(/!\[([^\]\n]*)\]\(\s*<?((?:file:\/\/|~?\/(?!\/)|\.{1,2}\/|[A-Za-z]:[\\/])(?:(?!\]\()[^\n<>])*?\.(?:png|jpe?g|gif|webp|svg))>?\s*\)/gi, (_, alt: string, path: string) => {
    const plain = path.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^\/(?=[A-Za-z]:[\\/])/, '');
    return `![${alt}](<${/^[A-Za-z]:/.test(plain) ? plain.replace(/\\/g, '/') : plain}>)`;
  });
}

interface Loaded {
  src: string;
  tag: string;
  at: number;
}
/** 看过的图片留在内存里（按总大小封顶），切换对话、往回翻时不用再传 */
const MAX_CHARS = 60_000_000;
const loaded = new Map<string, Loaded>();
const loading = new Map<string, Promise<Loaded | { missing: string }>>();
let chars = 0;

function keep(key: string, value: Loaded) {
  chars += value.src.length - (loaded.get(key)?.src.length ?? 0);
  loaded.delete(key);
  loaded.set(key, value);
  for (const [k, v] of loaded) {
    if (chars <= MAX_CHARS || k === key) break;
    loaded.delete(k);
    chars -= v.src.length;
  }
}

/** 同一路径的图片可能被 AI 重新生成过：手里那份超过这么久就问一下变了没有（没变不会重传） */
const FRESH_MS = 20_000;

function load(session: string, path: string): Promise<Loaded | { missing: string }> {
  const key = `${session}\n${path}`;
  const have = loaded.get(key);
  if (have && Date.now() - have.at < FRESH_MS) return Promise.resolve(have);
  const waiting = loading.get(key);
  if (waiting) return waiting;
  const p = window.claudefans.api
    .replyImage(session, path, have?.tag)
    .then((r: ReplyImage) => {
      if ('missing' in r) return r;
      const now: Loaded = 'same' in r ? { ...have!, at: Date.now() } : { src: r.dataUrl, tag: r.tag, at: Date.now() };
      keep(key, now);
      return now;
    })
    .finally(() => loading.delete(key));
  loading.set(key, p);
  return p;
}

/** 给一条消息里的图片填上内容；快滚动到时才去取。返回清理函数。 */
export function showReplyImages(container: HTMLElement, session: string): (() => void) | undefined {
  const images = [...container.querySelectorAll<HTMLImageElement>('img.reply-image')];
  if (!images.length) return undefined;
  let alive = true;
  const fill = async (img: HTMLImageElement) => {
    const path = img.dataset.path!;
    try {
      const r = await load(session, path);
      if (!alive) return;
      if ('src' in r) {
        if (img.getAttribute('src') !== r.src) img.src = r.src;
      } else if (!img.getAttribute('src')) fail(img, path, r.missing, false);
    } catch {
      if (alive && !img.getAttribute('src')) fail(img, path, '没有加载出来，点这里重试', true);
    }
  };
  /** 显示不了：换成写着文件名和原因的一行，完整路径在悬停提示里 */
  const fail = (img: HTMLImageElement, path: string, reason: string, retry: boolean) => {
    const note = document.createElement(retry ? 'button' : 'span');
    note.className = 'reply-image-note';
    note.title = path;
    note.textContent = `${img.alt || path.split('/').pop() || '图片'}（${reason}）`;
    if (retry) {
      note.addEventListener('click', () => {
        note.replaceWith(img);
        void fill(img);
      });
    }
    img.replaceWith(note);
  };
  const seen = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        seen.unobserve(e.target);
        void fill(e.target as HTMLImageElement);
      }
    },
    { root: container.closest('.chat-scroll'), rootMargin: '800px 0px' },
  );
  for (const img of images) {
    // 看过的立刻显示，不闪；是否有更新随后再问
    const have = loaded.get(`${session}\n${img.dataset.path}`);
    if (have) img.src = have.src;
    img.addEventListener('error', () => fail(img, img.dataset.path!, '图片打不开', false), { once: true });
    seen.observe(img);
  }
  return () => {
    alive = false;
    seen.disconnect();
  };
}
