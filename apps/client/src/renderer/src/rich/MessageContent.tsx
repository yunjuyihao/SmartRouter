// 移植自 smarttree（src/renderer/src/components/MessageContent.tsx、StreamingMarkdown.tsx）：
// markdown-it + highlight.js 代码高亮 + KaTeX 公式，代码块带"复制"按钮，渲染结果按内容缓存。
import hljs from 'highlight.js';
import katex from 'katex';
import markdownit from 'markdown-it';
import texmath from 'markdown-it-texmath';
import { Image } from 'antd';
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ReplyImageSession, decodePath, isServerPath, quoteImagePaths, showReplyImages } from './replyImages';
import { splitStreamText } from './streamText';

// html:false —— 模型输出里的 HTML 一律按文本显示，不会被执行。
const md = markdownit({
  html: false,
  breaks: true,
  linkify: false,
  highlight(str, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return hljs.highlight(str, { language: lang }).value;
      } catch {
        /* 高亮失败按普通文本显示 */
      }
    }
    // 不做语言猜测：highlightAuto 会遍历所有语言逐个打分，单次可达上百毫秒
    return '';
  },
});

md.use(texmath, {
  engine: katex,
  delimiters: ['dollars', 'brackets'],
  katexOptions: { throwOnError: false },
});

// 链接一律在系统浏览器中打开（主进程只放行 https）
const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx]!.attrSet('target', '_blank');
  tokens[idx]!.attrSet('rel', 'noreferrer');
  return defaultLink(tokens, idx, options, env, self);
};

// AI 用服务器路径写的图片：先留个位置，显示时再向网关要（见 replyImages.ts）
const defaultImage = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const src = tokens[idx]!.attrGet('src') ?? '';
  if (!isServerPath(src)) return defaultImage(tokens, idx, options, env, self);
  const alt = md.utils.escapeHtml(self.renderInlineAsText(tokens[idx]!.children ?? [], options, env));
  return `<img class="reply-image" data-path="${md.utils.escapeHtml(decodePath(src))}" alt="${alt}">`;
};

// 预处理：将 \[...\] 内的换行合并为单行，防止 breaks:true 插入 <br> 破坏解析
function preprocess(content: string): string {
  let result = content;
  // 第一步：保护代码块（避免被后续处理误伤）
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];
  result = result.replace(/```[\s\S]*?```/g, (match) => {
    codeBlocks.push(match);
    return `___CODEBLOCK${codeBlocks.length - 1}___`;
  });
  result = result.replace(/`[^`\n]+`/g, (match) => {
    inlineCodes.push(match);
    return `___INLINE${inlineCodes.length - 1}___`;
  });
  // 第二步：把 \[...\] 替换成 $$...$$（避免 markdown 转义）
  result = result.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner: string) => '$$' + inner.replace(/\n/g, ' ') + '$$');
  result = quoteImagePaths(result);
  // 第三步：还原代码块
  result = result.replace(/___CODEBLOCK(\d+)___/g, (_, i: string) => codeBlocks[parseInt(i)] ?? '');
  result = result.replace(/___INLINE(\d+)___/g, (_, i: string) => inlineCodes[parseInt(i)] ?? '');
  return result;
}

// 模块级渲染缓存：流式回复每次增长都会产生新文本，按总字符数封顶
const htmlCache = new Map<string, string>();
const MAX_CACHE = 2000;
const MAX_CACHE_CHARS = 4_000_000;
const MAX_ENTRY_CHARS = 400_000;
let cacheChars = 0;

function remember(content: string, html: string): void {
  if (content.length > MAX_ENTRY_CHARS || htmlCache.has(content)) return;
  htmlCache.set(content, html);
  cacheChars += content.length + html.length;
  while (htmlCache.size > MAX_CACHE || cacheChars > MAX_CACHE_CHARS) {
    const first = htmlCache.keys().next().value;
    if (first === undefined) break;
    const oldest = htmlCache.get(first) ?? '';
    htmlCache.delete(first);
    cacheChars -= first.length + oldest.length;
  }
}

export function renderRich(content: string): string {
  const cached = htmlCache.get(content);
  if (cached) return cached;
  const rendered = md
    .render(preprocess(content))
    .replace(/<pre>(<code(?: class="[^"]*")?>)/g, (_m, codeTag: string) => '<div class="code-block-wrapper"><button type="button" class="code-copy-btn">复制</button><pre>' + codeTag)
    .replace(/<\/pre>/g, '</pre></div>');
  remember(content, rendered);
  return rendered;
}

function MessageContentImpl({ content, copyable = false, className }: { content: string; copyable?: boolean; className?: string }) {
  const html = renderRich(content);
  const ref = useRef<HTMLDivElement>(null);
  const session = useContext(ReplyImageSession);
  /** 点开看大图 */
  const [zoom, setZoom] = useState<string>();
  useLayoutEffect(() => (ref.current && session ? showReplyImages(ref.current, session) : undefined), [html, session]);
  const onClick = useCallback((e: React.MouseEvent) => {
    if (!(e.target instanceof Element) || e.button !== 0) return;
    if (e.target instanceof HTMLImageElement && e.target.classList.contains('reply-image') && e.target.src) return setZoom(e.target.src);
    const button = e.target.closest<HTMLButtonElement>('.code-copy-btn');
    if (!button) return;
    const code = button.closest('.code-block-wrapper')?.querySelector('pre code') ?? button.closest('.code-block-wrapper')?.querySelector('pre');
    if (!code) return;
    void navigator.clipboard.writeText(code.textContent ?? '').then(() => {
      button.textContent = '已复制';
      setTimeout(() => {
        if (button.isConnected) button.textContent = '复制';
      }, 1500);
    });
  }, []);
  const body = <div className={`msg-md${className ? ' ' + className : ''}`} data-chat-copy={copyable ? 'true' : undefined} ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
  if (!zoom) return body;
  return (
    <>
      {body}
      <Image.PreviewGroup items={[zoom]} preview={{ open: true, onOpenChange: (open) => !open && setZoom(undefined) }} />
    </>
  );
}

export const MessageContent = memo(MessageContentImpl);

const TAIL_MARKDOWN_LIMIT = 2000;

/** 流式回复：已完成的段落只渲染一次，只有最后一段随输出更新。 */
function StreamingMarkdownImpl({ text }: { text: string }) {
  const { stable, tail, fence } = useMemo(() => splitStreamText(text), [text]);
  return (
    <>
      {stable && <MessageContent content={stable} />}
      {tail &&
        (fence ? (
          <div className="msg-md">
            <pre className="stream-tail-code">{tail}</pre>
          </div>
        ) : tail.length <= TAIL_MARKDOWN_LIMIT ? (
          <MessageContent content={tail} />
        ) : (
          <div className="stream-tail">{tail}</div>
        ))}
    </>
  );
}

export const StreamingMarkdown = memo(StreamingMarkdownImpl);
