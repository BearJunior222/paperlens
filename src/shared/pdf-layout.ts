export interface RawTextItem {
  str: string
  x: number
  y: number
  width: number
  height: number
}

export interface OrderedTextBlock {
  text: string
  yRatio: number
}

export interface SimpleRect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Merges per-character / per-word client rects from PDF.js TextLayer into clean,
 * continuous line-level highlight bars while preserving multi-column separation.
 */
export function mergeLineRects<T extends SimpleRect>(rects: T[]): SimpleRect[] {
  if (rects.length <= 1) return rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }))

  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x)
  const lines: Array<{ yMid: number; hAvg: number; items: SimpleRect[] }> = []

  for (const r of sorted) {
    const rMid = r.y + r.h / 2
    let matchedLine = lines.find((line) => {
      const tol = Math.max(line.hAvg, r.h) * 0.65
      return Math.abs(line.yMid - rMid) <= tol
    })
    if (!matchedLine) {
      matchedLine = { yMid: rMid, hAvg: r.h, items: [] }
      lines.push(matchedLine)
    }
    matchedLine.items.push({ x: r.x, y: r.y, w: r.w, h: r.h })
    const n = matchedLine.items.length
    matchedLine.yMid = (matchedLine.yMid * (n - 1) + rMid) / n
    matchedLine.hAvg = (matchedLine.hAvg * (n - 1) + r.h) / n
  }

  const merged: SimpleRect[] = []
  const maxHorizontalGap = 0.03 // Merge normal word spaces, keep 2-column gaps separate

  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x)
    let cur = { ...line.items[0] }
    for (let i = 1; i < line.items.length; i++) {
      const next = line.items[i]
      const curRight = cur.x + cur.w
      if (next.x <= curRight + maxHorizontalGap) {
        const newRight = Math.max(curRight, next.x + next.w)
        const newTop = Math.min(cur.y, next.y)
        const newBottom = Math.max(cur.y + cur.h, next.y + next.h)
        cur = {
          x: cur.x,
          y: newTop,
          w: newRight - cur.x,
          h: newBottom - newTop
        }
      } else {
        merged.push(cur)
        cur = { ...next }
      }
    }
    merged.push(cur)
  }

  return merged.map((r) => ({
    x: Number(r.x.toFixed(5)),
    y: Number(r.y.toFixed(5)),
    w: Number(r.w.toFixed(5)),
    h: Number(r.h.toFixed(5))
  }))
}

/**
 * Returns true if any rect in `rectsA` meaningfully overlaps any rect in `rectsB`
 * (>= 15% of the smaller rect's area), avoiding false positives from adjacent lines touching by 1px.
 */
export function hasSignificantRectOverlap(
  rectsA: SimpleRect[],
  rectsB: SimpleRect[],
  minOverlapRatio = 0.15
): boolean {
  for (const a of rectsA) {
    const areaA = a.w * a.h
    if (areaA <= 0) continue
    for (const b of rectsB) {
      const areaB = b.w * b.h
      if (areaB <= 0) continue
      const interW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const interH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (interW <= 0 || interH <= 0) continue
      const interArea = interW * interH
      if (interArea / Math.min(areaA, areaB) >= minOverlapRatio) {
        return true
      }
    }
  }
  return false
}

/**
 * Hit-tests a normalized point (nx, ny) against candidate anchor groups on a page.
 * Picks the smallest matching rect so nested highlights inside larger region boxes resolve cleanly.
 */
export function findHitAnchorId(
  anchors: Array<{ id: string; rects: SimpleRect[] }>,
  nx: number,
  ny: number
): string | null {
  let bestId: string | null = null
  let bestArea = Infinity

  for (const anchor of anchors) {
    for (const r of anchor.rects) {
      if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) {
        const area = r.w * r.h
        if (area < bestArea) {
          bestArea = area
          bestId = anchor.id
        }
      }
    }
  }

  return bestId
}

/**
 * Reconstructs clean reading order for both single-column and two-column academic PDFs.
 *
 * Strategy:
 * 1. Detect whether the page has a clear two-column split around the horizontal midpoint
 *    by checking how many text items sit strictly on the left vs right half vs span across.
 * 2. If two-column: partition into full-width header spans (above split), left column
 *    (top-to-bottom), right column (top-to-bottom), and full-width footer spans.
 * 3. Merge items sharing similar Y baselines into clean horizontal lines.
 */
