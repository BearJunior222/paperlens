export interface ReorderSlotMetric {
  id: string
  top: number
  height: number
}

export interface ReorderDisplacements {
  siblingOffsets: Record<string, number>
  placeholderOffset: number
  targetTop: number
}

/**
 * Computes the target insertion index based on the static slot metrics captured at drag start.
 * Using frozen start-of-drag centers prevents oscillation/jitter while sibling cards animate.
 */
export function computeTargetIndex(
  slots: ReorderSlotMetric[],
  fromIndex: number,
  draggedCenterY: number
): number {
  if (slots.length <= 1 || fromIndex < 0 || fromIndex >= slots.length) {
    return Math.max(0, Math.min(slots.length - 1, fromIndex))
  }

  let insertIndex = 0
  for (let i = 0; i < slots.length; i++) {
    if (i === fromIndex) continue
    const slot = slots[i]
    if (draggedCenterY > slot.top + slot.height / 2) {
      insertIndex++
    }
  }
  return Math.max(0, Math.min(slots.length - 1, insertIndex))
}

/**
 * Computes exact GPU translateY displacements for all sibling items and the drop placeholder,
 * supporting cards of arbitrary/unequal heights with subpixel-exact conservation of total height.
 */
export function computeReorderDisplacements(
  slots: ReorderSlotMetric[],
  fromIndex: number,
  targetIndex: number,
  gapPx: number
): ReorderDisplacements {
  const siblingOffsets: Record<string, number> = {}
  if (slots.length === 0 || fromIndex < 0 || fromIndex >= slots.length) {
    return { siblingOffsets, placeholderOffset: 0, targetTop: 0 }
  }

  const clampedTarget = Math.max(0, Math.min(slots.length - 1, targetIndex))
  const dragged = slots[fromIndex]
  const shift = dragged.height + gapPx

  for (let i = 0; i < slots.length; i++) {
    if (i === fromIndex) continue
    if (clampedTarget > fromIndex && i > fromIndex && i <= clampedTarget) {
      siblingOffsets[slots[i].id] = -shift
    } else if (clampedTarget < fromIndex && i >= clampedTarget && i < fromIndex) {
      siblingOffsets[slots[i].id] = shift
    } else {
      siblingOffsets[slots[i].id] = 0
    }
  }

  let targetTop = dragged.top
  if (clampedTarget > fromIndex) {
    const dest = slots[clampedTarget]
    targetTop = dest.top + dest.height - dragged.height
  } else if (clampedTarget < fromIndex) {
    targetTop = slots[clampedTarget].top
  }

  return {
    siblingOffsets,
    placeholderOffset: targetTop - dragged.top,
    targetTop
  }
}

/**
 * Produces the new ordered array of IDs after moving `fromIndex` to `targetIndex`.
 */
export function applyReorderMove(
  ids: string[],
  fromIndex: number,
  targetIndex: number
): string[] {
  if (
    ids.length <= 1 ||
    fromIndex < 0 ||
    fromIndex >= ids.length ||
    targetIndex < 0 ||
    targetIndex >= ids.length ||
    fromIndex === targetIndex
  ) {
    return [...ids]
  }
  const next = [...ids]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(targetIndex, 0, moved)
  return next
}
