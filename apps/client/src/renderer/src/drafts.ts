// 每个对话各自没发出去的输入框内容：切换对话、项目、Key 再回来都还在。
// 文字还会记在本机，关掉软件（或手机系统在后台清掉应用）后也不丢；附件只在软件开着时保留。
import { useCallback, useSyncExternalStore } from 'react';
import type { Attachment } from '@shared/types';

export type PendingFile = Attachment & { preview?: string };
export interface Draft {
  text: string;
  files: PendingFile[];
  /** 正在上传的附件数：上传到一半切走，传完了照样加到原来的对话里 */
  uploading: number;
}

const KEY = 'claudefans.drafts.v1';
/** 本机最多记多少个对话的草稿（先丢最久没动的） */
const MAX = 50;
const EMPTY: Draft = { text: '', files: [], uploading: 0 };

const drafts = new Map<string, Draft>(read());
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function read(): Array<[string, Draft]> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return (Array.isArray(saved) ? saved : []).filter((x) => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string').map(([id, text]) => [id, { ...EMPTY, text }]);
  } catch {
    return [];
  }
}

export function saveDrafts() {
  clearTimeout(timer);
  timer = undefined;
  try {
    localStorage.setItem(KEY, JSON.stringify([...drafts].filter(([, d]) => d.text.trim()).slice(-MAX).map(([id, d]) => [id, d.text])));
  } catch {
    /* 存不下（或本机存储不可用）：只在软件开着时保留 */
  }
}

export const getDraft = (session: string): Draft => drafts.get(session) ?? EMPTY;

export function updateDraft(session: string, change: (d: Draft) => Partial<Draft>) {
  const before = getDraft(session);
  const next = { ...before, ...change(before) };
  drafts.delete(session);
  if (next.text || next.files.length || next.uploading > 0) drafts.set(session, next);
  if (next.text !== before.text) timer ??= setTimeout(saveDrafts, 500);
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** 用法和 useState 一样，只是内容跟着对话走 */
export function useDraft(session: string) {
  const draft = useSyncExternalStore(subscribe, () => getDraft(session));
  const setText = useCallback((v: string | ((t: string) => string)) => updateDraft(session, (d) => ({ text: typeof v === 'string' ? v : v(d.text) })), [session]);
  const setFiles = useCallback((v: PendingFile[] | ((f: PendingFile[]) => PendingFile[])) => updateDraft(session, (d) => ({ files: Array.isArray(v) ? v : v(d.files) })), [session]);
  const setUploading = useCallback((v: (n: number) => number) => updateDraft(session, (d) => ({ uploading: Math.max(0, v(d.uploading)) })), [session]);
  return { ...draft, setText, setFiles, setUploading };
}

// 关窗口、手机切到后台前立刻存一次，不等上面的半秒
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('pagehide', () => timer && saveDrafts());
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && timer && saveDrafts());
}
