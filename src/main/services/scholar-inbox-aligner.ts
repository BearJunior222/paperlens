import crypto from 'crypto'
import type {
  DiscoveryPaperItem,
  ModelProfile,
  PaperRecord,
  ScholarInboxAnchorSummary,
  ScholarInboxDismissMode,
  ScholarInboxFeedbackSummary,
  ScholarInboxFreshnessMode,
  ScholarInboxSeedInfo,
  ScholarInboxSortMode,
  ScholarInboxSyncRecentResult,
  ScholarInboxTimeWindow
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { completeQuickText } from './llm-client'
import { tokenizeAcademicText } from './local-similarity'
import { extractEmbeddedArxivIds } from './paper-discovery'
import type { ScholarInboxClient } from './scholar-inbox-client'

const SEED_HALF_LIFE_DAYS = 7
const NEGATIVE_HALF_LIFE_DAYS = 30
const NEGATIVE_MAX_PENALTY = 0.35
const CORE_POSITIVE_PROTECTION_RATIO = 0.35
const MAX_ACTIVE_SEEDS = 6
const MAX_DISPLAY_SEEDS = 8
const CLASSIC_HIGH_MATCH_THRESHOLD = 0.35

export interface PaperThreadSignal {
  threadCount: number
  excerpts: string[]
}

export interface HydratedSeedMetadata {
  scholarInboxId: string | null
  officialTitle: string
  officialAbstract: string
  authors: string[]
  arxivId: string | null
}

export interface WeightedSeedDoc {
  paper: PaperRecord
  weight: number
  excluded: boolean
  threadCount: number
  progressRatio: number
  hasDigest: boolean
  excerpts: string[]
  hydrated?: HydratedSeedMetadata | null
}

export interface PositiveReadingProfile {
  scopeKey: string
  scopeLabel: string
  allSeeds: WeightedSeedDoc[]
  activeSeeds: WeightedSeedDoc[]
  termWeights: Map<string, number>
  termNorm: number
  englishTermWeights: Map<string, number>
  englishTermNorm: number
  maxTermWeight: number
  authorKeys: Set<string>
  perSeedVectors: Array<{
    paperId: string
    title: string
    weights: Map<string, number>
    norm: number
  }>
  topKeywords: string[]
}

export interface NegativeScopeRecord {
  dismissedKey: string
  terms: Record<string, number>
  createdAt: number
}

function normalizeAuthorKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z\u4e00-\u9fa5\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeTitleForCompare(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const PAGE_ONE_NOISE_LINE_RE =
  /^(?:arXiv:|preprint\b|published\s+as\b|under\s+review\b|proceedings\s+of\b|accepted\s+(?:at|to|by)\b|iclr\b|icml\b|neurips\b|cvpr\b|iccv\b|eccv\b|acl\b|emnlp\b|aaai\b|ieee\b|acm\b|vol\.|pp\.|issn\b|copyright\b|©|\d+\s*$)/i

export interface PageOneIdentity {
  arxivIds: string[]
  candidateTitle: string | null
  normalizedHeadText: string
}

/**
 * Extracts embedded arXiv IDs and likely authentic English title from PDF Page 1 text
 * so arbitrarily renamed local PDFs (even pure Chinese filenames) can be accurately
 * recognized for deduplication, library status badges, and seed hydration.
 */
export function extractPageOneIdentity(pageOneText: string | null | undefined): PageOneIdentity {
  if (!pageOneText || !pageOneText.trim()) {
    return { arxivIds: [], candidateTitle: null, normalizedHeadText: '' }
  }
  const head = pageOneText.slice(0, 3200)
  const arxivIds = extractEmbeddedArxivIds(head).map((id) => id.toLowerCase())
  const normalizedHeadText = normalizeTitleForCompare(head)

  const rawLines = head
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 14)

  const titleLines: string[] = []
  for (const line of rawLines) {
    if (/^abstract\b/i.test(line)) break
    if (PAGE_ONE_NOISE_LINE_RE.test(line)) continue
    if (/@|https?:\/\/|github\.com|correspond|university|institute|department|laboratory/i.test(line)) {
      if (titleLines.length > 0) break
      continue
    }
    if (
      titleLines.length > 0 &&
      ((line.match(/,/g) ?? []).length >= 2 || /[*†‡§]/.test(line) || /\d+\s*,\s*\d+/.test(line))
    ) {
      break
    }
    const latin = (line.match(/[A-Za-z]/g) ?? []).length
    if (latin < 6 || line.length > 220) {
      if (titleLines.length > 0) break
      continue
    }
    titleLines.push(line)
    if (titleLines.length >= 2 || titleLines.join(' ').length >= 90) break
  }

  let candidateTitle: string | null = null
  if (titleLines.length > 0) {
    const joined = titleLines.join(' ').replace(/\s+/g, ' ').trim()
    const enTokens = tokenizeAcademicText(joined).filter((t) => /^[a-z][a-z0-9-]{2,}$/i.test(t))
    if (enTokens.length >= 3 && joined.length <= 240) {
      candidateTitle = joined
    }
  }

  return { arxivIds, candidateTitle, normalizedHeadText }
}

function stripTitleAcronymPrefix(title: string): { prefix: string | null; core: string } {
  const trimmed = title.trim()
  const match = trimmed.match(/^([^:：]{2,26})[:：]\s+(.+)$/)
  if (!match) {
    return { prefix: null, core: trimmed }
  }
  const rawPrefix = match[1].trim()
  const rawCore = match[2].trim()
  // Only treat concise short labels (<= 3 words) as an acronym/method prefix
  const prefixWords = rawPrefix.split(/\s+/).filter(Boolean)
  if (prefixWords.length <= 3 && rawCore.length >= 12) {
    const normPrefix = rawPrefix.toLowerCase().replace(/[^a-z0-9+.\u4e00-\u9fa5]+/g, '')
    return { prefix: normPrefix || null, core: rawCore }
  }
  return { prefix: null, core: trimmed }
}

function extractVersionSignature(title: string): string {
  const markers = new Set<string>()
  if (/\+\+/.test(title)) markers.add('++')
  for (const m of title.matchAll(/\bv(\d+(?:\.\d+)?)\b/gi)) {
    markers.add(`v${m[1]}`)
  }
  for (const m of title.matchAll(/\b([2-9]\.\d+)\b/g)) {
    markers.add(m[1])
  }
  // Detect method sequel digits before colon or at end of acronym (e.g. "SDEdit 2:", "YOLO2:")
  const prefixNum = title.match(/^[A-Za-z][A-Za-z0-9-]{1,18}[\s-]?([2-9])(?:\s*[:：]|$)/)
  if (prefixNum?.[1]) {
    markers.add(`n${prefixNum[1]}`)
  }
  return Array.from(markers).sort().join('|')
}

function normalizeAuthorSignature(name: string): { full: string; lastName: string; firstInitial: string } | null {
  const trimmed = name.trim().toLowerCase()
  if (!trimmed) return null
  if (/[\u4e00-\u9fa5]/.test(trimmed)) {
    const clean = trimmed.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
    return clean.length >= 2 ? { full: clean, lastName: clean, firstInitial: '' } : null
  }
  // Support "Last, First" and "First Middle Last"
  let parts: string[]
  if (trimmed.includes(',')) {
    const [last, rest] = trimmed.split(',', 2)
    parts = [...(rest ?? '').split(/[^a-z]+/), ...last.split(/[^a-z]+/)].filter(Boolean)
  } else {
    parts = trimmed.split(/[^a-z]+/).filter(Boolean)
  }
  if (parts.length === 0) return null
  const lastName = parts[parts.length - 1]
  if (lastName.length < 2) return null
  const firstInitial = parts.length >= 2 ? parts[0][0] : ''
  return { full: parts.join(' '), lastName, firstInitial }
}

export function hasAuthorOverlap(
  authorsA?: string[] | null,
  authorsB?: string[] | null
): boolean {
  if (!authorsA?.length || !authorsB?.length) return false
  const sigsA = authorsA
    .map(normalizeAuthorSignature)
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
  const sigsB = authorsB
    .map(normalizeAuthorSignature)
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
  if (sigsA.length === 0 || sigsB.length === 0) return false
  for (const a of sigsA) {
    for (const b of sigsB) {
      if (a.full === b.full) return true
      if (a.lastName === b.lastName) {
        if (!a.firstInitial || !b.firstInitial || a.firstInitial === b.firstInitial) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * Balanced same-paper title detector:
 * - Exact normalized match or exact core-title match after stripping optional acronym prefix (`SDEdit:`).
 * - Blocks false merges when both titles carry distinct method prefixes (`GradPaint:` vs `GuidPaint:`).
 * - High core-token overlap (`min >= 4`, `inter/min >= 0.85`, `inter/max >= 0.65`) merges editions
 *   such as `SDEdit: Guided Image Synthesis...` vs `Image Synthesis and Editing with Stochastic Differential Equations`.
 * - Safety guard: shorter core titles (`< 6` tokens) or differing version suffixes (`v2`, `++`, `2.0`)
 *   additionally require at least one overlapping author.
 */
export function areTitlesSamePaper(
  titleA: string,
  titleB: string,
  authorsA?: string[] | null,
  authorsB?: string[] | null
): boolean {
  const normA = normalizeTitleForCompare(titleA)
  const normB = normalizeTitleForCompare(titleB)
  if (!normA || !normB) return false

  const verA = extractVersionSignature(titleA)
  const verB = extractVersionSignature(titleB)
  const versionDiffers = verA !== verB

  const partA = stripTitleAcronymPrefix(titleA)
  const partB = stripTitleAcronymPrefix(titleB)

  // Two distinct explicit acronym/method prefixes (e.g. "GradPaint:" vs "GuidPaint:", "PaperX:" vs "PaperX++:")
  // indicate distinct papers even if subtitles are similar.
  if (partA.prefix && partB.prefix && partA.prefix !== partB.prefix) {
    return false
  }

  if (normA === normB) {
    if (versionDiffers) {
      return hasAuthorOverlap(authorsA, authorsB)
    }
    return true
  }

  const normCoreA = normalizeTitleForCompare(partA.core)
  const normCoreB = normalizeTitleForCompare(partB.core)
  if (normCoreA && normCoreA === normCoreB && normCoreA.length >= 16) {
    if (versionDiffers) {
      return hasAuthorOverlap(authorsA, authorsB)
    }
    return true
  }

  const toksA = new Set(tokenizeAcademicText(partA.core))
  const toksB = new Set(tokenizeAcademicText(partB.core))
  const minSize = Math.min(toksA.size, toksB.size)
  const maxSize = Math.max(toksA.size, toksB.size)
  if (minSize < 4 || maxSize === 0) return false

  let inter = 0
  for (const t of toksA) {
    if (toksB.has(t)) inter += 1
  }
  const containRatio = inter / minSize
  const jaccardLike = inter / maxSize
  if (containRatio < 0.85 || jaccardLike < 0.65) {
    return false
  }

  if (minSize < 6 || versionDiffers) {
    return hasAuthorOverlap(authorsA, authorsB)
  }

  return true
}

function cleanArxivKey(arxivId: string | null | undefined): string {
  return arxivId?.trim().toLowerCase().replace(/v\d+$/i, '') ?? ''
}

function cleanDoiKey(doi: string | null | undefined): string {
  return doi?.trim().toLowerCase() ?? ''
}

export function areDiscoveryItemsSamePaper(
  a: DiscoveryPaperItem,
  b: DiscoveryPaperItem
): boolean {
  if (a.key && b.key && a.key === b.key) return true
  if (a.scholarInboxId && b.scholarInboxId && a.scholarInboxId === b.scholarInboxId) return true
  const axA = cleanArxivKey(a.arxivId)
  const axB = cleanArxivKey(b.arxivId)
  if (axA && axB && axA === axB) return true
  const doiA = cleanDoiKey(a.doi)
  const doiB = cleanDoiKey(b.doi)
  if (doiA && doiB && doiA === doiB) return true
  return areTitlesSamePaper(a.title, b.title, a.authors, b.authors)
}

function scoreItemMetadataRichness(item: DiscoveryPaperItem): number {
  let score = 0
  if (item.pdfUrl) score += 40
  if (item.arxivId) score += 35
  if (item.doi) score += 15
  if (item.abstract && item.abstract.length >= 120) {
    score += 20 + Math.min(15, item.abstract.length / 100)
  } else if (item.abstract) {
    score += Math.min(12, item.abstract.length / 10)
  }
  if (item.year !== null) score += 10
  if (item.citationCount !== null) score += 10
  if (item.authors.length > 0) score += 8
  if (item.venue) score += 5
  if (item.scholarInboxId) score += 5
  if (typeof item.relevanceScore === 'number' && Number.isFinite(item.relevanceScore)) {
    score += item.relevanceScore > 1 ? item.relevanceScore / 20 : item.relevanceScore * 5
  }
  return score
}

export function mergeDuplicatePaperItems(
  a: DiscoveryPaperItem,
  b: DiscoveryPaperItem
): DiscoveryPaperItem {
  const scoreA = scoreItemMetadataRichness(a)
  const scoreB = scoreItemMetadataRichness(b)
  const [primary, secondary] = scoreB > scoreA ? [b, a] : [a, b]

  const mergedSources = Array.from(new Set([...primary.sources, ...secondary.sources]))
  const mergedLibraryIds = Array.from(
    new Set([...(primary.matchedLibraryPaperIds ?? []), ...(secondary.matchedLibraryPaperIds ?? [])])
  )

  const maxOptNum = (x?: number | null, y?: number | null): number | null => {
    const nx = typeof x === 'number' && Number.isFinite(x) ? x : null
    const ny = typeof y === 'number' && Number.isFinite(y) ? y : null
    if (nx !== null && ny !== null) return Math.max(nx, ny)
    return nx ?? ny
  }

  return {
    ...primary,
    title: primary.title.length >= secondary.title.length ? primary.title : secondary.title,
    authors: primary.authors.length >= secondary.authors.length ? primary.authors : secondary.authors,
    year: primary.year ?? secondary.year,
    venue: primary.venue || secondary.venue,
    citationCount: maxOptNum(primary.citationCount, secondary.citationCount),
    abstract:
      primary.abstract.length >= secondary.abstract.length ? primary.abstract : secondary.abstract,
    arxivId: primary.arxivId || secondary.arxivId,
    doi: primary.doi || secondary.doi,
    pdfUrl: primary.pdfUrl || secondary.pdfUrl,
    landingUrl: primary.landingUrl || secondary.landingUrl,
    sources: mergedSources,
    existingPaperId: primary.existingPaperId ?? secondary.existingPaperId ?? null,
    matchedLibraryPaperIds: mergedLibraryIds.length > 0 ? mergedLibraryIds : undefined,
    scholarInboxId: primary.scholarInboxId || secondary.scholarInboxId || null,
    relevanceScore: maxOptNum(primary.relevanceScore, secondary.relevanceScore),
    hypeScore: maxOptNum(primary.hypeScore, secondary.hypeScore),
    bookmarked: Boolean(primary.bookmarked || secondary.bookmarked),
    recentMatchScore: maxOptNum(primary.recentMatchScore, secondary.recentMatchScore),
    recentMatchKeywords:
      primary.recentMatchKeywords?.length
        ? primary.recentMatchKeywords
        : secondary.recentMatchKeywords,
    recentMatchAnchorTitle: primary.recentMatchAnchorTitle ?? secondary.recentMatchAnchorTitle ?? null
  }
}

/**
 * Deduplicates cross-edition duplicate paper entries within a recommendation/search list
 * (e.g. multiple Scholar Inbox `paper_id` records for the same paper with slight title variations),
 * preserving list order and keeping the richest metadata edition.
 */
export function deduplicateScholarInboxItems(
  items: DiscoveryPaperItem[]
): DiscoveryPaperItem[] {
  const deduped: DiscoveryPaperItem[] = []
  for (const item of items) {
    const idx = deduped.findIndex((existing) => areDiscoveryItemsSamePaper(existing, item))
    if (idx >= 0) {
      deduped[idx] = mergeDuplicatePaperItems(deduped[idx], item)
    } else {
      deduped.push(item)
    }
  }
  return deduped
}

export interface LocalPaperMatchEntry {
  paperId: string
  scholarInboxId: string | null
  arxivIds: Set<string>
  dois: Set<string>
  candidateTitles: string[]
  shortAcronymTokens: Set<string>
  authors: string[]
  normalizedPageOneText: string
}

export function buildLocalPaperMatchIndex(
  papers: PaperRecord[],
  hydratedByPaperId?: Map<string, HydratedSeedMetadata>,
  headPagesMap?: Map<string, string>
): LocalPaperMatchEntry[] {
  return papers.map((p) => {
    const { cleanTitle, embeddedArxivId } = extractSeedCleanIdentity(p)
    const hydrated = hydratedByPaperId?.get(p.id) ?? null
    const pageOne = extractPageOneIdentity(headPagesMap?.get(p.id))

    const arxivIds = new Set<string>()
    if (p.sourceType === 'arxiv' && p.sourceId) {
      const k = cleanArxivKey(p.sourceId)
      if (k) arxivIds.add(k)
    }
    if (embeddedArxivId) arxivIds.add(cleanArxivKey(embeddedArxivId))
    for (const id of extractEmbeddedArxivIds(p.title)) {
      const k = cleanArxivKey(id)
      if (k) arxivIds.add(k)
    }
    if (hydrated?.arxivId) {
      const k = cleanArxivKey(hydrated.arxivId)
      if (k) arxivIds.add(k)
    }
    for (const id of pageOne.arxivIds) {
      const k = cleanArxivKey(id)
      if (k) arxivIds.add(k)
    }

    const dois = new Set<string>()
    if (p.sourceType === 'doi' && p.sourceId) {
      const d = cleanDoiKey(p.sourceId)
      if (d) dois.add(d)
    }

    const candidateTitles: string[] = []
    const pushTitle = (t: string | null | undefined) => {
      const s = t?.trim()
      if (s && !candidateTitles.includes(s)) candidateTitles.push(s)
    }
    pushTitle(p.title)
    pushTitle(cleanTitle)
    pushTitle(hydrated?.officialTitle)
    pushTitle(pageOne.candidateTitle)

    // Short single-token method acronym filenames (e.g. "01_SDEdit_2108.01073" -> "sdedit")
    const shortAcronymTokens = new Set<string>()
    const normClean = normalizeTitleForCompare(cleanTitle)
    if (normClean.length >= 4 && !normClean.includes(' ')) {
      shortAcronymTokens.add(normClean)
    }

    return {
      paperId: p.id,
      scholarInboxId: hydrated?.scholarInboxId ?? null,
      arxivIds,
      dois,
      candidateTitles,
      shortAcronymTokens,
      authors: hydrated?.authors?.length ? hydrated.authors : p.authors,
      normalizedPageOneText: pageOne.normalizedHeadText
    }
  })
}

export function findMatchingLocalPaperIds(
  item: DiscoveryPaperItem,
  matchIndex: LocalPaperMatchEntry[]
): string[] {
  const itemArxiv = cleanArxivKey(item.arxivId)
  const itemDoi = cleanDoiKey(item.doi)
  const normItemTitle = normalizeTitleForCompare(item.title)
  const { prefix: itemPrefix, core: itemCoreRaw } = stripTitleAcronymPrefix(item.title)
  const normItemCore = normalizeTitleForCompare(itemCoreRaw)

  const matchedIds: string[] = []
  for (const entry of matchIndex) {
    let matched = false
    if (item.scholarInboxId && entry.scholarInboxId && item.scholarInboxId === entry.scholarInboxId) {
      matched = true
    } else if (itemArxiv && entry.arxivIds.has(itemArxiv)) {
      matched = true
    } else if (itemDoi && entry.dois.has(itemDoi)) {
      matched = true
    } else if (itemPrefix && entry.shortAcronymTokens.has(itemPrefix)) {
      matched = true
    } else {
      for (const localTitle of entry.candidateTitles) {
        if (areTitlesSamePaper(item.title, localTitle, item.authors, entry.authors)) {
          matched = true
          break
        }
      }
      // Arbitrarily renamed local PDF fallback: verify authentic core title appears in PDF Page 1 text
      if (!matched && entry.normalizedPageOneText) {
        if (normItemCore.length >= 24 && entry.normalizedPageOneText.includes(normItemCore)) {
          matched = true
        } else if (normItemTitle.length >= 24 && entry.normalizedPageOneText.includes(normItemTitle)) {
          matched = true
        }
      }
    }

    if (matched) {
      matchedIds.push(entry.paperId)
    }
  }
  return matchedIds
}

export function annotateDiscoveryLibraryMatches(
  items: DiscoveryPaperItem[],
  papers: PaperRecord[],
  hydratedByPaperId?: Map<string, HydratedSeedMetadata>,
  headPagesMap?: Map<string, string>
): DiscoveryPaperItem[] {
  if (items.length === 0 || papers.length === 0) return items
  const matchIndex = buildLocalPaperMatchIndex(papers, hydratedByPaperId, headPagesMap)
  return items.map((item) => {
    const matchedIds = findMatchingLocalPaperIds(item, matchIndex)
    if (matchedIds.length === 0) return item
    const merged = Array.from(
      new Set([
        ...(item.matchedLibraryPaperIds ?? []),
        ...(item.existingPaperId ? [item.existingPaperId] : []),
        ...matchedIds
      ])
    )
    return {
      ...item,
      existingPaperId: item.existingPaperId ?? merged[0] ?? null,
      matchedLibraryPaperIds: merged
    }
  })
}

function isItemDismissed(
  item: DiscoveryPaperItem,
  dismissedKeys: Set<string>,
  dismissedScholarIds: Set<string>,
  dismissedTitles?: string[]
): boolean {
  if (dismissedKeys.has(item.key)) return true
  if (item.scholarInboxId && dismissedScholarIds.has(item.scholarInboxId)) return true
  if (dismissedTitles && dismissedTitles.length > 0) {
    for (const dTitle of dismissedTitles) {
      if (areTitlesSamePaper(item.title, dTitle)) {
        return true
      }
    }
  }
  return false
}

function titleOverlapSimilarity(a: string, b: string): number {
  const toksA = new Set(tokenizeAcademicText(a))
  const toksB = new Set(tokenizeAcademicText(b))
  if (toksA.size === 0 || toksB.size === 0) return 0
  let inter = 0
  for (const t of toksA) {
    if (toksB.has(t)) inter += 1
  }
  return inter / Math.max(toksA.size, toksB.size)
}

function addWeightedTerms(
  target: Map<string, number>,
  text: string | null | undefined,
  weight: number
): void {
  if (!text || weight <= 0) return
  const tokens = tokenizeAcademicText(text)
  for (const tok of tokens) {
    target.set(tok, (target.get(tok) ?? 0) + weight)
  }
}

function sublinearNormalizeMap(raw: Map<string, number>): { weights: Map<string, number>; norm: number } {
  const weights = new Map<string, number>()
  let normSq = 0
  for (const [term, val] of raw.entries()) {
    if (val <= 0) continue
    const damped = 1 + Math.log(val)
    weights.set(term, damped)
    normSq += damped * damped
  }
  return { weights, norm: Math.sqrt(normSq) }
}

function buildCandidateVector(item: DiscoveryPaperItem): {
  weights: Map<string, number>
  norm: number
} {
  const raw = new Map<string, number>()
  addWeightedTerms(raw, item.title, 3.0)
  addWeightedTerms(raw, item.abstract, 1.6)
  if (item.venue) addWeightedTerms(raw, item.venue, 0.8)
  return sublinearNormalizeMap(raw)
}

function cosineSimilarity(
  a: Map<string, number>,
  normA: number,
  b: Map<string, number>,
  normB: number
): { score: number; shared: Array<{ term: string; contrib: number }> } {
  if (normA <= 0 || normB <= 0) return { score: 0, shared: [] }
  let dot = 0
  const shared: Array<{ term: string; contrib: number }> = []
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  for (const [term, val] of smaller.entries()) {
    const other = larger.get(term)
    if (other !== undefined) {
      const contrib = val * other
      dot += contrib
      shared.push({ term, contrib })
    }
  }
  return { score: dot / (normA * normB), shared }
}

export function resolveScopeKey(projectId?: string | null): string {
  return projectId && projectId.trim() ? projectId.trim() : '__root__'
}

export function selectRecentReadingSeeds(params: {
  papers: PaperRecord[]
  threadSignals: Map<string, PaperThreadSignal>
  projectId?: string | null
  folderId?: string | null
  projectName?: string | null
  folderName?: string | null
  excludedSeedIds?: string[]
  now?: number
}): {
  scopeKey: string
  scopeLabel: string
  allSeeds: WeightedSeedDoc[]
  activeSeeds: WeightedSeedDoc[]
} {
  const now = params.now ?? Date.now()
  const scopeKey = resolveScopeKey(params.projectId)
  const excludedSet = new Set(params.excludedSeedIds ?? [])

  // Strict scope isolation:
  // Inside a project/folder, never mix papers from other projects.
  // Only fall back to full library when at root or when the current project is completely empty.
  let pool: PaperRecord[] = []
  let scopeLabel = '全库近读'

  if (params.projectId) {
    if (params.folderId) {
      const inFolder = params.papers.filter(
        (p) => p.projectId === params.projectId && p.folderId === params.folderId
      )
      if (inFolder.length > 0) {
        pool = inFolder
        scopeLabel = params.folderName
          ? `${params.projectName || '当前项目'} / ${params.folderName}`
          : params.projectName || '当前文件夹'
      }
    }
    if (pool.length === 0) {
      const inProject = params.papers.filter((p) => p.projectId === params.projectId)
      if (inProject.length > 0) {
        pool = inProject
        scopeLabel = params.projectName || '当前项目'
      }
    }
  }

  if (pool.length === 0) {
    pool = params.papers
    scopeLabel = '全库近读'
  }

  const scored: WeightedSeedDoc[] = pool.map((paper) => {
    const signal = params.threadSignals.get(paper.id) ?? { threadCount: 0, excerpts: [] }
    const refTs = paper.lastReadAt ?? paper.createdAt
    const deltaDays = Math.max(0, (now - refTs) / 86_400_000)
    const recency = Math.exp((-Math.LN2 * deltaDays) / SEED_HALF_LIFE_DAYS)
    const progressRatio =
      paper.pageCount > 0 ? Math.min(1, Math.max(0, paper.lastReadPage / paper.pageCount)) : 0
    const hasDigest = Boolean(paper.digest)
    const depth =
      1 +
      0.55 * Math.log1p(signal.threadCount) +
      (progressRatio > 0.2 ? 0.35 : 0) +
      (hasDigest ? 0.25 : 0)
    // Slight bonus if the user actually opened the paper (lastReadAt present) vs just imported
    const readBonus = paper.lastReadAt ? 1.15 : 0.85
    const weight = Number((recency * depth * readBonus).toFixed(4))

    return {
      paper,
      weight,
      excluded: excludedSet.has(paper.id),
      threadCount: signal.threadCount,
      progressRatio: Number(progressRatio.toFixed(2)),
      hasDigest,
      excerpts: signal.excerpts
    }
  })

  scored.sort((a, b) => b.weight - a.weight)
  const displaySeeds = scored.slice(0, MAX_DISPLAY_SEEDS)
  const activeSeeds = displaySeeds.filter((s) => !s.excluded).slice(0, MAX_ACTIVE_SEEDS)

  return {
    scopeKey,
    scopeLabel,
    allSeeds: displaySeeds,
    activeSeeds
  }
}

const VENUE_YEAR_SUFFIX_RE =
  /\b(?:CVPR|ICCV|ECCV|NeurIPS|NIPS|ICML|ICLR|ACL|EMNLP|NAACL|AAAI|IJCAI|SIGGRAPH|WACV|CORL|RSS|ICRA|IROS|KDD|WWW|MICCAI|TPAMI|TMLR|arXiv)[_\s-]*(?:19|20)?\d{2,4}\b/gi

/**
 * Strips local filename ordering prefixes, embedded arXiv IDs, BabelDOC translation suffixes,
 * and venue/year tags (e.g. "03_Blended_Latent_Diffusion_2206.02779" -> "Blended Latent Diffusion").
 */
export function extractSeedCleanIdentity(
  paper: Pick<PaperRecord, 'title' | 'sourceType' | 'sourceId'>
): { cleanTitle: string; embeddedArxivId: string | null } {
  const raw = (paper.title ?? '').trim()
  let embeddedArxivId: string | null = null
  if (paper.sourceType === 'arxiv' && paper.sourceId) {
    embeddedArxivId = paper.sourceId.trim().toLowerCase().replace(/v\d+$/i, '')
  } else {
    const m = raw.match(/(?:^|[^0-9])(\d{4}\.\d{4,5})(?:v\d+)?(?:[^0-9]|$)/i)
    if (m?.[1]) embeddedArxivId = m[1].toLowerCase()
  }

  const cleaned = raw
    .replace(/\.pdf$/i, '')
    .replace(/\.(?:zh[-_]?cn|en[-_]?us)(?:\.(?:mono|dual))?$/i, '')
    .replace(/\.(?:mono|dual)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/^(?:\[?\d{1,3}\]?|[A-Za-z]\d{1,2})[\s.-]+/, '')
    .replace(/(?:^|[\s.-])\d{4}\.\d{4,5}(?:v\d+)?(?=[\s.-]|$)/gi, ' ')
    .replace(VENUE_YEAR_SUFFIX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return {
    cleanTitle: cleaned || raw.replace(/[_]+/g, ' ').trim(),
    embeddedArxivId
  }
}

export function applyCachedSeedMetadata(
  seeds: WeightedSeedDoc[],
  db: PaperLensDatabase
): WeightedSeedDoc[] {
  return seeds.map((seed) => {
    if (seed.hydrated) return seed
    const cached = db.getScholarInboxSeedMetadata(seed.paper.id)
    if (!cached) return seed
    return {
      ...seed,
      hydrated: {
        scholarInboxId: cached.scholarInboxId,
        officialTitle: cached.officialTitle,
        officialAbstract: cached.officialAbstract,
        authors: cached.authors,
        arxivId: cached.arxivId
      }
    }
  })
}

function matchesCleanedSeedCandidate(
  cand: DiscoveryPaperItem,
  cleanTitle: string,
  embeddedArxivId: string | null
): boolean {
  if (embeddedArxivId && cand.arxivId) {
    const candArxiv = cand.arxivId.trim().toLowerCase().replace(/v\d+$/i, '')
    if (candArxiv === embeddedArxivId) return true
  }
  const normClean = normalizeTitleForCompare(cleanTitle)
  const normCand = normalizeTitleForCompare(cand.title)
  if (!normClean || !normCand) return false
  if (normCand === normClean) return true
  // Prefix / acronym match: e.g., "RePaint" -> "RePaint: Inpainting using...", "SDEdit" -> "SDEdit: Guided..."
  if (normClean.length >= 4 && (normCand.startsWith(`${normClean} `) || normCand.startsWith(normClean))) {
    return true
  }
  // Hyphen/space acronym match: e.g., "I JEPA" -> "I-JEPA" or contains exact acronym token
  const compactClean = normClean.replace(/\s+/g, '')
  const compactCand = normCand.replace(/\s+/g, '')
  if (compactClean.length >= 5 && compactCand.includes(compactClean)) {
    return true
  }
  return titleOverlapSimilarity(cleanTitle, cand.title) >= 0.55
}

/**
 * Hydrates local seed papers (especially local PDFs with noisy filenames and empty abstracts)
 * using Scholar Inbox /api/search, caching official English title + abstract + scholarInboxId
 * in SQLite so subsequent calls are instant (0 network requests).
 */
export async function hydrateSeedsWithScholarInbox(params: {
  seeds: WeightedSeedDoc[]
  client: ScholarInboxClient
  db: PaperLensDatabase
  headPagesMap?: Map<string, string>
  maxToHydrate?: number
}): Promise<WeightedSeedDoc[]> {
  const withCache = applyCachedSeedMetadata(params.seeds, params.db)
  const limit = params.maxToHydrate ?? 5

  const hydrateOne = async (seed: WeightedSeedDoc): Promise<WeightedSeedDoc> => {
    if (seed.hydrated?.scholarInboxId && seed.hydrated.officialAbstract.length >= 60) {
      return seed
    }
    const { cleanTitle, embeddedArxivId } = extractSeedCleanIdentity(seed.paper)
    const pageOne = extractPageOneIdentity(params.headPagesMap?.get(seed.paper.id))
    const effectiveArxivId = embeddedArxivId ?? pageOne.arxivIds[0] ?? null

    // Build ordered candidate queries: cleaned filename (if English) -> PDF Page 1 extracted English title
    const candidateQueries: string[] = []
    const pushQuery = (q: string | null | undefined) => {
      const s = q?.trim()
      if (!s) return
      const enTokens = tokenizeAcademicText(s).filter((t) => /^[a-z0-9-]+$/i.test(t))
      if (enTokens.length === 0) return
      if (!candidateQueries.some((prev) => normalizeTitleForCompare(prev) === normalizeTitleForCompare(s))) {
        candidateQueries.push(s)
      }
    }
    pushQuery(cleanTitle)
    pushQuery(pageOne.candidateTitle)

    if (candidateQueries.length === 0) return seed

    for (const queryTitle of candidateQueries) {
      try {
        const results = await params.client.search({
          query: queryTitle,
          mode: 'keyword',
          limit: 5
        })
        const matched = results.find(
          (c) =>
            matchesCleanedSeedCandidate(c, queryTitle, effectiveArxivId) ||
            areTitlesSamePaper(c.title, queryTitle, c.authors, seed.paper.authors)
        )
        if (!matched) continue

        const meta: HydratedSeedMetadata = {
          scholarInboxId: matched.scholarInboxId ?? null,
          officialTitle: matched.title,
          officialAbstract: matched.abstract || seed.paper.abstract || '',
          authors: matched.authors.length > 0 ? matched.authors : seed.paper.authors,
          arxivId: matched.arxivId ?? effectiveArxivId
        }
        params.db.saveScholarInboxSeedMetadata(seed.paper.id, meta)
        return { ...seed, hydrated: meta }
      } catch {
        // Try next fallback query (e.g. Page 1 extracted title)
      }
    }
    return seed
  }

  const head = await Promise.all(withCache.slice(0, limit).map(hydrateOne))
  return [...head, ...withCache.slice(limit)]
}

function getEffectiveSeedTitle(seed: WeightedSeedDoc): string {
  if (seed.hydrated?.officialTitle) return seed.hydrated.officialTitle
  return extractSeedCleanIdentity(seed.paper).cleanTitle
}

function getEffectiveSeedAbstract(seed: WeightedSeedDoc): string {
  if (seed.hydrated?.officialAbstract) return seed.hydrated.officialAbstract
  return seed.paper.abstract || ''
}

function getEffectiveSeedAuthors(seed: WeightedSeedDoc): string[] {
  if (seed.hydrated?.authors && seed.hydrated.authors.length > 0) return seed.hydrated.authors
  return seed.paper.authors
}

export function buildPositiveProfileFromSeeds(params: {
  scopeKey: string
  scopeLabel: string
  allSeeds: WeightedSeedDoc[]
  activeSeeds: WeightedSeedDoc[]
}): PositiveReadingProfile {
  const { scopeKey, scopeLabel, allSeeds, activeSeeds } = params
  const aggregateRaw = new Map<string, number>()
  const authorKeys = new Set<string>()
  const perSeedVectors: PositiveReadingProfile['perSeedVectors'] = []

  const maxSeedWeight = activeSeeds.reduce((m, s) => Math.max(m, s.weight), 0) || 1

  for (const seed of activeSeeds) {
    const scale = Math.max(0.2, seed.weight / maxSeedWeight)
    const seedRaw = new Map<string, number>()

    const effTitle = getEffectiveSeedTitle(seed)
    const effAbstract = getEffectiveSeedAbstract(seed)
    const effAuthors = getEffectiveSeedAuthors(seed)

    addWeightedTerms(seedRaw, effTitle, 3.0)
    if (seed.paper.digest) {
      addWeightedTerms(seedRaw, seed.paper.digest.method, 2.4)
      addWeightedTerms(seedRaw, seed.paper.digest.tldr, 2.0)
      addWeightedTerms(seedRaw, seed.paper.digest.problem, 1.5)
      if (seed.paper.digest.keyContributions.length > 0) {
        addWeightedTerms(seedRaw, seed.paper.digest.keyContributions.join(' '), 1.6)
      }
    }
    addWeightedTerms(seedRaw, effAbstract, 2.0)
    if (seed.paper.tags.length > 0) {
      addWeightedTerms(seedRaw, seed.paper.tags.join(' '), 1.5)
    }
    // PaperLens superpower: user's actual AI breakdown excerpts capture exact technical points
    if (seed.excerpts.length > 0) {
      addWeightedTerms(seedRaw, seed.excerpts.join(' '), 2.4)
    }

    const seedNormed = sublinearNormalizeMap(seedRaw)
    perSeedVectors.push({
      paperId: seed.paper.id,
      title: effTitle,
      weights: seedNormed.weights,
      norm: seedNormed.norm
    })

    for (const [term, w] of seedNormed.weights.entries()) {
      aggregateRaw.set(term, (aggregateRaw.get(term) ?? 0) + w * scale)
    }
    for (const author of effAuthors) {
      const key = normalizeAuthorKey(author)
      if (key.length >= 3) authorKeys.add(key)
    }
  }

  let normSq = 0
  let maxTermWeight = 0
  const englishTermWeights = new Map<string, number>()
  let englishNormSq = 0
  for (const [term, w] of aggregateRaw.entries()) {
    normSq += w * w
    if (w > maxTermWeight) maxTermWeight = w
    if (/^[a-z0-9-]+$/i.test(term)) {
      englishTermWeights.set(term, w)
      englishNormSq += w * w
    }
  }

  const sortedTerms = Array.from(aggregateRaw.entries()).sort((a, b) => {
    const aEn = /^[a-z0-9-]+$/i.test(a[0]) ? 1 : 0
    const bEn = /^[a-z0-9-]+$/i.test(b[0]) ? 1 : 0
    if (aEn !== bEn) return bEn - aEn
    return b[1] - a[1]
  })
  const topKeywords = sortedTerms
    .filter(([t]) => t.length >= 3)
    .slice(0, 6)
    .map(([t]) => t)

  return {
    scopeKey,
    scopeLabel,
    allSeeds,
    activeSeeds,
    termWeights: aggregateRaw,
    termNorm: Math.sqrt(normSq),
    englishTermWeights,
    englishTermNorm: Math.sqrt(englishNormSq),
    maxTermWeight,
    authorKeys,
    perSeedVectors,
    topKeywords
  }
}

function matchCandidateToProfile(
  candVec: { weights: Map<string, number>; norm: number },
  profile: PositiveReadingProfile
): { score: number; shared: Array<{ term: string; contrib: number }> } {
  // Use the English sub-vector when matching English candidates so mixed Chinese/BabelDOC papers
  // in the same project never dilute English cosine similarity scores.
  let hasCjk = false
  for (const term of candVec.weights.keys()) {
    if (/[\u4e00-\u9fa5]/.test(term)) {
      hasCjk = true
      break
    }
  }
  if (!hasCjk && profile.englishTermNorm > 0) {
    return cosineSimilarity(
      candVec.weights,
      candVec.norm,
      profile.englishTermWeights,
      profile.englishTermNorm
    )
  }
  return cosineSimilarity(candVec.weights, candVec.norm, profile.termWeights, profile.termNorm)
}

export function buildAnchorSummary(
  profile: PositiveReadingProfile,
  usedLlmQuery = false
): ScholarInboxAnchorSummary {
  const seeds: ScholarInboxSeedInfo[] = profile.allSeeds.map((s) => ({
    paperId: s.paper.id,
    title: s.paper.title,
    weight: s.weight,
    excluded: s.excluded,
    threadCount: s.threadCount,
    progressRatio: s.progressRatio,
    hasDigest: s.hasDigest
  }))
  return {
    scopeKey: profile.scopeKey,
    scopeLabel: profile.scopeLabel,
    seeds,
    topKeywords: profile.topKeywords,
    usedLlmQuery
  }
}

/**
 * Soft-decayed negative term extractor:
 * - Off-topic difference terms (not in positive profile): 1.0x full weight
 * - Low-frequency positive terms (0 < r < 0.35): gentle soft penalty 0.25 * (1 - r / 0.35)
 * - High-frequency core positive terms (r >= 0.35): 0 penalty (strictly protected)
 */
export function extractSoftDecayedNegativeTerms(
  dismissedItem: DiscoveryPaperItem,
  positiveProfile: PositiveReadingProfile | null
): Record<string, number> {
  const { weights: disWeights } = buildCandidateVector(dismissedItem)
  const maxPos = positiveProfile?.maxTermWeight ?? 0
  const scored: Array<[string, number]> = []

  for (const [term, disW] of disWeights.entries()) {
    if (term.length < 3) continue
    const posW = positiveProfile?.termWeights.get(term) ?? 0
    let factor = 1.0
    if (posW > 0 && maxPos > 0) {
      const ratio = posW / maxPos
      if (ratio >= CORE_POSITIVE_PROTECTION_RATIO) {
        factor = 0
      } else {
        factor = 0.25 * (1 - ratio / CORE_POSITIVE_PROTECTION_RATIO)
      }
    }
    const negW = disW * factor
    if (negW > 0.05) {
      scored.push([term, Number(negW.toFixed(4))])
    }
  }

  scored.sort((a, b) => b[1] - a[1])
  const result: Record<string, number> = {}
  for (const [term, weight] of scored.slice(0, 20)) {
    result[term] = weight
  }
  return result
}

export function buildDecayedNegativeVector(
  records: NegativeScopeRecord[],
  now = Date.now()
): { weights: Map<string, number>; norm: number } {
  const agg = new Map<string, number>()
  for (const rec of records) {
    const deltaDays = Math.max(0, (now - rec.createdAt) / 86_400_000)
    const decay = Math.exp((-Math.LN2 * deltaDays) / NEGATIVE_HALF_LIFE_DAYS)
    if (decay < 0.05) continue
    for (const [term, w] of Object.entries(rec.terms)) {
      if (typeof w !== 'number' || w <= 0) continue
      agg.set(term, (agg.get(term) ?? 0) + w * decay)
    }
  }
  let normSq = 0
  for (const w of agg.values()) normSq += w * w
  return { weights: agg, norm: Math.sqrt(normSq) }
}

export function computeNegativePenalty(
  candidate: { weights: Map<string, number>; norm: number },
  negativeVec: { weights: Map<string, number>; norm: number }
): number {
  if (negativeVec.norm <= 0 || candidate.norm <= 0) return 0
  const { score } = cosineSimilarity(
    candidate.weights,
    candidate.norm,
    negativeVec.weights,
    negativeVec.norm
  )
  return Math.min(NEGATIVE_MAX_PENALTY, Number((score * 0.5).toFixed(4)))
}

function normalizeCloudScores(items: DiscoveryPaperItem[]): number[] {
  if (items.length === 0) return []
  const rawVals = items.map((it) => it.relevanceScore ?? it.hypeScore ?? null)
  const finite = rawVals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (finite.length >= Math.max(2, Math.floor(items.length / 2))) {
    const min = Math.min(...finite)
    const max = Math.max(...finite)
    const span = max - min
    return rawVals.map((v, idx) => {
      if (v === null) return Math.max(0.1, 1 - idx / Math.max(1, items.length))
      if (span <= 1e-6) return 0.75
      return Math.max(0, Math.min(1, (v - min) / span))
    })
  }
  // Fallback to smooth cloud rank score
  return items.map((_, idx) => 1 - (idx / Math.max(1, items.length)) * 0.75)
}

export function rerankByRecentReading(params: {
  items: DiscoveryPaperItem[]
  profile: PositiveReadingProfile
  negativeRecords: NegativeScopeRecord[]
  dismissedKeys: Set<string>
  dismissedScholarIds?: Set<string>
  dismissedTitles?: string[]
  mode: ScholarInboxSortMode
  now?: number
}): DiscoveryPaperItem[] {
  const now = params.now ?? Date.now()
  const dismissedIds = params.dismissedScholarIds ?? new Set<string>()
  const deduped = deduplicateScholarInboxItems(params.items)
  const visible = deduped.filter(
    (it) => !isItemDismissed(it, params.dismissedKeys, dismissedIds, params.dismissedTitles)
  )
  if (visible.length === 0) return []

  const negVec = buildDecayedNegativeVector(params.negativeRecords, now)
  const cloudScores = normalizeCloudScores(visible)
  const top10Cutoff = Math.max(1, Math.ceil(visible.length * 0.1))

  const enriched = visible.map((item, idx) => {
    const candVec = buildCandidateVector(item)
    const penalty = computeNegativePenalty(candVec, negVec)

    let recentMatchScore = 0
    let recentMatchKeywords: string[] = []
    let recentMatchAnchorTitle: string | null = null

    if (params.profile.termNorm > 0) {
      const sim = matchCandidateToProfile(candVec, params.profile)
      let authorBoost = 0
      for (const a of item.authors) {
        if (params.profile.authorKeys.has(normalizeAuthorKey(a))) {
          authorBoost = Math.min(0.15, authorBoost + 0.08)
        }
      }
      recentMatchScore = Math.min(1, Number((sim.score + authorBoost).toFixed(4)))

      sim.shared.sort((a, b) => b.contrib - a.contrib)
      recentMatchKeywords = sim.shared
        .map((s) => s.term)
        .filter((t) => t.length >= 3)
        .slice(0, 2)

      // Identify best matching individual seed paper for explainability
      let bestSeedScore = 0
      for (const sv of params.profile.perSeedVectors) {
        const s = cosineSimilarity(candVec.weights, candVec.norm, sv.weights, sv.norm).score
        if (s > bestSeedScore) {
          bestSeedScore = s
          recentMatchAnchorTitle = sv.title
        }
      }
    }

    const netRecent = Math.max(0, recentMatchScore - penalty)
    const sCloud = cloudScores[idx] ?? 0.5
    let finalScore = 0.55 * sCloud + 0.45 * netRecent

    // Protect top 10% cloud recommendations against filter-bubble suppression
    // unless the user actively triggered strong negative feedback against this topic
    if (idx < top10Cutoff && penalty < 0.15) {
      finalScore = Math.max(finalScore, 0.85 * sCloud)
    } else if (penalty > 0) {
      // Ensure negative feedback noticeably pushes off-topic siblings down
      finalScore = Math.max(0, finalScore - penalty * 0.45)
    }

    const enrichedItem: DiscoveryPaperItem = {
      ...item,
      recentMatchScore: recentMatchScore > 0 ? Number(netRecent.toFixed(3)) : null,
      recentMatchKeywords: recentMatchKeywords.length > 0 ? recentMatchKeywords : undefined,
      recentMatchAnchorTitle: netRecent >= 0.12 ? recentMatchAnchorTitle : null
    }

    return { item: enrichedItem, finalScore, origIdx: idx }
  })

  if (params.mode === 'cloud') {
    return enriched.map((e) => e.item)
  }

  enriched.sort((a, b) => {
    if (Math.abs(b.finalScore - a.finalScore) > 1e-6) return b.finalScore - a.finalScore
    return a.origIdx - b.origIdx
  })
  return enriched.map((e) => e.item)
}

function buildHydratedMapFromSeeds(
  hydratedSeeds?: WeightedSeedDoc[],
  extraHydratedByPaperId?: Map<string, HydratedSeedMetadata>
): Map<string, HydratedSeedMetadata> {
  const map = new Map<string, HydratedSeedMetadata>(extraHydratedByPaperId ?? [])
  if (hydratedSeeds) {
    for (const s of hydratedSeeds) {
      if (s.hydrated) {
        map.set(s.paper.id, s.hydrated)
      }
    }
  }
  return map
}

function isItemInCurrentPapers(
  item: DiscoveryPaperItem,
  matchIndex: LocalPaperMatchEntry[],
  hydratedSeeds?: WeightedSeedDoc[]
): boolean {
  if (hydratedSeeds) {
    for (const seed of hydratedSeeds) {
      if (
        item.scholarInboxId &&
        seed.hydrated?.scholarInboxId &&
        item.scholarInboxId === seed.hydrated.scholarInboxId
      ) {
        return true
      }
      if (
        seed.hydrated?.officialTitle &&
        areTitlesSamePaper(item.title, seed.hydrated.officialTitle, item.authors, seed.hydrated.authors)
      ) {
        return true
      }
    }
  }
  return findMatchingLocalPaperIds(item, matchIndex).length > 0
}

export function rankAlignedSemanticResults(params: {
  items: DiscoveryPaperItem[]
  profile: PositiveReadingProfile
  negativeRecords: NegativeScopeRecord[]
  dismissedKeys: Set<string>
  dismissedScholarIds?: Set<string>
  dismissedTitles?: string[]
  currentLocationPapers: PaperRecord[]
  hydratedByPaperId?: Map<string, HydratedSeedMetadata>
  headPagesMap?: Map<string, string>
  rankingMode: ScholarInboxFreshnessMode
  timeWindow: ScholarInboxTimeWindow
  now?: number
}): DiscoveryPaperItem[] {
  const now = params.now ?? Date.now()
  const currentYear = new Date(now).getUTCFullYear()
  const dismissedIds = params.dismissedScholarIds ?? new Set<string>()
  const negVec = buildDecayedNegativeVector(params.negativeRecords, now)
  const hydratedMap = buildHydratedMapFromSeeds(params.profile.allSeeds, params.hydratedByPaperId)
  const localMatchIndex = buildLocalPaperMatchIndex(
    params.currentLocationPapers,
    hydratedMap,
    params.headPagesMap
  )

  const candidates = deduplicateScholarInboxItems(params.items).filter((it) => {
    if (isItemDismissed(it, params.dismissedKeys, dismissedIds, params.dismissedTitles)) {
      return false
    }
    if (isItemInCurrentPapers(it, localMatchIndex, params.profile.allSeeds)) {
      return false
    }
    return true
  })

  if (candidates.length === 0) return []

  const scored = candidates
    .map((item, idx) => {
      const candVec = buildCandidateVector(item)
      const penalty = computeNegativePenalty(candVec, negVec)
      const sim = matchCandidateToProfile(candVec, params.profile)
      let authorBoost = 0
      for (const a of item.authors) {
        if (params.profile.authorKeys.has(normalizeAuthorKey(a))) {
          authorBoost = Math.min(0.15, authorBoost + 0.08)
        }
      }
      const rawRecent = Math.min(1, sim.score + authorBoost)
      const netRecent = Math.max(0, rawRecent - penalty)

      sim.shared.sort((a, b) => b.contrib - a.contrib)
      const recentMatchKeywords = sim.shared
        .map((s) => s.term)
        .filter((t) => t.length >= 3)
        .slice(0, 2)

      let bestSeedScore = 0
      let recentMatchAnchorTitle: string | null = null
      for (const sv of params.profile.perSeedVectors) {
        const s = cosineSimilarity(candVec.weights, candVec.norm, sv.weights, sv.norm).score
        if (s > bestSeedScore) {
          bestSeedScore = s
          recentMatchAnchorTitle = sv.title
        }
      }

      const semanticRankScore = 1 - (idx / Math.max(1, candidates.length)) * 0.55
      const baseScore = 0.35 * semanticRankScore + 0.65 * netRecent - penalty * 0.45

      const paperYear = item.year
      const isRecentYear = paperYear !== null && paperYear >= currentYear - 1
      const isClassicHighMatch = netRecent >= CLASSIC_HIGH_MATCH_THRESHOLD

      // Respect explicit timeWindow filter, while keeping classic high-match papers when window is 'all'
      let passesWindow = true
      if (params.timeWindow === '6m') {
        passesWindow = paperYear === null || paperYear >= currentYear
      } else if (params.timeWindow === '1y') {
        passesWindow = paperYear === null || paperYear >= currentYear - 1 || isClassicHighMatch
      }

      let finalScore = baseScore
      if (params.rankingMode === 'freshness-boost') {
        // Modest freshness boost for recent papers, but classic papers with high technical match
        // (e.g. foundational methods matching user's deep breakdown excerpts) receive equal protection!
        if (isRecentYear) {
          finalScore += 0.1
        } else if (isClassicHighMatch) {
          finalScore += 0.1
        }
      }

      return {
        passesWindow,
        finalScore,
        item: {
          ...item,
          recentMatchScore: Number(netRecent.toFixed(3)),
          recentMatchKeywords: recentMatchKeywords.length > 0 ? recentMatchKeywords : undefined,
          recentMatchAnchorTitle: netRecent >= 0.1 ? recentMatchAnchorTitle : null
        }
      }
    })
    .filter((entry) => entry.passesWindow)

  scored.sort((a, b) => b.finalScore - a.finalScore)
  return scored.map((s) => s.item)
}

function extractEnglishTokens(text: string): string[] {
  return tokenizeAcademicText(text).filter((t) => /^[a-z][a-z0-9-]{2,}$/i.test(t))
}

export async function buildSemanticQueryFromSeeds(params: {
  seeds: WeightedSeedDoc[]
  db: PaperLensDatabase
  defaultTextProfile?: ModelProfile | null
  llmExtractImpl?: (prompt: string, profile: ModelProfile) => Promise<string>
}): Promise<{ query: string; usedLlm: boolean }> {
  if (params.seeds.length === 0) return { query: '', usedLlm: false }

  const englishSegments: string[] = []
  let englishTokenCount = 0

  for (const seed of params.seeds.slice(0, 5)) {
    const parts: string[] = []
    const effTitle = getEffectiveSeedTitle(seed)
    const effAbstract = getEffectiveSeedAbstract(seed)

    if (extractEnglishTokens(effTitle).length >= 1) {
      parts.push(effTitle)
    }
    if (effAbstract && extractEnglishTokens(effAbstract).length >= 4) {
      parts.push(effAbstract.slice(0, 280))
    } else if (seed.paper.digest?.method && extractEnglishTokens(seed.paper.digest.method).length >= 3) {
      parts.push(seed.paper.digest.method.slice(0, 220))
    }
    if (seed.excerpts.length > 0) {
      const enExcerpt = seed.excerpts
        .filter((e) => extractEnglishTokens(e).length >= 3)
        .slice(0, 2)
        .join(' ')
        .slice(0, 220)
      if (enExcerpt) parts.push(enExcerpt)
    }
    const joined = parts.join('. ').trim()
    if (joined) {
      englishSegments.push(joined)
      englishTokenCount += extractEnglishTokens(joined).length
    }
  }

  // Fast 0-Token path whenever English technical terms are sufficient
  if (englishTokenCount >= 6 && englishSegments.length > 0) {
    return {
      query: englishSegments.join('\n').slice(0, 1400),
      usedLlm: false
    }
  }

  // Pure-Chinese / BabelDOC-translated fallback: optional ~100-token LLM extraction with hash cache
  const seedHash = crypto
    .createHash('sha256')
    .update(params.seeds.map((s) => `${s.paper.id}:${s.paper.updatedAt}`).join('|'))
    .digest('hex')
    .slice(0, 20)

  const cached = params.db.getScholarInboxQueryCache(seedHash)
  if (cached) {
    return { query: cached, usedLlm: true }
  }

  if (params.defaultTextProfile) {
    const zhSummary = params.seeds
      .slice(0, 4)
      .map(
        (s, idx) =>
          `${idx + 1}. ${s.paper.title}${s.paper.digest?.method ? ` | 方法: ${s.paper.digest.method.slice(0, 120)}` : s.paper.abstract ? ` | 摘要: ${s.paper.abstract.slice(0, 120)}` : ''}`
      )
      .join('\n')

    const prompt = `Extract a concise English academic search query (10-18 English technical keywords/phrases, no explanation, plain single line) representing the research topics of these papers:\n${zhSummary}`

    try {
      let extracted = ''
      if (params.llmExtractImpl) {
        extracted = await params.llmExtractImpl(prompt, params.defaultTextProfile)
      } else {
        extracted = await completeQuickText({
          profile: params.defaultTextProfile,
          system:
            'You extract concise English academic search queries (10-18 keywords/phrases, single line, no explanation).',
          user: prompt,
          temperature: 0.1,
          maxTokens: 100
        })
      }
      const cleaned = extracted
        .replace(/^["'`]+|["'`]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (cleaned && extractEnglishTokens(cleaned).length >= 2) {
        params.db.saveScholarInboxQueryCache(seedHash, cleaned)
        return { query: cleaned, usedLlm: true }
      }
    } catch {
      // Fall through to raw title fallback
    }
  }

  const fallback = params.seeds
    .slice(0, 4)
    .map((s) => s.paper.title)
    .join('; ')
    .slice(0, 600)
  return { query: fallback, usedLlm: false }
}

export function recordPaperDismissal(params: {
  db: PaperLensDatabase
  item: DiscoveryPaperItem
  mode: ScholarInboxDismissMode
  profile: PositiveReadingProfile | null
  now?: number
}): ScholarInboxFeedbackSummary {
  const now = params.now ?? Date.now()
  const state = params.db.getScholarInboxFeedbackState()
  const scopeKey = params.profile?.scopeKey ?? '__root__'
  const scopeLabel = params.profile?.scopeLabel ?? '全库近读'

  let extractedTerms: Record<string, number> = {}
  if (params.mode === 'hide-and-downrank') {
    extractedTerms = extractSoftDecayedNegativeTerms(params.item, params.profile)
    const existingList = state.negativeByScope[scopeKey] ?? []
    const filtered = existingList.filter((r) => r.dismissedKey !== params.item.key)
    if (Object.keys(extractedTerms).length > 0) {
      filtered.push({
        dismissedKey: params.item.key,
        terms: extractedTerms,
        createdAt: now
      })
    }
    state.negativeByScope[scopeKey] = filtered.slice(-80)
  }

  const nextDismissed = state.dismissedPapers.filter((d) => d.key !== params.item.key)
  nextDismissed.unshift({
    key: params.item.key,
    title: params.item.title,
    scholarInboxId: params.item.scholarInboxId ?? null,
    mode: params.mode,
    scopeKey,
    scopeLabel,
    terms: Object.keys(extractedTerms).slice(0, 8),
    dismissedAt: now
  })
  state.dismissedPapers = nextDismissed.slice(0, 300)

  params.db.saveScholarInboxFeedbackState(state)
  return summarizeFeedbackState(state, now)
}

export function restoreDismissedPaper(
  db: PaperLensDatabase,
  key: string,
  now = Date.now()
): ScholarInboxFeedbackSummary {
  const state = db.getScholarInboxFeedbackState()
  state.dismissedPapers = state.dismissedPapers.filter((d) => d.key !== key)
  for (const scope of Object.keys(state.negativeByScope)) {
    state.negativeByScope[scope] = (state.negativeByScope[scope] ?? []).filter(
      (r) => r.dismissedKey !== key
    )
    if (state.negativeByScope[scope].length === 0) {
      delete state.negativeByScope[scope]
    }
  }
  db.saveScholarInboxFeedbackState(state)
  return summarizeFeedbackState(state, now)
}

export function clearScholarInboxFeedback(
  db: PaperLensDatabase,
  scopeKey?: string | null,
  now = Date.now()
): ScholarInboxFeedbackSummary {
  if (!scopeKey) {
    const empty = { dismissedPapers: [], negativeByScope: {} }
    db.saveScholarInboxFeedbackState(empty)
    return summarizeFeedbackState(empty, now)
  }
  const state = db.getScholarInboxFeedbackState()
  delete state.negativeByScope[scopeKey]
  state.dismissedPapers = state.dismissedPapers.filter((d) => d.scopeKey !== scopeKey)
  db.saveScholarInboxFeedbackState(state)
  return summarizeFeedbackState(state, now)
}

export function summarizeFeedbackState(
  state: {
    dismissedPapers: ScholarInboxFeedbackSummary['dismissedPapers']
    negativeByScope: Record<string, NegativeScopeRecord[]>
  },
  now = Date.now()
): ScholarInboxFeedbackSummary {
  let activeNegativeScopeCount = 0
  let activeNegativeTermCount = 0
  for (const records of Object.values(state.negativeByScope)) {
    const vec = buildDecayedNegativeVector(records, now)
    if (vec.weights.size > 0) {
      activeNegativeScopeCount += 1
      activeNegativeTermCount += vec.weights.size
    }
  }
  return {
    dismissedPapers: state.dismissedPapers,
    activeNegativeScopeCount,
    activeNegativeTermCount
  }
}

export interface DualAlignedRecallResult {
  items: DiscoveryPaperItem[]
  usedLlmQuery: boolean
  neuralNeighborCount: number
  semanticSearchCount: number
}

/**
 * Dual-channel neural recall for「贴合近读」:
 * - Channel A: Per-seed native GTE-Large nearest neighbors (`GET /api/get_similar_papers?paper_id=...`)
 *   with multi-seed consensus bonus when a candidate sits near 2+ recent papers.
 * - Channel B: Rich full-abstract semantic search (`POST /api/search`, mode='semantic')
 *   using hydrated official English titles + abstracts + breakdown excerpts.
 * Fuses both channels, applies per-project soft-decayed negative feedback, filters already-read
 * local papers (even with noisy filenames), and honors freshness/classic-protection settings.
 */
export async function fetchAlignedRecommendations(params: {
  client: ScholarInboxClient
  db: PaperLensDatabase
  profile: PositiveReadingProfile
  negativeRecords: NegativeScopeRecord[]
  dismissedKeys: Set<string>
  dismissedScholarIds: Set<string>
  dismissedTitles?: string[]
  currentLocationPapers: PaperRecord[]
  hydratedByPaperId?: Map<string, HydratedSeedMetadata>
  headPagesMap?: Map<string, string>
  rankingMode: ScholarInboxFreshnessMode
  timeWindow: ScholarInboxTimeWindow
  defaultTextProfile?: ModelProfile | null
  limit?: number
  now?: number
}): Promise<DualAlignedRecallResult> {
  const now = params.now ?? Date.now()
  const currentYear = new Date(now).getUTCFullYear()
  const limit = params.limit ?? 30
  const negVec = buildDecayedNegativeVector(params.negativeRecords, now)

  const activeSeeds = params.profile.activeSeeds
  const maxSeedWeight = activeSeeds.reduce((m, s) => Math.max(m, s.weight), 0) || 1
  const hydratedSeedsWithId = activeSeeds
    .filter((s) => Boolean(s.hydrated?.scholarInboxId))
    .slice(0, 4)

  // Channel A (GTE-Large neural neighbors) & Channel B (rich semantic query) in parallel
  const queryPromise = buildSemanticQueryFromSeeds({
    seeds: activeSeeds,
    db: params.db,
    defaultTextProfile: params.defaultTextProfile
  })

  const neuralSettledPromise = Promise.allSettled(
    hydratedSeedsWithId.map(async (seed) => {
      const neighbors = await params.client.getSimilarPapers(seed.hydrated!.scholarInboxId!, 12)
      return { seed, neighbors }
    })
  )

  const { query, usedLlm } = await queryPromise
  const [neuralSettled, semanticSettled] = await Promise.all([
    neuralSettledPromise,
    query.trim()
      ? params.client
          .search({ query, mode: 'semantic', limit: 35 })
          .then((items) => ({ ok: true as const, items }))
          .catch((err) => ({ ok: false as const, err }))
      : Promise.resolve({ ok: true as const, items: [] as DiscoveryPaperItem[] })
  ])

  // Propagate sessionExpired cleanly if semantic search threw it
  if (
    !semanticSettled.ok &&
    semanticSettled.err &&
    typeof semanticSettled.err === 'object' &&
    'sessionExpired' in semanticSettled.err &&
    (semanticSettled.err as { sessionExpired?: boolean }).sessionExpired
  ) {
    throw semanticSettled.err
  }

  interface CandidateFusion {
    item: DiscoveryPaperItem
    neuralScore: number
    neuralHitCount: number
    neuralAnchorTitle: string | null
    semanticScore: number
    semanticHit: boolean
  }

  const fusedList: CandidateFusion[] = []
  let neuralNeighborCount = 0

  for (const settled of neuralSettled) {
    if (settled.status !== 'fulfilled') continue
    const { seed, neighbors } = settled.value
    const seedWeightScale = 0.75 + 0.25 * (seed.weight / maxSeedWeight)
    const seedTitle = getEffectiveSeedTitle(seed)

    neighbors.forEach((cand, idx) => {
      neuralNeighborCount += 1
      // Top GTE-Large neural neighbor ~ 0.92, tapering smoothly to ~ 0.68
      const rankScore = (0.92 - (idx / Math.max(1, neighbors.length)) * 0.24) * seedWeightScale
      const existing = fusedList.find((e) => areDiscoveryItemsSamePaper(e.item, cand))
      if (existing) {
        existing.item = mergeDuplicatePaperItems(existing.item, cand)
        existing.neuralHitCount += 1
        if (rankScore > existing.neuralScore) {
          existing.neuralScore = rankScore
          existing.neuralAnchorTitle = seedTitle
        }
      } else {
        fusedList.push({
          item: cand,
          neuralScore: rankScore,
          neuralHitCount: 1,
          neuralAnchorTitle: seedTitle,
          semanticScore: 0,
          semanticHit: false
        })
      }
    })
  }

  const semanticItems = semanticSettled.ok ? semanticSettled.items : []
  semanticItems.forEach((cand, idx) => {
    // Scholar Inbox /api/search (mode='semantic') returns `similarity` (0-100) in `relevanceScore`
    let semScore = 0
    if (typeof cand.relevanceScore === 'number' && Number.isFinite(cand.relevanceScore)) {
      semScore =
        cand.relevanceScore > 1 ? Math.min(1, cand.relevanceScore / 100) : Math.max(0, cand.relevanceScore)
    } else {
      semScore = 0.78 - (idx / Math.max(1, semanticItems.length)) * 0.28
    }

    const existing = fusedList.find((e) => areDiscoveryItemsSamePaper(e.item, cand))
    if (existing) {
      existing.semanticHit = true
      existing.semanticScore = Math.max(existing.semanticScore, semScore)
      existing.item = mergeDuplicatePaperItems(existing.item, cand)
    } else {
      fusedList.push({
        item: cand,
        neuralScore: 0,
        neuralHitCount: 0,
        neuralAnchorTitle: null,
        semanticScore: semScore,
        semanticHit: true
      })
    }
  })

  const hydratedMap = buildHydratedMapFromSeeds(params.profile.allSeeds, params.hydratedByPaperId)
  const localMatchIndex = buildLocalPaperMatchIndex(
    params.currentLocationPapers,
    hydratedMap,
    params.headPagesMap
  )

  const scored = fusedList
    .filter(({ item }) => {
      if (
        isItemDismissed(
          item,
          params.dismissedKeys,
          params.dismissedScholarIds,
          params.dismissedTitles
        )
      ) {
        return false
      }
      if (isItemInCurrentPapers(item, localMatchIndex, params.profile.allSeeds)) {
        return false
      }
      return true
    })
    .map((entry) => {
      const { item } = entry
      const candVec = buildCandidateVector(item)
      const penalty = computeNegativePenalty(candVec, negVec)
      const sim = matchCandidateToProfile(candVec, params.profile)
      let authorBoost = 0
      for (const a of item.authors) {
        if (params.profile.authorKeys.has(normalizeAuthorKey(a))) {
          authorBoost = Math.min(0.15, authorBoost + 0.08)
        }
      }
      const lexicalScore = Math.min(1, sim.score + authorBoost)

      sim.shared.sort((a, b) => b.contrib - a.contrib)
      const recentMatchKeywords = sim.shared
        .map((s) => s.term)
        .filter((t) => t.length >= 3)
        .slice(0, 2)

      let anchorTitle = entry.neuralAnchorTitle
      if (!anchorTitle) {
        let bestSeedScore = 0
        for (const sv of params.profile.perSeedVectors) {
          const s = cosineSimilarity(candVec.weights, candVec.norm, sv.weights, sv.norm).score
          if (s > bestSeedScore) {
            bestSeedScore = s
            anchorTitle = sv.title
          }
        }
      }

      const dualHit = entry.neuralHitCount > 0 && entry.semanticHit
      const multiSeedBonus = entry.neuralHitCount > 1 ? Math.min(0.12, (entry.neuralHitCount - 1) * 0.07) : 0
      const dualBonus = dualHit ? 0.08 : 0

      // Calibrated unified relevance score in [0, 0.98]:
      // Respects strong GTE-Large neural neighbor signal, Scholar Inbox semantic similarity,
      // and hydrated full-abstract lexical overlap.
      const baseSignal =
        entry.neuralHitCount > 0 && entry.semanticHit
          ? 0.45 * entry.neuralScore + 0.35 * entry.semanticScore + 0.2 * lexicalScore
          : entry.neuralHitCount > 0
            ? 0.72 * entry.neuralScore + 0.28 * lexicalScore
            : 0.65 * entry.semanticScore + 0.35 * lexicalScore

      const calibratedMatch = Math.max(
        0,
        Math.min(0.98, Math.max(baseSignal, entry.neuralScore * 0.94, entry.semanticScore * 0.96) + multiSeedBonus + dualBonus - penalty)
      )

      const paperYear = item.year
      const isRecentYear = paperYear !== null && paperYear >= currentYear - 1
      const isClassicHighMatch =
        calibratedMatch >= 0.72 || lexicalScore >= CLASSIC_HIGH_MATCH_THRESHOLD || entry.neuralHitCount > 0

      let passesWindow = true
      if (params.timeWindow === '6m') {
        passesWindow = paperYear === null || paperYear >= currentYear
      } else if (params.timeWindow === '1y') {
        passesWindow = paperYear === null || paperYear >= currentYear - 1 || isClassicHighMatch
      }

      let rankScore = calibratedMatch - penalty * 0.4
      if (params.rankingMode === 'freshness-boost') {
        if (isRecentYear) {
          rankScore += 0.08
        } else if (isClassicHighMatch) {
          // Protect high-match classic foundational papers equally
          rankScore += 0.08
        }
      }

      return {
        passesWindow,
        rankScore,
        item: {
          ...item,
          relevanceScore: Number(calibratedMatch.toFixed(3)),
          recentMatchScore: Number(calibratedMatch.toFixed(3)),
          recentMatchKeywords: recentMatchKeywords.length > 0 ? recentMatchKeywords : undefined,
          recentMatchAnchorTitle: anchorTitle ?? null
        }
      }
    })
    .filter((x) => x.passesWindow)

  scored.sort((a, b) => b.rankScore - a.rankScore)

  const dedupedRanked = deduplicateScholarInboxItems(scored.map((s) => s.item))
  return {
    items: dedupedRanked.slice(0, limit),
    usedLlmQuery: usedLlm,
    neuralNeighborCount,
    semanticSearchCount: semanticItems.length
  }
}

export async function syncRecentSeedsToCloudCollection(params: {
  client: ScholarInboxClient
  profile: PositiveReadingProfile
  projectName?: string | null
  negativeRecords: NegativeScopeRecord[]
  dismissedKeys: Set<string>
  dismissedScholarIds: Set<string>
  dismissedTitles?: string[]
  currentLocationPapers: PaperRecord[]
  hydratedByPaperId?: Map<string, HydratedSeedMetadata>
  headPagesMap?: Map<string, string>
  rankingMode: ScholarInboxFreshnessMode
  timeWindow: ScholarInboxTimeWindow
}): Promise<ScholarInboxSyncRecentResult> {
  const collectionName = params.projectName?.trim()
    ? `PaperLens · ${params.projectName.trim().slice(0, 40)}`
    : 'PaperLens Recent'
  const warnings: string[] = []

  // 1. Find or create collection (incremental append only, never deletes user items)
  const existingCollections = await params.client.listCollections()
  let targetCol = existingCollections.find(
    (c) => c.name.trim().toLowerCase() === collectionName.toLowerCase()
  )
  if (!targetCol) {
    targetCol = await params.client.createCollection(collectionName)
  }

  // 2. Load existing papers in this collection to skip duplicates
  const existingPaperIds = new Set<string>()
  try {
    const existingPapers = await params.client.getCollectionPapers(targetCol.id)
    for (const p of existingPapers) {
      if (p.scholarInboxId) existingPaperIds.add(p.scholarInboxId)
    }
  } catch {
    // Non-fatal: newly created collection may be empty
  }

  // 3. Match local active seeds (prefer already-hydrated scholarInboxId, else search by cleaned title)
  let matchedCount = 0
  let addedCount = 0
  const seeds = params.profile.activeSeeds
  const toAddIds: string[] = []

  for (const seed of seeds) {
    if (seed.hydrated?.scholarInboxId) {
      matchedCount += 1
      if (!existingPaperIds.has(seed.hydrated.scholarInboxId)) {
        existingPaperIds.add(seed.hydrated.scholarInboxId)
        toAddIds.push(seed.hydrated.scholarInboxId)
      }
      continue
    }

    const { cleanTitle, embeddedArxivId } = extractSeedCleanIdentity(seed.paper)
    const pageOne = extractPageOneIdentity(params.headPagesMap?.get(seed.paper.id))
    const effectiveArxivId = embeddedArxivId ?? pageOne.arxivIds[0] ?? null
    const queryTitle =
      tokenizeAcademicText(cleanTitle).some((t) => /^[a-z0-9-]+$/i.test(t))
        ? cleanTitle
        : (pageOne.candidateTitle ?? cleanTitle)
    try {
      const results = await params.client.search({ query: queryTitle, mode: 'keyword', limit: 5 })
      const matched = results.find(
        (cand) =>
          cand.scholarInboxId &&
          (matchesCleanedSeedCandidate(cand, queryTitle, effectiveArxivId) ||
            areTitlesSamePaper(cand.title, queryTitle, cand.authors, seed.paper.authors))
      )

      if (matched?.scholarInboxId) {
        matchedCount += 1
        if (!existingPaperIds.has(matched.scholarInboxId)) {
          existingPaperIds.add(matched.scholarInboxId)
          toAddIds.push(matched.scholarInboxId)
        }
      }
    } catch (err) {
      warnings.push(
        `同步「${cleanTitle.slice(0, 28)}」时跳过：${err instanceof Error ? err.message : '匹配失败'}`
      )
    }
  }

  if (toAddIds.length > 0) {
    await params.client.addPapersToCollectionBatch(targetCol.id, toAddIds, targetCol.name)
    addedCount = toAddIds.length
  }

  // 4. Immediately pull cloud GTE-Large neural similar recommendations for this collection
  let similarRaw: DiscoveryPaperItem[] = []
  try {
    similarRaw = await params.client.getCollectionsSimilarPapers([targetCol.id], 25)
  } catch (err) {
    warnings.push(
      `拉取云端合集相似推荐失败：${err instanceof Error ? err.message : '请稍后重试'}`
    )
  }

  const ranked = rankAlignedSemanticResults({
    items: similarRaw,
    profile: params.profile,
    negativeRecords: params.negativeRecords,
    dismissedKeys: params.dismissedKeys,
    dismissedScholarIds: params.dismissedScholarIds,
    dismissedTitles: params.dismissedTitles,
    currentLocationPapers: params.currentLocationPapers,
    hydratedByPaperId: params.hydratedByPaperId,
    headPagesMap: params.headPagesMap,
    rankingMode: params.rankingMode,
    timeWindow: params.timeWindow
  })

  return {
    collectionId: targetCol.id,
    collectionName: targetCol.name,
    matchedCount,
    addedCount,
    totalSeeds: seeds.length,
    items: ranked,
    warnings,
    anchorSummary: buildAnchorSummary(params.profile, false)
  }
}