export function sortPageTextItemsReadingOrder(
  items: RawTextItem[],
  pageWidth: number,
  pageHeight: number
): OrderedTextBlock[] {
  const valid = items.filter((it) => it.str && it.str.trim().length > 0)
  if (valid.length === 0 || pageWidth <= 0 || pageHeight <= 0) return []

  const midX = pageWidth * 0.5
  const gutterMargin = pageWidth * 0.03

  let leftCount = 0
  let rightCount = 0
  let spanningCount = 0

  for (const it of valid) {
    const xEnd = it.x + Math.max(it.width, 0)
    if (xEnd <= midX + gutterMargin) {
      leftCount++
    } else if (it.x >= midX - gutterMargin) {
      rightCount++
    } else {
      spanningCount++
    }
  }

  const total = valid.length
  const isTwoColumn =
    total >= 14 &&
    leftCount >= 5 &&
    rightCount >= 5 &&
    leftCount / total >= 0.22 &&
    rightCount / total >= 0.22 &&
    spanningCount / total <= 0.32

  if (!isTwoColumn) {
    return groupItemsIntoLines(valid, pageHeight)
  }

  const leftItems: RawTextItem[] = []
  const rightItems: RawTextItem[] = []
  const spanningItems: RawTextItem[] = []

  for (const it of valid) {
    const xEnd = it.x + Math.max(it.width, 0)
    if (xEnd <= midX + gutterMargin) {
      leftItems.push(it)
    } else if (it.x >= midX - gutterMargin) {
      rightItems.push(it)
    } else {
      spanningItems.push(it)
    }
  }

  // Split spanning items into top header/title spans vs bottom footer/spanning-table spans
  const colMaxY = Math.max(
    ...leftItems.map((i) => i.y),
    ...rightItems.map((i) => i.y)
  )
  const colMinY = Math.min(
    ...leftItems.map((i) => i.y),
    ...rightItems.map((i) => i.y)
  )

  const headerSpans = spanningItems.filter((i) => i.y >= colMaxY - 8)
  const footerSpans = spanningItems.filter((i) => i.y <= colMinY + 8 && !headerSpans.includes(i))
  const midSpans = spanningItems.filter(
    (i) => !headerSpans.includes(i) && !footerSpans.includes(i)
  )

  // Mid-page spanning blocks (e.g., wide display equations) belong with whichever column matches their Y,
  // or appended cleanly right after left column if ambiguous
  const leftCombined = [...leftItems, ...midSpans.filter((i) => i.x < midX * 0.85)]
  const rightCombined = [
    ...rightItems,
    ...midSpans.filter((i) => i.x >= midX * 0.85)
  ]

  return [
    ...groupItemsIntoLines(headerSpans, pageHeight),
    ...groupItemsIntoLines(leftCombined, pageHeight),
    ...groupItemsIntoLines(rightCombined, pageHeight),
    ...groupItemsIntoLines(footerSpans, pageHeight)
  ]
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u2f00-\u2fdf]/

function groupItemsIntoLines(items: RawTextItem[], pageHeight: number): OrderedTextBlock[] {
  if (items.length === 0) return []
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: Array<{ y: number; tokens: RawTextItem[] }> = []

  for (const item of sorted) {
    const tol = Math.max(4, Math.min(9, (item.height || 10) * 0.55))
    const last = lines[lines.length - 1]
    if (last && Math.abs(last.y - item.y) <= tol) {
      last.tokens.push(item)
    } else {
      lines.push({ y: item.y, tokens: [item] })
    }
  }

  return lines
    .map((line) => {
      line.tokens.sort((a, b) => a.x - b.x)
      let text = ''
      let prev: RawTextItem | null = null

      for (const token of line.tokens) {
        const piece = token.str
        if (!piece) continue
        if (prev && text.length > 0) {
          const fontSize = Math.max(prev.height || 10, token.height || 10, 6)
          const prevWidth = prev.width > 0 ? prev.width : prev.str.length * fontSize * 0.55
          const gap = token.x - (prev.x + prevWidth)
          const prevLast = text[text.length - 1]
          const nextFirst = piece[0]
          const alreadySpaced = /\s/.test(prevLast) || /\s/.test(nextFirst)
          const bothCjk = CJK_CHAR_RE.test(prevLast) && CJK_CHAR_RE.test(nextFirst)
          const spaceThreshold = bothCjk ? fontSize * 0.45 : fontSize * 0.18
          if (!alreadySpaced && gap > spaceThreshold) {
            text += ' '
          }
        }
        text += piece
        prev = token
      }

      text = text.replace(/\s+/g, ' ').trim()
      return {
        text,
        yRatio: Number(Math.max(0, Math.min(1, 1 - line.y / pageHeight)).toFixed(4))
      }
    })
    .filter((b) => b.text.length > 0)
}
