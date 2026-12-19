// 移植自 smarttree（src/renderer/src/utils/copyAsWord.ts）
import markdownit from 'markdown-it'
import texmath from 'markdown-it-texmath'
import katex from 'katex'
import { mml2omml } from 'mathml2omml'
import { mathMLWithNaryArguments, requireNaryArguments } from './wordMath'
import { message } from 'antd'
import { getMessageSelection, visibleMessageText, type MessageCopySource } from './messageSelection'

const md = markdownit({ html: false, breaks: true, linkify: false })
md.use(texmath, {
  engine: katex,
  delimiters: ['dollars', 'brackets'],
  katexOptions: { output: 'mathml', throwOnError: false, trust: false },
})

const mathNamespace = 'http://www.w3.org/1998/Math/MathML'
const officeMathNamespace = 'http://schemas.microsoft.com/office/2004/12/omml'
const xmlMathNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const bodyStyle = "font-family:Calibri,'Microsoft YaHei',sans-serif;font-size:11pt;line-height:1.5;color:#222;text-align:left;"
const styles: Record<string, string> = {
  p: 'margin:0 0 8pt;text-indent:0;line-height:1.5;',
  h1: 'font-size:20pt;font-weight:bold;margin:16pt 0 10pt;page-break-after:avoid;',
  h2: 'font-size:16pt;font-weight:bold;margin:14pt 0 8pt;page-break-after:avoid;',
  h3: 'font-size:13pt;font-weight:bold;margin:12pt 0 6pt;page-break-after:avoid;',
  h4: 'font-size:12pt;font-weight:bold;margin:10pt 0 6pt;page-break-after:avoid;',
  h5: 'font-size:11pt;font-weight:bold;margin:8pt 0 5pt;page-break-after:avoid;',
  h6: 'font-size:11pt;font-weight:bold;margin:8pt 0 5pt;page-break-after:avoid;',
  ul: 'margin:0 0 8pt;padding-left:24pt;',
  ol: 'margin:0 0 8pt;padding-left:24pt;',
  li: 'margin:0 0 4pt;text-indent:0;',
  pre: "font-family:Consolas,'Microsoft YaHei',monospace;font-size:9.5pt;white-space:pre-wrap;line-height:1.3;background:#f5f5f5;border:1px solid #ddd;padding:8pt;margin:6pt 0 10pt;text-indent:0;",
  code: "font-family:Consolas,'Microsoft YaHei',monospace;font-size:9.5pt;",
  table: 'border-collapse:collapse;margin:8pt 0 12pt;',
  td: 'border:1px solid #b8b8b8;padding:5pt 8pt;vertical-align:top;text-indent:0;',
  th: 'border:1px solid #b8b8b8;padding:5pt 8pt;background:#f0f2f5;font-weight:bold;vertical-align:top;text-indent:0;',
  blockquote: 'border-left:3pt solid #ccc;margin:8pt 0;padding-left:12pt;color:#555;text-indent:0;',
  a: 'color:#1756a9;text-decoration:underline;',
}

