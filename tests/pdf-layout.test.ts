import { describe, expect, it } from 'vitest'
import {
  findHitAnchorId,
  hasSignificantRectOverlap,
  mergeLineRects,
  sortPageTextItemsReadingOrder,
  type RawTextItem
} from '../src/shared/pdf-layout'

describe('sortPageTextItemsReadingOrder', () => {
  it('reorders a two-column academic page into header -> left column -> right column', () => {
    const pageW = 600
    const pageH = 800
    const items: RawTextItem[] = [
      // Spanning title at top (y = 760)
      { str: 'Attention Is All You Need', x: 120, y: 760, width: 360, height: 18 },
      // Interleaved Y lines from left column and right column
      { str: 'Left line 1', x: 50, y: 700, width: 180, height: 10 },
      { str: 'Right line 1', x: 340, y: 700, width: 180, height: 10 },
      { str: 'Left line 2', x: 50, y: 680, width: 180, height: 10 },
      { str: 'Right line 2', x: 340, y: 680, width: 180, height: 10 },
      { str: 'Left line 3', x: 50, y: 660, width: 180, height: 10 },
      { str: 'Right line 3', x: 340, y: 660, width: 180, height: 10 },
      { str: 'Left line 4', x: 50, y: 640, width: 180, height: 10 },
      { str: 'Right line 4', x: 340, y: 640, width: 180, height: 10 },
      { str: 'Left line 5', x: 50, y: 620, width: 180, height: 10 },
      { str: 'Right line 5', x: 340, y: 620, width: 180, height: 10 },
      { str: 'Left line 6', x: 50, y: 600, width: 180, height: 10 },
      { str: 'Right line 6', x: 340, y: 600, width: 180, height: 10 },
      { str: 'Left line 7', x: 50, y: 580, width: 180, height: 10 },
      { str: 'Right line 7', x: 340, y: 580, width: 180, height: 10 }
    ]

    const blocks = sortPageTextItemsReadingOrder(items, pageW, pageH)
    const texts = blocks.map((b) => b.text)

    expect(texts[0]).toBe('Attention Is All You Need')
    expect(texts.slice(1, 8)).toEqual([
      'Left line 1',
      'Left line 2',
      'Left line 3',
      'Left line 4',
      'Left line 5',
      'Left line 6',
      'Left line 7'
    ])
    expect(texts.slice(8, 15)).toEqual([
      'Right line 1',
      'Right line 2',
      'Right line 3',
      'Right line 4',
      'Right line 5',
      'Right line 6',
      'Right line 7'
    ])
  })

  it('joins per-character tokens without spurious spaces while preserving real word spaces', () => {
    const items: RawTextItem[] = [
      { str: 'W', x: 50, y: 700, width: 10, height: 12 },
      { str: 'h', x: 60.2, y: 700, width: 7, height: 12 },
      { str: 'e', x: 67.3, y: 700, width: 6, height: 12 },
      { str: 'r', x: 73.4, y: 700, width: 5, height: 12 },
      { str: 'e', x: 78.5, y: 700, width: 6, height: 12 },
      // Real word space (gap = 6 > 12 * 0.18 = 2.16)
      { str: 'A', x: 90.5, y: 700, width: 8, height: 12 },
      { str: 'c', x: 98.7, y: 700, width: 6, height: 12 },
      { str: 't', x: 104.8, y: 700, width: 5, height: 12 },
      // Second line: Chinese per-character spans
      { str: '从', x: 50, y: 680, width: 12, height: 12 },
      { str: '像', x: 62.5, y: 680, width: 12, height: 12 },
      { str: '素', x: 75, y: 680, width: 12, height: 12 },
      { str: '到', x: 87.5, y: 680, width: 12, height: 12 },
      { str: '动', x: 100, y: 680, width: 12, height: 12 },
      { str: '作', x: 112.5, y: 680, width: 12, height: 12 }
    ]

    const blocks = sortPageTextItemsReadingOrder(items, 600, 800)
    expect(blocks.map((b) => b.text)).toEqual(['Where Act', '从像素到动作'])
  })
})

describe('mergeLineRects', () => {
  it('merges per-character rects on the same line into a single continuous bar while keeping separate lines distinct', () => {
    const charRects = [
      { x: 0.1, y: 0.2, w: 0.015, h: 0.02 },
      { x: 0.116, y: 0.201, w: 0.015, h: 0.02 },
      { x: 0.132, y: 0.199, w: 0.02, h: 0.02 },
      { x: 0.16, y: 0.2, w: 0.04, h: 0.02 },
      // Second line
      { x: 0.1, y: 0.23, w: 0.03, h: 0.02 },
      { x: 0.135, y: 0.23, w: 0.05, h: 0.02 },
      // Right column on first line (far gap)
      { x: 0.6, y: 0.2, w: 0.05, h: 0.02 }
    ]

    const merged = mergeLineRects(charRects)
    expect(merged).toHaveLength(3)
    expect(merged[0].x).toBeCloseTo(0.1, 3)
    expect(merged[0].w).toBeCloseTo(0.1, 3)
    expect(merged[1].x).toBeCloseTo(0.6, 3)
    expect(merged[2].y).toBeCloseTo(0.23, 3)
    expect(merged[2].w).toBeCloseTo(0.085, 3)
  })
})

describe('anchor overlap & hit-testing helpers', () => {
  it('detects meaningful overlap with existing highlights/regions while ignoring adjacent lines', () => {
    const regionBox = [{ x: 0.1, y: 0.2, w: 0.6, h: 0.25 }]
    const textInsideRegion = [{ x: 0.15, y: 0.28, w: 0.2, h: 0.02 }]
    const adjacentLine = [{ x: 0.1, y: 0.451, w: 0.3, h: 0.02 }]

    expect(hasSignificantRectOverlap(textInsideRegion, regionBox)).toBe(true)
    expect(hasSignificantRectOverlap(adjacentLine, regionBox)).toBe(false)
  })

  it('prefers the smallest containing anchor when a highlight sits inside a larger region box', () => {
    const anchors = [
      { id: 'region-1', rects: [{ x: 0.1, y: 0.2, w: 0.6, h: 0.3 }] },
      { id: 'highlight-1', rects: [{ x: 0.15, y: 0.25, w: 0.2, h: 0.02 }] }
    ]
    expect(findHitAnchorId(anchors, 0.2, 0.26)).toBe('highlight-1')
    expect(findHitAnchorId(anchors, 0.5, 0.4)).toBe('region-1')
    expect(findHitAnchorId(anchors, 0.02, 0.02)).toBeNull()
  })
})
