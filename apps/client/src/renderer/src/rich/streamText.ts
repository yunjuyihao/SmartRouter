// 移植自 smarttree（src/renderer/src/utils/streamText.ts）
/**
 * Split text that is still arriving into a completed prefix and the block being written.
 * Re-parsing the whole reply on every reveal tick costs 30–60 ms for a long answer and
 * makes every click stutter, so only the short tail is re-rendered while streaming.
 */
export function splitStreamText(text: string): { stable: string; tail: string; fence: boolean } {
  // An unclosed leading think block renders as nothing, exactly like MessageContent.
  if (/^\s*<think>/i.test(text) && !/<\/think>/i.test(text)) return { stable: '', tail: '', fence: false }

  let insideFence = false
  let fenceStart = -1
  let boundary = 0
  let offset = 0
  for (const line of text.split('\n')) {
    const start = offset
    const end = start + line.length
    if (/^\s{0,3}(```|~~~)/.test(line)) {
      if (insideFence) { insideFence = false; fenceStart = -1 }
      else { insideFence = true; fenceStart = start }
    }
    // Paragraph breaks outside a code fence are safe to hand over to the markdown renderer.
    if (!insideFence && line.trim() === '') boundary = Math.min(text.length, end + 1)
    offset = end + 1
  }

  if (insideFence && fenceStart >= 0) {
    const bodyStart = text.indexOf('\n', fenceStart)
    return { stable: text.slice(0, fenceStart), tail: bodyStart < 0 ? '' : text.slice(bodyStart + 1), fence: true }
  }
  return { stable: text.slice(0, boundary), tail: text.slice(boundary), fence: false }
}