function escapeHTML(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Preserve code verbatim when normalizing multiline bracket equations.
function preprocess(text: string): string {
  return visibleMessageText(text).split(/(`{3,}[\s\S]*?`{3,}|~{3,}[\s\S]*?~{3,}|`+[^\n]*?`+)/g)
    .map((part, index) => index % 2 ? part : part.replace(/\\\[([\s\S]*?)\\\]/g,
      (_match, inner: string) => '$$' + inner.replace(/\n/g, ' ') + '$$'))
    .join('')
}

function makeWordHTML(source: MessageCopySource, format: string): { html: string; fallbacks: number } {
  // Parse into a detached document only; never insert exported HTML into the UI.
  const doc = new DOMParser().parseFromString(source.html ?? md.render(preprocess(source.markdown)), 'text/html')
  doc.querySelectorAll('button,script,style,iframe,object,embed,form,input,textarea,.code-copy-btn').forEach(el => el.remove())
  // The toolbar wrapper adds no document content; keep the native pre block.
  doc.querySelectorAll('.code-block-wrapper').forEach(el => {
    el.replaceWith(...Array.from(el.childNodes))
  })
  const mathParts: string[] = []
  let fallbacks = 0

  doc.querySelectorAll('.katex, .katex-error').forEach(element => {
    if (!doc.body.contains(element)) return
    const displayWrapper = element.closest('.katex-display')
    const target = displayWrapper || element
    const math = element.querySelector('math')?.cloneNode(true) as Element | undefined
    const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent || element.textContent || ''
    const display = !!displayWrapper || math?.getAttribute('display') === 'block'
    const latex = display ? '$$\n' + tex + '\n$$' : '$' + tex + '$'
    let markup: string

    if (format === 'wps' || !math) {
      markup = '<span style="font-family:Cambria Math,serif;white-space:pre-wrap;">' + escapeHTML(latex) + '</span>'
      if (!math && format !== 'wps') fallbacks++
    } else {
      math.querySelectorAll('annotation,annotation-xml').forEach(el => el.remove())
      math.setAttribute('xmlns', mathNamespace)
      math.setAttribute('display', display ? 'block' : 'inline')
      const mathML = new XMLSerializer().serializeToString(math)
      if (format === 'office365') {
        markup = mathML
      } else {
        try {
          let omml = mml2omml(mathMLWithNaryArguments(math))
          const parsed = new DOMParser().parseFromString(omml, 'application/xml')
          if (parsed.querySelector('parsererror') || !['oMath', 'oMathPara'].includes(parsed.documentElement.localName)) {
            throw new Error('Invalid Office equation')
          }
          requireNaryArguments(parsed)
          // Office clipboard HTML uses HTML runs inside m:r, rather than
          // DOCX-only m:t runs. Preserve the equation tree and run properties,
          // but express its text/font styling as HTML (Microsoft RichEdit format).
          for (const textNode of Array.from(parsed.getElementsByTagNameNS(xmlMathNamespace, 't'))) {
            const run = textNode.parentElement
            const properties = run ? Array.from(run.children).find(child =>
              child.namespaceURI === xmlMathNamespace && child.localName === 'rPr') : undefined
            const styleNode = properties?.getElementsByTagNameNS(xmlMathNamespace, 'sty')[0]
            const runStyle = styleNode?.getAttributeNS(xmlMathNamespace, 'val') || 'i'
            const normal = !!properties?.getElementsByTagNameNS(xmlMathNamespace, 'nor').length
            const span = parsed.createElementNS('http://www.w3.org/1999/xhtml', 'span')
            span.setAttribute('style', 'font-family:Cambria Math;font-size:11pt;' +
              'font-style:' + (!normal && ['i', 'bi'].includes(runStyle) ? 'italic' : 'normal') + ';' +
              'font-weight:' + (['b', 'bi'].includes(runStyle) ? 'bold' : 'normal') + ';')
            span.textContent = textNode.textContent
            textNode.replaceWith(span)
          }
          // Office HTML uses its clipboard namespace, not the DOCX namespace.
          omml = new XMLSerializer().serializeToString(parsed.documentElement)
            .replaceAll(xmlMathNamespace, officeMathNamespace)
          if (display && parsed.documentElement.localName !== 'oMathPara') {
            omml = '<m:oMathPara><m:oMathParaPr><m:jc m:val="center"/></m:oMathParaPr>' + omml + '</m:oMathPara>'
          }
          // Native clipboard writing preserves Office conditional comments.
          // Other rich-text editors receive standard MathML instead of duplicate equations.
          markup = '<!--[if gte mso 12]>' + omml + '<![endif]--><!--[if !mso]><!-->' + mathML + '<!--<![endif]-->'
        } catch {
          markup = mathML
          fallbacks++
        }
      }
    }
    if (display) markup = '<div style="text-align:center;margin:10pt 0;font-family:Cambria Math,serif;">' + markup + '</div>'
    const index = mathParts.push(markup) - 1
    target.replaceWith(doc.createComment('SMARTTREE_EQUATION_' + index))
  })

  // Only carry semantic message content. UI classes, syntax-highlight colors,
  // executable attributes, external image loads and hidden KaTeX trees are excluded.
  doc.querySelectorAll('.katex-html').forEach(el => el.remove())
  const allowed = new Set('p div span h1 h2 h3 h4 h5 h6 strong b em i u s del sub sup br hr pre code ul ol li table thead tbody tfoot tr th td blockquote a'.split(' '))
  for (const original of Array.from(doc.body.querySelectorAll('*'))) {
    if (!doc.body.contains(original)) continue
    let element = original as HTMLElement
    let tag = element.tagName.toLowerCase()
    if (tag === 'img') {
      element.replaceWith(doc.createTextNode(element.getAttribute('alt') || ''))
      continue
    }
    if (tag === 'section') {
      const div = doc.createElement('div')
      div.append(...Array.from(element.childNodes))
      element.replaceWith(div)
      element = div
      tag = 'div'
    }
    if (!allowed.has(tag)) {
      element.replaceWith(...Array.from(element.childNodes))
      continue
    }
    const align = element.style.textAlign
    for (const attr of Array.from(element.attributes)) {
      const safeLink = tag === 'a' && attr.name === 'href' && /^(https?:|mailto:|#)/i.test(attr.value)
      const safeNumber = ['colspan', 'rowspan', 'start', 'value'].includes(attr.name) && /^-?\d{1,6}$/.test(attr.value)
      if (!safeLink && !safeNumber) element.removeAttribute(attr.name)
    }
    let style = styles[tag] || ''
    if (['left', 'center', 'right'].includes(align) && ['td', 'th'].includes(tag)) style += 'text-align:' + align + ';'
    if (tag === 'p' && element.closest('li,td,th')) style = 'margin:0 0 4pt;text-indent:0;'
    if (style) element.setAttribute('style', style)
    if (tag === 'table') {
      element.setAttribute('cellspacing', '0')
      element.setAttribute('cellpadding', '0')
    }
  }
  let fragment = doc.body.innerHTML
  mathParts.forEach((part, index) => { fragment = fragment.replace('<!--SMARTTREE_EQUATION_' + index + '-->', () => part) })
  return {
    html: '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:m="' + officeMathNamespace +
      '" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><head><meta charset="utf-8"></head><body>' +
      '<div style="' + bodyStyle + '">' + fragment + '</div></body></html>',
    fallbacks,
  }
}

// A single clipboard transaction supplies Markdown to plain text fields and
// styled HTML/equations to Word. No browser ClipboardItem sanitization of OMML.
export async function copyAsWord(content: string | MessageCopySource): Promise<{ fallbacks: number }> {
  const source = typeof content === 'string' ? { markdown: visibleMessageText(content) } : content
  // smarttree 可选 Office 365 / WPS；这里固定为 Office 2016+ 格式（Word 原生公式）
  const format = 'office2016'
  const result = makeWordHTML(source, format)
  await window.claudefans.app.writeRichClipboard({ text: source.markdown, html: result.html })
  return { fallbacks: result.fallbacks }
}

export function installChatCopyHandler(): () => void {
  const listener = (event: ClipboardEvent) => {
    if (event.defaultPrevented) return
    const active = document.activeElement as HTMLElement | null
    if (active?.matches('input,textarea') || active?.isContentEditable) return
    const source = getMessageSelection()
    if (!source) return
    // Capture before any asynchronous work; menu focus or streaming must not
    // change which text is copied. Other parts of the app keep native copying.
    event.preventDefault()
    void copyAsWord(source).then(({ fallbacks }) => {
      if (fallbacks) message.warning('部分公式使用兼容格式；Markdown 原文已保留')
    }).catch(() => { message.error('复制失败，请重试或使用右键复制') })
  }
  document.addEventListener('copy', listener)
  return () => document.removeEventListener('copy', listener)
}
