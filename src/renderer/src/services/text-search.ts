import type { NormalizedRect } from '@shared/types'
import { countNormalizedMatches, normalizeSearchText } from '@shared/search-utils'
import { clientRectsToNormalized } from './pdf-utils'

export { countNormalizedMatches, normalizeSearchText }

interface CharAnchor {
  node: Text
  offset: number
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u2f00-\u2fdf]/

/**
 * Cross-span & cross-line PDF.js TextLayer matcher.
 * Handles kerning-split words, per-character PDF spans, CJK compatibility radicals (NFKC),
 * and multi-word phrases across separate spans/lines, returning 1 rect-group per logical match.
 */
export function findMatchesInTextLayer(
  textLayer: HTMLElement,
  containerRect: { left: number; top: number; width: number; height: number },
  query: string,
  maxMatches = 120
): NormalizedRect[][] {
  const normQuery = normalizeSearchText(query)
  if (!normQuery || containerRect.width <= 0 || containerRect.height <= 0) return []

  const chars: string[] = []
  const anchors: Array<CharAnchor | null> = []

  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT)
  let prevRect: DOMRect | null = null
  let lastCharWasSpace = true
  let lastNonSpaceChar = ''

  let current = walker.nextNode() as Text | null
  while (current) {
    const raw = current.nodeValue ?? ''
    if (raw.length > 0) {
      const parentEl = current.parentElement
      const curRect = parentEl ? parentEl.getBoundingClientRect() : null
      const firstVisible = raw.trim().normalize('NFKC')[0] ?? ''

      // Insert a synthetic space between separate spans only on real word/line boundaries
      if (!lastCharWasSpace && prevRect && curRect && curRect.width > 0 && curRect.height > 0) {
        const fontHeight = Math.max(prevRect.height, curRect.height, 8)
        const differentLine = Math.abs(curRect.top - prevRect.top) > Math.max(3, fontHeight * 0.45)
        const horizontalGap = curRect.left - prevRect.right
        const bothCjk = CJK_CHAR_RE.test(lastNonSpaceChar) && CJK_CHAR_RE.test(firstVisible)
        const gapThreshold = bothCjk ? fontHeight * 0.45 : Math.max(1.8, fontHeight * 0.18)

        // Rejoin hard-hyphenated English line wraps (e.g. "atten-\ntion" -> "attention")
        const isHardHyphenWrap =
          differentLine &&
          chars.length >= 2 &&
          chars[chars.length - 1] === '-' &&
          /[a-z]/.test(chars[chars.length - 2]) &&
          /[a-z]/i.test(firstVisible)

        if (isHardHyphenWrap) {
          chars.pop()
          anchors.pop()
          lastNonSpaceChar = chars[chars.length - 1] ?? ''
          lastCharWasSpace = false
        } else if ((differentLine && !bothCjk) || (!differentLine && horizontalGap > gapThreshold)) {
          chars.push(' ')
          anchors.push(null)
          lastCharWasSpace = true
        }
      }

      for (let i = 0; i < raw.length; i++) {
        const rawCh = raw[i]
        if (rawCh === '\u00ad') continue
        if (/\s/.test(rawCh)) {
          if (!lastCharWasSpace) {
            chars.push(' ')
            anchors.push({ node: current, offset: i })
            lastCharWasSpace = true
          }
          continue
        }

        const normalizedChunk = rawCh.normalize('NFKC').toLowerCase()
        for (const ch of normalizedChunk) {
          if (/\s/.test(ch)) {
            if (!lastCharWasSpace) {
              chars.push(' ')
              anchors.push({ node: current, offset: i })
              lastCharWasSpace = true
            }
            continue
          }
          // Remove redundant whitespace directly between two CJK characters
          if (
            lastCharWasSpace &&
            chars.length > 0 &&
            chars[chars.length - 1] === ' ' &&
            CJK_CHAR_RE.test(lastNonSpaceChar) &&
            CJK_CHAR_RE.test(ch)
          ) {
            chars.pop()
            anchors.pop()
          }
          chars.push(ch)
          anchors.push({ node: current, offset: i })
          lastCharWasSpace = false
          lastNonSpaceChar = ch
        }
      }

      if (curRect && curRect.width > 0 && curRect.height > 0) {
        prevRect = curRect
      }
    }
    current = walker.nextNode() as Text | null
  }

  const fullStr = chars.join('')
  if (!fullStr) return []

  const groups: NormalizedRect[][] = []
  let from = 0

  while (groups.length < maxMatches) {
    const startIdx = fullStr.indexOf(normQuery, from)
    if (startIdx === -1) break
    const endIdx = startIdx + normQuery.length - 1
    from = startIdx + normQuery.length

    let s = startIdx
    while (s <= endIdx && !anchors[s]) s++
    let e = endIdx
    while (e >= startIdx && !anchors[e]) e--

    const startAnchor = anchors[s]
    const endAnchor = anchors[e]
    if (!startAnchor || !endAnchor) continue

    try {
      const range = document.createRange()
      range.setStart(startAnchor.node, startAnchor.offset)
      range.setEnd(endAnchor.node, Math.min(endAnchor.node.length, endAnchor.offset + 1))
      const rects = clientRectsToNormalized(Array.from(range.getClientRects()), containerRect)
      if (rects.length > 0) {
        groups.push(rects)
      }
    } catch {
      // Skip invalid DOM range edge cases
    }
  }

  return groups
}
