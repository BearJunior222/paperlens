import { describe, expect, it } from 'vitest'
import {
  applyReorderMove,
  computeReorderDisplacements,
  computeTargetIndex,
  type ReorderSlotMetric
} from '@shared/reorder-layout'

describe('smooth reorder-layout geometry', () => {
  const equalSlots: ReorderSlotMetric[] = [
    { id: 'm1', top: 0, height: 60 },
    { id: 'm2', top: 64, height: 60 },
    { id: 'm3', top: 128, height: 60 },
    { id: 'm4', top: 192, height: 60 }
  ]

  const unequalSlots: ReorderSlotMetric[] = [
    { id: 'a', top: 0, height: 80 },
    { id: 'b', top: 84, height: 50 },
    { id: 'c', top: 138, height: 60 }
  ]

  it('computes stable target insertion index from frozen slot midlines', () => {
    expect(computeTargetIndex(equalSlots, 0, 20)).toBe(0)
    expect(computeTargetIndex(equalSlots, 0, 100)).toBe(1)
    expect(computeTargetIndex(equalSlots, 0, 170)).toBe(2)
    expect(computeTargetIndex(equalSlots, 0, 250)).toBe(3)

    expect(computeTargetIndex(equalSlots, 3, 200)).toBe(3)
    expect(computeTargetIndex(equalSlots, 3, 150)).toBe(2)
    expect(computeTargetIndex(equalSlots, 3, 80)).toBe(1)
    expect(computeTargetIndex(equalSlots, 3, 10)).toBe(0)
  })

  it('computes exact subpixel displacements for unequal card heights when dragging down', () => {
    // Move 'a' (h=80) from index 0 to index 2 with gap=4
    const res = computeReorderDisplacements(unequalSlots, 0, 2, 4)
    expect(res.siblingOffsets['b']).toBe(-84)
    expect(res.siblingOffsets['c']).toBe(-84)
    // b -> 0..50, c -> 54..114, placeholder 'a' -> 118..198 (total bottom = 198, conserved!)
    expect(res.targetTop).toBe(118)
    expect(res.placeholderOffset).toBe(118)
  })

  it('computes exact subpixel displacements for unequal card heights when dragging up', () => {
    // Move 'c' (h=60) from index 2 to index 0 with gap=4
    const res = computeReorderDisplacements(unequalSlots, 2, 0, 4)
    expect(res.siblingOffsets['a']).toBe(64)
    expect(res.siblingOffsets['b']).toBe(64)
    // placeholder 'c' -> 0..60, a -> 64..144, b -> 148..198 (total bottom = 198, conserved!)
    expect(res.targetTop).toBe(0)
    expect(res.placeholderOffset).toBe(-138)
  })

  it('returns zero displacements when returning to original index and moves IDs accurately', () => {
    const res = computeReorderDisplacements(equalSlots, 1, 1, 4)
    expect(res.placeholderOffset).toBe(0)
    expect(res.targetTop).toBe(64)
    expect(res.siblingOffsets).toEqual({ m1: 0, m3: 0, m4: 0 })

    expect(applyReorderMove(['m1', 'm2', 'm3', 'm4'], 0, 2)).toEqual(['m2', 'm3', 'm1', 'm4'])
    expect(applyReorderMove(['m1', 'm2', 'm3', 'm4'], 3, 1)).toEqual(['m1', 'm4', 'm2', 'm3'])
    expect(applyReorderMove(['m1', 'm2', 'm3', 'm4'], 2, 2)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })
})
