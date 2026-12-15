import type { DiscoveryPaperItem, PaperRecord } from './types'

export interface TabRequestGuard<TTab extends string> {
  next(tab: TTab): number
  isCurrent(tab: TTab, seq: number): boolean
  invalidate(tab: TTab): void
  invalidateAll(): void
}

/**
 * Monotonic per-tab request sequence guard.
 * Ensures out-of-order responses, rapid option switches, or tab/source changes
 * can never overwrite newer UI state, clear an active loading indicator, or hijack
 * background translation queues.
 */
export function createTabRequestGuard<TTab extends string>(
  tabs: readonly TTab[]
): TabRequestGuard<TTab> {
  const seqByTab = new Map<TTab, number>()
  for (const tab of tabs) {
    seqByTab.set(tab, 0)
  }

  return {
    next(tab: TTab): number {
      const nextSeq = (seqByTab.get(tab) ?? 0) + 1
      seqByTab.set(tab, nextSeq)
      return nextSeq
    },

    isCurrent(tab: TTab, seq: number): boolean {
      return (seqByTab.get(tab) ?? 0) === seq
    },

    invalidate(tab: TTab): void {
      seqByTab.set(tab, (seqByTab.get(tab) ?? 0) + 1)
    },

    invalidateAll(): void {
      for (const tab of seqByTab.keys()) {
        seqByTab.set(tab, (seqByTab.get(tab) ?? 0) + 1)
      }
    }
  }
}

function normalizeTitleForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
}

export function resolvePaperLibraryStatus(
  item: DiscoveryPaperItem,
  papers: PaperRecord[],
  targetProjectId: string | null,
  targetFolderId: string | null
): { inCurrentLocationPaperId: string | null; inOtherLocationPaperId: string | null } {
  const cleanArxiv = item.arxivId?.trim().toLowerCase().replace(/v\d+$/i, '') ?? ''
  const cleanDoi = item.doi?.trim().toLowerCase() ?? ''
  const cleanTitle = normalizeTitleForMatch(item.title)
  const backendMatchedIds = new Set<string>(
    [
      ...(item.matchedLibraryPaperIds ?? []),
      ...(item.existingPaperId ? [item.existingPaperId] : [])
    ].filter(Boolean)
  )

  const matchesPaper = (p: PaperRecord): boolean => {
    if (backendMatchedIds.has(p.id)) {
      return true
    }
    if (
      cleanArxiv &&
      p.sourceType === 'arxiv' &&
      p.sourceId &&
      p.sourceId.trim().toLowerCase().replace(/v\d+$/i, '') === cleanArxiv
    ) {
      return true
    }
    if (cleanDoi && p.sourceType === 'doi' && p.sourceId?.trim().toLowerCase() === cleanDoi) {
      return true
    }
    if (cleanTitle.length >= 10 && normalizeTitleForMatch(p.title) === cleanTitle) {
      return true
    }
    return false
  }

  const normalizedTargetProject = targetProjectId ?? null
  const normalizedTargetFolder = normalizedTargetProject ? (targetFolderId ?? null) : null

  let inCurrent: string | null = null
  let inOther: string | null = null

  for (const p of papers) {
    if (!matchesPaper(p)) continue
    const pProj = p.projectId ?? null
    const pFolder = pProj ? (p.folderId ?? null) : null
    if (pProj === normalizedTargetProject && pFolder === normalizedTargetFolder) {
      inCurrent = p.id
      break
    }
    if (!inOther) inOther = p.id
  }

  return { inCurrentLocationPaperId: inCurrent, inOtherLocationPaperId: inOther }
}
