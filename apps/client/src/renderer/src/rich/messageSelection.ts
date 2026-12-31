// 移植自 smarttree（src/renderer/src/utils/messageSelection.ts）
// Copy the rendered selection, not Selection.toString(): KaTeX contains both
// visual glyphs and an accessibility tree, neither of which is Markdown.
export interface MessageCopySource {
  markdown: string
  html?: string
}

const ignored = 'button, script, style, .code-copy-btn, .katex-html'
const elementOf = (node: Node | null): Element | null =>
  node instanceof Element ? node : node?.parentElement || null

export function visibleMessageText(text: string): string {
  if (!/^\s*<think>/i.test(text)) return text
  const end = /<\/think>\s*/i.exec(text)
  return end ? text.slice(end.index + end[0].length) : ''
}

function equationText(element: Element): string | null {
  if (!element.matches('.katex, .katex-display, .katex-error')) return null
  const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    ?? (element.matches('.katex-error') ? element.textContent : null)
  if (tex == null) return null
  const block = element.matches('.katex-display') || element.querySelector('math[display="block"]')
  return block ? '\n\n$$\n' + tex + '\n$$\n\n' : '$' + tex + '$'
}

function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map(run => run.length))
  return '`'.repeat(Math.max(3, longest + 1))
}

// Merge separators only at DOM-node boundaries, never inside code or LaTeX.
function joinMarkdown(left: string, right: string): string {
  const trailing = /\n+$/.exec(left)?.[0].length || 0
  const leading = /^\n+/.exec(right)?.[0].length || 0
  if (trailing && leading) {
    return left.slice(0, -trailing) + '\n'.repeat(Math.max(trailing, leading)) + right.slice(leading)
  }
  return left + right
}

function markdownBlock(content: string): string {
  const text = content.replace(/^\n+|\n+$/g, '')
  return text ? '\n\n' + text + '\n\n' : ''
}

const blockBoundary = 'p,div,section,h1,h2,h3,h4,h5,h6,pre,ul,ol,li,blockquote,table,thead,tbody,tfoot,tr,hr,br,.katex-display'

