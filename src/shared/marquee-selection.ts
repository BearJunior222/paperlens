export interface BoxRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface NormalizedBoxRect extends BoxRect {
  width: number
  height: number
}

export function normalizeSelectionRect(
  start: { x: number; y: number },
  current: { x: number; y: number }
): NormalizedBoxRect {
  const left = Math.min(start.x, current.x)
  const top = Math.min(start.y, current.y)
  const right = Math.max(start.x, current.x)
  const bottom = Math.max(start.y, current.y)
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top
  }
}

export function clampPointToRect(
  point: { x: number; y: number },
  bounds: BoxRect
): { x: number; y: number } {
  return {
    x: Math.max(bounds.left, Math.min(bounds.right, point.x)),
    y: Math.max(bounds.top, Math.min(bounds.bottom, point.y))
  }
}

export function clampBoxToRect(box: BoxRect, bounds: BoxRect): NormalizedBoxRect {
  const left = Math.max(bounds.left, Math.min(bounds.right, box.left))
  const right = Math.max(bounds.left, Math.min(bounds.right, box.right))
  const top = Math.max(bounds.top, Math.min(bounds.bottom, box.top))
  const bottom = Math.max(bounds.top, Math.min(bounds.bottom, box.bottom))
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  }
}

export function rectsIntersect(a: BoxRect, b: BoxRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function computeMarqueeSelectedIds(
  selectionRect: BoxRect,
  cardRects: Array<{ id: string; rect: BoxRect }>,
  baseSelectedIds: ReadonlySet<string>,
  additive: boolean
): string[] {
  const result = new Set<string>(additive ? baseSelectedIds : [])
  for (const card of cardRects) {
    if (rectsIntersect(selectionRect, card.rect)) {
      result.add(card.id)
    }
  }
  return Array.from(result)
}

export function resolveDraggedPaperIds(
  draggedPaperId: string,
  selectedIds: ReadonlySet<string>
): string[] {
  if (selectedIds.size > 0 && selectedIds.has(draggedPaperId)) {
    return Array.from(selectedIds)
  }
  return [draggedPaperId]
}
