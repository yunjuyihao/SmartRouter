// 移植自 smarttree（src/renderer/src/utils/wordMath.ts）
// mathml2omml only assigns an n-ary operand when the operator's NEXT
// sibling is an mrow. KaTeX commonly emits msubsup + mspace + msup instead,
// leaving an empty m:e (the dotted placeholder in Word) ahead of the integrand.
const mathNS = 'http://www.w3.org/1998/Math/MathML'
const ommlNS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const scriptTags = new Set(['msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover'])
const rowTags = new Set(['math', 'mrow', 'mstyle', 'mpadded', 'semantics', 'mtd', 'msqrt', 'mphantom'])
const narySymbol = /^[\u220f-\u2211\u2229-\u2233\u22c0-\u22c3]$/u
const opens: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
const closes = new Set(Object.values(opens))
const productOperators = new Set(['\u2061', '\u2062', '\u2064', '*', '×', '·', '⋅', '/', '÷'])

function isNaryScript(element: Element): boolean {
  if (!scriptTags.has(element.localName) ||
      element.getAttribute('accent') === 'true' || element.getAttribute('accentunder') === 'true') return false
  let base = element.firstElementChild
  while (base && ['mrow', 'mstyle', 'mpadded'].includes(base.localName) && base.children.length === 1) {
    base = base.firstElementChild
  }
  return !!base && base.localName === 'mo' && narySymbol.test((base.textContent || '').trim())
}

function isSpace(element: Element): boolean {
  return element.localName === 'mspace' ||
    (element.localName === 'mtext' && !(element.textContent || '').trim())
}

export function mathMLWithNaryArguments(math: Element): string {
  const clone = math.cloneNode(true) as Element
  const visit = (parent: Element): void => {
    // Never trim token text. Remove only XML layout whitespace in containers,
    // so the converter sees the actual preceding sibling, not a whitespace node.
    if (!['mi', 'mo', 'mn', 'mtext', 'ms'].includes(parent.localName)) {
      for (const child of Array.from(parent.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE && !(child.textContent || '').trim()) child.remove()
      }
    }
    Array.from(parent.children).forEach(visit)
    if (!rowTags.has(parent.localName)) return
    // Inner/right-hand operators bind first: nested integrals remain nested.
    for (const operator of Array.from(parent.children).reverse()) {
      if (!isNaryScript(operator)) continue
      const first = operator.nextElementSibling
      if (!first || first.localName === 'mrow') continue // already explicitly grouped
      const operands: Element[] = []
      const fences: string[] = []
      let hasOperand = false
      for (let next: Element | null = first; next; next = next.nextElementSibling) {
        const tag = next.localName
        const value = (next.textContent || '').trim()
        if (tag === 'mo') {
          if (opens[value]) fences.push(opens[value])
          else if (closes.has(value)) {
            if (fences[fences.length - 1] !== value) break
            fences.pop()
          } else if (!fences.length && !productOperators.has(value) && !narySymbol.test(value)) {
            // Do not pull an equality, comma or following additive term into
            // the operand. Explicit parenthesized expressions remain intact.
            break
          }
        }
        operands.push(next)
        if (!isSpace(next) && tag !== 'mo') {
          const explicitFirstGroup = !hasOperand && tag === 'mrow'
          hasOperand = true
          if (explicitFirstGroup) break
        }
      }
      if (!hasOperand || fences.length) continue
      // Leave trailing inter-term spacing at its original level.
      while (operands.length && isSpace(operands[operands.length - 1]!)) operands.pop()
      if (!operands.length) continue
      const row = clone.ownerDocument.createElementNS(mathNS, 'mrow')
      parent.insertBefore(row, first)
      operands.forEach(operand => row.appendChild(operand))
    }
  }
  visit(clone)
  return new XMLSerializer().serializeToString(clone)
}

export function requireNaryArguments(document: Document): void {
  for (const nary of Array.from(document.getElementsByTagNameNS(ommlNS, 'nary'))) {
    const body = Array.from(nary.children).find(child => child.namespaceURI === ommlNS && child.localName === 'e')
    const hasText = body && Array.from(body.getElementsByTagNameNS(ommlNS, 't'))
      .some(run => (run.textContent || '').replace(/[\s\u200b\u2060-\u2064]/gu, '').length > 0)
    if (!hasText) {
      // Use the existing compatibility fallback instead of reporting a broken
      // native formula as successfully converted. Do not invent an operand.
      throw new Error('Office n-ary argument is empty')
    }
  }
}