function markdownFor(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    let text = (node.textContent || '').replace(/\u00a0/g, ' ')
    // Renderer formatting whitespace between blocks is not another paragraph.
    if (/^[ \t\r\n\f]*$/.test(text) && /[\r\n]/.test(text)) {
      const previous = node.previousSibling
      const next = node.nextSibling
      const isBoundary = (sibling: Node | null) => sibling instanceof Element && sibling.matches(blockBoundary)
      if (!previous || !next || isBoundary(previous) || isBoundary(next)) return ''
    }
    if (node.previousSibling instanceof Element && node.previousSibling.matches('br')) {
      text = text.replace(/^[ \t]*\r?\n/, '')
    }
    return text.replace(/[ \t\r\n\f]+/g, ' ')
      .replace(/[\\`*_[\]<>$]/g, '\\$&')
      .replace(/(^|\n)([ \t]*)([#+>-]|\d+[.)])(?=\s)/g, '$1$2\\$3')
  }
  if (!(node instanceof Element)) return ''
  if (node.matches('button, script, style, .code-copy-btn')) return ''
  const equation = equationText(node)
  if (equation != null) return equation
  if (node.matches('.katex-html')) return ''
  const inner = () => Array.from(node.childNodes).map(markdownFor).reduce(joinMarkdown, '')
  const tag = node.tagName.toLowerCase()
  if (tag === 'pre') {
    const code = node.querySelector('code') || node
    const text = code.textContent || ''
    const language = /(?:^|\s)language-([\w+-]+)/.exec(code.className)?.[1] || ''
    const fence = fenceFor(text)
    return '\n\n' + fence + language + '\n' + text.replace(/\n$/, '') + '\n' + fence + '\n\n'
  }
  if (tag === 'code') {
    const text = node.textContent || ''
    const longest = Math.max(0, ...(text.match(/`+/g) || []).map(run => run.length))
    const fence = '`'.repeat(longest + 1)
    const padding = /^[` ]|[` ]$/.test(text) ? ' ' : ''
    return fence + padding + text + padding + fence
  }
  if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + inner().trim() + '\n\n'
  if (tag === 'strong' || tag === 'b') return '**' + inner() + '**'
  if (tag === 'em' || tag === 'i') return '*' + inner() + '*'
  if (tag === 's' || tag === 'del') return '~~' + inner() + '~~'
  if (tag === 'br') return '  \n'
  if (tag === 'hr') return '\n\n---\n\n'
  if (tag === 'a') {
    const href = node.getAttribute('href') || ''
    return href ? '[' + inner() + '](' + href.replace(/[()\s<>]/g, c => encodeURIComponent(c).replace(/\(/g, '%28').replace(/\)/g, '%29')) + ')' : inner()
  }
  if (tag === 'img') {
    const alt = (node.getAttribute('alt') || '').replace(/[\[\]]/g, '\\$&')
    const src = node.getAttribute('data-path') || node.getAttribute('src') || ''
    return src ? '![' + alt + '](<' + src.replace(/[<>\r\n]/g, '') + '>)' : alt
  }
  if (tag === 'ul' || tag === 'ol') {
    let index = Number(node.getAttribute('start') || 1)
    return '\n\n' + Array.from(node.children).filter(child => child.tagName === 'LI').map(li => {
      if (li.hasAttribute('value')) index = Number(li.getAttribute('value'))
      const prefix = tag === 'ol' ? String(index++) + '. ' : '- '
      const text = Array.from(li.childNodes).map(markdownFor).reduce(joinMarkdown, '').trim()
      return prefix + text.split('\n').join('\n' + ' '.repeat(prefix.length))
    }).join('\n') + '\n\n'
  }
  if (tag === 'blockquote') return '\n\n' + inner().trim().split('\n').map(line => '> ' + line).join('\n') + '\n\n'
  if (tag === 'table') {
    const rows = Array.from(node.querySelectorAll('tr')).filter(row => row.closest('table') === node)
      .map(row => Array.from(row.children).filter(cell => /^(TD|TH)$/.test(cell.tagName)).map(cell =>
        Array.from(cell.childNodes).map(markdownFor).reduce(joinMarkdown, '').trim().replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')))
    if (!rows.length) return ''
    const width = Math.max(...rows.map(row => row.length))
    const line = (row: string[]) => '| ' + Array.from({ length: width }, (_, i) => row[i] || '').join(' | ') + ' |'
    return '\n\n' + [line(rows[0]!), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n') + '\n\n'
  }
  if (['p', 'div', 'section'].includes(tag)) return markdownBlock(inner())
  return inner()
}

function selectedFragment(range: Range, root: HTMLElement): HTMLElement | null {
  const bounds = document.createRange()
  bounds.selectNodeContents(root)
  if (range.compareBoundaryPoints(Range.END_TO_START, bounds) >= 0 ||
      range.compareBoundaryPoints(Range.START_TO_END, bounds) <= 0) return null
  const clipped = range.cloneRange()
  if (clipped.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) clipped.setStart(bounds.startContainer, bounds.startOffset)
  if (clipped.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) clipped.setEnd(bounds.endContainer, bounds.endOffset)
  if (clipped.collapsed) return null

  // A rendered equation is atomic. Selecting a numerator must not copy a
  // broken fraction or the duplicated, invisible KaTeX accessibility text.
  const formulaAt = (node: Node) => {
    const el = elementOf(node)
    const formula = el?.closest('.katex-display') || el?.closest('.katex, .katex-error')
    return formula && root.contains(formula) ? formula : null
  }
  const firstFormula = formulaAt(clipped.startContainer)
  const lastFormula = formulaAt(clipped.endContainer)
  if (firstFormula) clipped.setStartBefore(firstFormula)
  if (lastFormula) clipped.setEndAfter(lastFormula)

  const holder = document.createElement('div')
  let fragment: Node = clipped.cloneContents()
  let ancestor = elementOf(clipped.commonAncestorContainer)
  // cloneContents omits shared ancestors. Keep emphasis, heading, list and
  // table context even when the selected range is entirely in one text node.
  while (ancestor && ancestor !== root && root.contains(ancestor)) {
    const wrapper = ancestor.cloneNode(false) as Element
    wrapper.appendChild(fragment)
    fragment = wrapper
    ancestor = ancestor.parentElement
  }
  holder.appendChild(fragment)
  // Keep the actual starting number when copying a suffix of a numbered list.
  const originalLists = Array.from(root.querySelectorAll('ol')).filter(list => clipped.intersectsNode(list))
  const clonedLists = Array.from(holder.querySelectorAll('ol'))
  originalLists.forEach((list, i) => {
    const children = Array.from(list.children).filter(child => child.tagName === 'LI')
    const first = children.findIndex(child => {
      if (!clipped.intersectsNode(child)) return false
      const test = document.createRange()
      test.selectNodeContents(child)
      return clipped.compareBoundaryPoints(Range.END_TO_START, test) < 0 && clipped.compareBoundaryPoints(Range.START_TO_END, test) > 0
    })
    if (first >= 0 && clonedLists[i]) {
      let number = Number(list.getAttribute('start') || 1)
      for (let j = 0; j <= first; j++) {
        if (children[j]!.hasAttribute('value')) number = Number(children[j]!.getAttribute('value'))
        if (j < first) number++
      }
      clonedLists[i].setAttribute('start', String(number))
    }
  })
  holder.querySelectorAll(ignored).forEach(el => el.remove())
  return holder
}

export function getMessageSelection(scope?: HTMLElement | null): MessageCopySource | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null
  if (elementOf(selection.anchorNode)?.closest('input, textarea, [contenteditable="true"]')) return null
  const range = selection.getRangeAt(0)
  const roots = Array.from(document.querySelectorAll<HTMLElement>('.msg-md[data-chat-copy="true"]'))
    .filter(root => range.intersectsNode(root))
  const fragments = roots.map(root => ({ root, part: selectedFragment(range, root) }))
    .filter((entry): entry is { root: HTMLElement; part: HTMLElement } => !!entry.part)
  // Ignore zero-width contact at a neighbouring message boundary.
  if (scope && !fragments.some(entry => scope.contains(entry.root))) return null
  const parts = fragments.map(entry => entry.part)
  const markdown = parts.map(part => Array.from(part.childNodes).map(markdownFor).reduce(joinMarkdown, '')
    .replace(/^\n+|\n+$/g, '')).filter(Boolean).join('\n\n')
  if (!markdown) return null
  return { markdown, html: parts.map(part => '<div>' + part.innerHTML + '</div>').join('') }
}
