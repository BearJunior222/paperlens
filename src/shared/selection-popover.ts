export interface SimpleRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface SelectionPopoverPosition {
  visible: boolean
  x: number
  y: number
  placement: 'above' | 'below'
}

/**
 * Computes fixed viewport coordinates for the floating "追问此句" button so it
 * tightly tracks the selected text inside the enclosing scrollable chat viewport.
 * - Returns `visible: false` as soon as the selection scrolls out of the chat display window.
 * - Flips cleanly below the selection when near the top edge so it never overlaps the header.
 */
export function computeSelectionPopoverPosition(params: {
  selectionRect: SimpleRect
  viewportRect: SimpleRect
  buttonWidth?: number
  buttonHeight?: number
  gap?: number
}): SelectionPopoverPosition {
  const {
    selectionRect,
    viewportRect,
    buttonWidth = 104,
    buttonHeight = 32,
    gap = 8
  } = params

  const margin = 4
  const hPad = 8

  // Reject empty/collapsed rects or selections completely scrolled outside the chat display window
  const hasArea = selectionRect.width > 0 || selectionRect.height > 0
  const outVertically =
    selectionRect.bottom <= viewportRect.top + margin ||
    selectionRect.top >= viewportRect.bottom - margin
  const outHorizontally =
    selectionRect.right <= viewportRect.left + margin ||
    selectionRect.left >= viewportRect.right - margin

  if (!hasArea || outVertically || outHorizontally) {
    return { visible: false, x: 0, y: 0, placement: 'above' }
  }

  // Clamp horizontal center strictly inside the chat viewport
  const minX = viewportRect.left + hPad
  const maxX = Math.max(minX, viewportRect.right - buttonWidth - hPad)
  const desiredX = selectionRect.left + selectionRect.width / 2 - buttonWidth / 2
  const x = Math.max(minX, Math.min(maxX, desiredX))

  // Prefer placing directly above the selected text
  const aboveY = selectionRect.top - buttonHeight - gap
  if (aboveY >= viewportRect.top + margin && aboveY + buttonHeight <= viewportRect.bottom - margin) {
    return { visible: true, x, y: aboveY, placement: 'above' }
  }

  // Near the top of the chat viewport -> flip directly below the selected text
  const belowY = selectionRect.bottom + gap
  if (belowY >= viewportRect.top + margin && belowY + buttonHeight <= viewportRect.bottom - margin) {
    return { visible: true, x, y: belowY, placement: 'below' }
  }

  // Multi-line selection spanning most of the viewport: anchor near top of visible overlap
  const visibleTop = Math.max(selectionRect.top, viewportRect.top + margin)
  const visibleBottom = Math.min(selectionRect.bottom, viewportRect.bottom - margin)
  if (visibleBottom - visibleTop >= 12) {
    const clampedY = Math.max(
      viewportRect.top + margin,
      Math.min(viewportRect.bottom - buttonHeight - margin, visibleTop + gap)
    )
    return { visible: true, x, y: clampedY, placement: 'below' }
  }

  return { visible: false, x: 0, y: 0, placement: 'above' }
}
