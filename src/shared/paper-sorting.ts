import type { PaperRecord } from './types'

export type SortablePaper = Pick<PaperRecord, 'id' | 'lastReadAt' | 'createdAt'>

/**
 * Unified recency score for "recently read first, recently imported first":
 * - Opening/reading a paper sets `lastReadAt` -> immediately floats to top.
 * - Importing a new paper sets `createdAt` -> immediately appears at top.
 * - Organizing (moving to project/folder) only touches `updatedAt`, never perturbing order.
 */
export function getPaperRecencyScore(paper: Pick<PaperRecord, 'lastReadAt' | 'createdAt'>): number {
  return Math.max(paper.lastReadAt ?? 0, paper.createdAt)
}

export function sortLibraryPapers<T extends SortablePaper>(papers: T[]): T[] {
  return [...papers].sort((a, b) => {
    const scoreDiff = getPaperRecencyScore(b) - getPaperRecencyScore(a)
    if (scoreDiff !== 0) return scoreDiff
    const createdDiff = b.createdAt - a.createdAt
    if (createdDiff !== 0) return createdDiff
    return a.id.localeCompare(b.id)
  })
}
