import { describe, expect, it } from 'vitest'
import {
  clampBoxToRect,
  clampPointToRect,
  computeMarqueeSelectedIds,
  normalizeSelectionRect,
  rectsIntersect,
  resolveDraggedPaperIds
} from '@shared/marquee-selection'

describe('marquee-selection helpers', () => {
  it('normalizes drag coordinates from any direction', () => {
    const rect = normalizeSelectionRect({ x: 300, y: 240 }, { x: 120, y: 80 })
    expect(rect).toEqual({
      left: 120,
      top: 80,
      right: 300,
      bottom: 240,
      width: 180,
      height: 160
    })
  })

  it('detects rectangle intersection accurately', () => {
    const a = { left: 100, top: 100, right: 200, bottom: 200 }
    expect(rectsIntersect(a, { left: 150, top: 150, right: 250, bottom: 250 })).toBe(true)
    expect(rectsIntersect(a, { left: 200, top: 100, right: 300, bottom: 200 })).toBe(false)
    expect(rectsIntersect(a, { left: 0, top: 0, right: 50, bottom: 50 })).toBe(false)
  })

  it('computes replace and additive marquee selection sets', () => {
    const cards = [
      { id: 'p1', rect: { left: 0, top: 0, right: 100, bottom: 100 } },
      { id: 'p2', rect: { left: 120, top: 0, right: 220, bottom: 100 } },
      { id: 'p3', rect: { left: 240, top: 0, right: 340, bottom: 100 } }
    ]
    const sel = { left: 80, top: 20, right: 180, bottom: 80 }

    expect(computeMarqueeSelectedIds(sel, cards, new Set(['p3']), false).sort()).toEqual([
      'p1',
      'p2'
    ])
    expect(computeMarqueeSelectedIds(sel, cards, new Set(['p3']), true).sort()).toEqual([
      'p1',
      'p2',
      'p3'
    ])
  })

  it('resolves dragged paper IDs for single vs batch selection', () => {
    const selected = new Set(['p1', 'p2'])
    expect(resolveDraggedPaperIds('p1', selected)).toEqual(['p1', 'p2'])
    expect(resolveDraggedPaperIds('p3', selected)).toEqual(['p3'])
    expect(resolveDraggedPaperIds('p3', new Set())).toEqual(['p3'])
  })

  it('clamps marquee pointer coordinates and box strictly inside shelf container bounds', () => {
    const bounds = { left: 260, top: 140, right: 1200, bottom: 800 }
    expect(clampPointToRect({ x: 100, y: 20 }, bounds)).toEqual({ x: 260, y: 140 })
    expect(clampPointToRect({ x: 1500, y: 950 }, bounds)).toEqual({ x: 1200, y: 800 })

    const clamped = clampBoxToRect({ left: 120, top: 50, right: 900, bottom: 900 }, bounds)
    expect(clamped).toEqual({
      left: 260,
      top: 140,
      right: 900,
      bottom: 800,
      width: 640,
      height: 660
    })
  })
})
