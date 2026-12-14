import { describe, expect, it } from 'vitest'
import { computeSelectionPopoverPosition } from '../src/shared/selection-popover'

const VIEWPORT = {
  left: 600,
  top: 120,
  right: 1120,
  bottom: 720,
  width: 520,
  height: 600
}

describe('computeSelectionPopoverPosition', () => {
  it('follows the selected text vertically above the selection while inside the chat viewport', () => {
    const pos1 = computeSelectionPopoverPosition({
      selectionRect: { left: 720, top: 360, right: 860, bottom: 382, width: 140, height: 22 },
      viewportRect: VIEWPORT
    })
    expect(pos1.visible).toBe(true)
    expect(pos1.placement).toBe('above')
    expect(pos1.y).toBe(360 - 32 - 8)

    // Scroll down 100px -> selection moves up 100px -> popover follows 100px up
    const pos2 = computeSelectionPopoverPosition({
      selectionRect: { left: 720, top: 260, right: 860, bottom: 282, width: 140, height: 22 },
      viewportRect: VIEWPORT
    })
    expect(pos2.visible).toBe(true)
    expect(pos2.y).toBe(pos1.y - 100)
  })

  it('flips cleanly below the selection when near the top edge of the chat viewport', () => {
    const pos = computeSelectionPopoverPosition({
      selectionRect: { left: 720, top: 130, right: 860, bottom: 152, width: 140, height: 22 },
      viewportRect: VIEWPORT
    })
    expect(pos.visible).toBe(true)
    expect(pos.placement).toBe('below')
    expect(pos.y).toBe(152 + 8)
  })

  it('returns visible: false as soon as the selected text scrolls out of top or bottom edge', () => {
    const scrolledAbove = computeSelectionPopoverPosition({
      selectionRect: { left: 720, top: 90, right: 860, bottom: 120, width: 140, height: 30 },
      viewportRect: VIEWPORT
    })
    expect(scrolledAbove.visible).toBe(false)

    const scrolledBelow = computeSelectionPopoverPosition({
      selectionRect: { left: 720, top: 718, right: 860, bottom: 742, width: 140, height: 24 },
      viewportRect: VIEWPORT
    })
    expect(scrolledBelow.visible).toBe(false)
  })

  it('clamps horizontal position safely inside the chat viewport edges', () => {
    const leftEdge = computeSelectionPopoverPosition({
      selectionRect: { left: 602, top: 300, right: 622, bottom: 320, width: 20, height: 20 },
      viewportRect: VIEWPORT
    })
    expect(leftEdge.visible).toBe(true)
    expect(leftEdge.x).toBe(VIEWPORT.left + 8)

    const rightEdge = computeSelectionPopoverPosition({
      selectionRect: { left: 1095, top: 300, right: 1118, bottom: 320, width: 23, height: 20 },
      viewportRect: VIEWPORT
    })
    expect(rightEdge.visible).toBe(true)
    expect(rightEdge.x).toBe(VIEWPORT.right - 104 - 8)
  })
})
