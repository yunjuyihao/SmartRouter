import { FileOutlined } from '@ant-design/icons';
import { Image } from 'antd';
import { useEffect, useState } from 'react';
import type { UserAttachment } from '@shared/chat';

const cf = window.claudefans;

/**
 * 按服务器路径缓存的缩略图（data URL 或刚发出时的本地预览）；null 表示图片已经不在了。
 * 只留最近的几十张，切换对话、往回翻时不用反复向网关要；更早的被挤出后用到时再取。
 */
const MAX = 60;
const cache = new Map<string, Promise<string | null>>();
const settled = new Map<string, string | null>();

function keep(path: string, value: Promise<string | null>) {
  cache.delete(path);
  cache.set(path, value);
  while (cache.size > MAX) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest);
    settled.delete(oldest);
  }
}

/** 刚发出的图片：记下本地预览，消息换成对话记录里的同一张图时直接用，不闪也不必再取。 */
export function rememberThumb(path: string | undefined, src: string) {
  if (!path) return;
  settled.set(path, src);
  keep(path, Promise.resolve(src));
}

function loadThumb(path: string): Promise<string | null> {
  const hit = cache.get(path);
  if (hit) return hit;
  const p = cf.api.assetImage(path).then(
    (src) => {
      settled.set(path, src);
      return src;
    },
    () => {
      // 网络问题：这次先显示图标，下次显示这条消息时再试
      cache.delete(path);
      return null;
    },
  );
  keep(path, p);
  return p;
}

/** 用户消息里的一个附件：图片显示缩略图（点开看大图），图片已清理或取不到时退回文件图标。 */
export function AttachmentThumb({ attachment: a }: { attachment: UserAttachment }) {
  const [fetched, setFetched] = useState<string | null | undefined>(() => (a.path ? settled.get(a.path) : undefined));
  const [broken, setBroken] = useState<string[]>([]);
  const usable = (s?: string | null) => (s && !broken.includes(s) ? s : undefined);
  const image = a.kind === 'image';
  const src = image ? (usable(a.preview) ?? usable(fetched)) : undefined;
  const waiting = image && !usable(a.preview) && Boolean(a.path) && fetched === undefined;

  useEffect(() => {
    if (!waiting || !a.path) return;
    let alive = true;
    void loadThumb(a.path).then((s) => alive && setFetched(s));
    return () => {
      alive = false;
    };
  }, [waiting, a.path]);

  if (src) return <Image src={src} alt={a.name} title={a.name} onError={() => setBroken((b) => [...b, src])} />;
  if (waiting) return <span className="thumb-loading" title={a.name} />;
  return (
    <span className="attach-chip">
      <FileOutlined /> {a.name}
    </span>
  );
}
