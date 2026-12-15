import type {
  DiscoveryPaperItem,
  DiscoverySearchInput,
  DiscoverySearchResult,
  DiscoverySort,
  PaperPageIndex,
  PaperRecord,
  RelatedPapersResult
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import {
  ArxivRateLimitError,
  buildArxivExactTitleUrl,
  buildArxivSearchUrl,
  fetchArxivWithRetry
} from './arxiv-http'
import { parsePaperIdentifier } from './identifier-parser'
import { computeLocalSimilarPapers } from './local-similarity'
import { normalizeSourceId } from './paper-importer'

export { ArxivRateLimitError, buildArxivSearchUrl, fetchArxivWithRetry } from './arxiv-http'

const USER_AGENT = 'PaperLens/0.2 (mailto:paperlens@local.app)'
const REQUEST_TIMEOUT_MS = 12000

export interface OpenAlexLocation {
  pdf_url?: string | null
  landing_page_url?: string | null
  source?: {
    display_name?: string | null
  } | null
}

export interface OpenAlexWork {
  id?: string
  doi?: string | null
  title?: string | null
  display_name?: string | null
  publication_year?: number | null
  cited_by_count?: number | null
  abstract_inverted_index?: Record<string, number[]> | null
  authorships?: Array<{
    author?: {
      display_name?: string | null
    } | null
  }>
  primary_location?: OpenAlexLocation | null
  best_oa_location?: OpenAlexLocation | null
  locations?: OpenAlexLocation[] | null
  open_access?: {
    oa_url?: string | null
  } | null
  ids?: {
    doi?: string | null
    openalex?: string | null
  } | null
  related_works?: string[]
  referenced_works?: string[]
}

export class OpenAlexBudgetError extends Error {
  readonly status = 429

  constructor(message = 'OpenAlex 当前共享 IP 免费额度已用尽') {
    super(message)
    this.name = 'OpenAlexBudgetError'
  }
}

async function fetchWithTimeout(
  url: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, ...(extraHeaders ?? {}) },
      signal: controller.signal
    })
  } finally {
    clearTimeout(timer)
  }
}

export function reconstructOpenAlexAbstract(
  invertedIndex: Record<string, number[]> | null | undefined
): string {
  if (!invertedIndex || typeof invertedIndex !== 'object') return ''
  let maxPos = -1
  for (const positions of Object.values(invertedIndex)) {
    if (!Array.isArray(positions)) continue
    for (const pos of positions) {
      if (typeof pos === 'number' && pos > maxPos) maxPos = pos
    }
  }
  if (maxPos < 0 || maxPos > 20000) return ''
  const words = new Array<string>(maxPos + 1).fill('')
  for (const [token, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue
    for (const pos of positions) {
      if (typeof pos === 'number' && pos >= 0 && pos <= maxPos) {
        words[pos] = token
      }
    }
  }
  return words.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}

export function extractArxivIdFromUrlOrString(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const urlMatch = trimmed.match(
    /arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/[0-9]{7}(?:v\d+)?)/i
  )
  if (urlMatch) {
    return urlMatch[1].replace(/\.pdf$/i, '')
  }
  const doiArxivMatch = trimmed.match(/10\.48550\/arxiv\.([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i)
  if (doiArxivMatch) {
    return doiArxivMatch[1]
  }
  return null
}

function normalizeDoiString(raw: string | null | undefined): string | null {
  if (!raw) return null
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
  return /^10\.\d{4,9}\/.+/i.test(cleaned) ? cleaned : null
}

export function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function extractXmlTag(entry: string, tag: string): string | null {
  const m = entry.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return m ? m[1] : null
}

export function parseArxivFeedXml(xml: string): DiscoveryPaperItem[] {
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)]
  const items: DiscoveryPaperItem[] = []

  for (const match of entries) {
    const entry = match[1]
    const rawId = extractXmlTag(entry, 'id')?.trim() ?? ''
    const arxivId = extractArxivIdFromUrlOrString(rawId)
    const rawTitle = extractXmlTag(entry, 'title')
    if (!rawTitle) continue
    const title = decodeXmlEntities(rawTitle).replace(/\s+/g, ' ').trim()
    if (!title) continue

    const abstract = decodeXmlEntities(extractXmlTag(entry, 'summary') ?? '')
      .replace(/\s+/g, ' ')
      .trim()
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map((m) => decodeXmlEntities(m[1]).trim())
      .filter(Boolean)
    const published = extractXmlTag(entry, 'published')?.trim() ?? ''
    const yearMatch = published.match(/^(\d{4})/)
    const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : null
    const doiRaw = extractXmlTag(entry, 'arxiv:doi')
    const doi = normalizeDoiString(doiRaw)

    const cleanArxiv = arxivId ? arxivId.replace(/v\d+$/i, '') : null
    const pdfUrl = arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : null
    const landingUrl = arxivId ? `https://arxiv.org/abs/${arxivId}` : rawId || null

    items.push({
      key: cleanArxiv ? `arxiv:${cleanArxiv.toLowerCase()}` : `title:${normalizeTitleKey(title)}`,
      title,
      authors,
      year,
      venue: 'arXiv',
      citationCount: null,
      abstract,
      arxivId,
      doi,
      pdfUrl,
      landingUrl,
      sources: ['arxiv']
    })
  }

  return items
}

export function parseOpenAlexWork(work: OpenAlexWork): DiscoveryPaperItem | null {
  const title = (work.title || work.display_name || '').replace(/\s+/g, ' ').trim()
  if (!title) return null

  const doi = normalizeDoiString(work.doi ?? work.ids?.doi)
  const locations = [
    work.best_oa_location,
    work.primary_location,
    ...(work.locations ?? [])
  ].filter(Boolean) as OpenAlexLocation[]

  let arxivId: string | null = extractArxivIdFromUrlOrString(doi)
  let pdfUrl: string | null = null
  let landingUrl: string | null = null

  for (const loc of locations) {
    if (!arxivId) {
      arxivId =
        extractArxivIdFromUrlOrString(loc.landing_page_url) ??
        extractArxivIdFromUrlOrString(loc.pdf_url)
    }
    if (!pdfUrl && loc.pdf_url) {
      pdfUrl = loc.pdf_url
    }
    if (!landingUrl && loc.landing_page_url) {
      landingUrl = loc.landing_page_url
    }
  }

  if (!pdfUrl && arxivId) {
    pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`
  } else if (!pdfUrl && work.open_access?.oa_url && /\.pdf(\?|$)/i.test(work.open_access.oa_url)) {
    pdfUrl = work.open_access.oa_url
  }

  if (!landingUrl) {
    landingUrl = doi ? `https://doi.org/${doi}` : work.open_access?.oa_url ?? work.id ?? null
  }

  const authors = (work.authorships ?? [])
    .map((a) => a.author?.display_name?.trim() ?? '')
    .filter(Boolean)
  const venue = work.primary_location?.source?.display_name?.trim() || (arxivId ? 'arXiv' : null)
  const abstract = reconstructOpenAlexAbstract(work.abstract_inverted_index)
  const year = typeof work.publication_year === 'number' ? work.publication_year : null
  const citationCount = typeof work.cited_by_count === 'number' ? work.cited_by_count : null

  const dedupKey = arxivId
    ? `arxiv:${normalizeSourceId('arxiv', arxivId)}`
    : doi
      ? `doi:${normalizeSourceId('doi', doi)}`
      : `title:${normalizeTitleKey(title)}`

  return {
    key: dedupKey,
    title,
    authors,
    year,
    venue,
    citationCount,
    abstract,
    arxivId,
    doi,
    pdfUrl,
    landingUrl,
    sources: ['openalex']
  }
}

export function mergeAndRankDiscoveryResults(
  openAlexItems: DiscoveryPaperItem[],
  arxivItems: DiscoveryPaperItem[],
  sort: DiscoverySort,
  onlyOpenPdf: boolean,
  localPapers: PaperRecord[],
  query?: string
): DiscoveryPaperItem[] {
  const localByArxiv = new Map<string, string>()
  const localByDoi = new Map<string, string>()
  const localByTitle = new Map<string, string>()

  for (const p of localPapers) {
    if (p.sourceType === 'arxiv' && p.sourceId) {
      localByArxiv.set(normalizeSourceId('arxiv', p.sourceId), p.id)
    }
    if (p.sourceType === 'doi' && p.sourceId) {
      localByDoi.set(normalizeSourceId('doi', p.sourceId), p.id)
    }
    const tk = normalizeTitleKey(p.title)
    if (tk.length >= 10) {
      localByTitle.set(tk, p.id)
    }
  }

  const merged: DiscoveryPaperItem[] = []
  const indexByArxiv = new Map<string, number>()
  const indexByDoi = new Map<string, number>()
  const indexByTitle = new Map<string, number>()

  const upsert = (item: DiscoveryPaperItem): void => {
    const arxivKey = item.arxivId ? normalizeSourceId('arxiv', item.arxivId) : null
    const doiKey = item.doi ? normalizeSourceId('doi', item.doi) : null
    const titleKey = normalizeTitleKey(item.title)

    let existingIdx: number | undefined
    if (arxivKey && indexByArxiv.has(arxivKey)) existingIdx = indexByArxiv.get(arxivKey)
    else if (doiKey && indexByDoi.has(doiKey)) existingIdx = indexByDoi.get(doiKey)
    else if (titleKey.length >= 10 && indexByTitle.has(titleKey)) {
      existingIdx = indexByTitle.get(titleKey)
    }

    if (existingIdx !== undefined) {
      const target = merged[existingIdx]
      const sources = Array.from(new Set([...target.sources, ...item.sources]))
      merged[existingIdx] = {
        ...target,
        authors: target.authors.length >= item.authors.length ? target.authors : item.authors,
        year: target.year ?? item.year,
        venue:
          target.venue && target.venue !== 'arXiv'
            ? target.venue
            : item.venue || target.venue,
        citationCount:
          target.citationCount !== null && item.citationCount !== null
            ? Math.max(target.citationCount, item.citationCount)
            : (target.citationCount ?? item.citationCount),
        abstract: target.abstract.length >= item.abstract.length ? target.abstract : item.abstract,
        arxivId: target.arxivId ?? item.arxivId,
        doi: target.doi ?? item.doi,
        pdfUrl: target.pdfUrl ?? item.pdfUrl,
        landingUrl: target.landingUrl ?? item.landingUrl,
        sources
      }
      if (arxivKey) indexByArxiv.set(arxivKey, existingIdx)
      if (doiKey) indexByDoi.set(doiKey, existingIdx)
      if (titleKey.length >= 10) indexByTitle.set(titleKey, existingIdx)
      return
    }

    const idx = merged.length
    merged.push({ ...item })
    if (arxivKey) indexByArxiv.set(arxivKey, idx)
    if (doiKey) indexByDoi.set(doiKey, idx)
    if (titleKey.length >= 10) indexByTitle.set(titleKey, idx)
  }

  // Interleave OpenAlex and arXiv so relevance ordering blends both sources cleanly
  const maxLen = Math.max(openAlexItems.length, arxivItems.length)
  for (let i = 0; i < maxLen; i++) {
    if (i < openAlexItems.length) upsert(openAlexItems[i])
    if (i < arxivItems.length) upsert(arxivItems[i])
  }

  const annotated = merged.map((item) => {
    const arxivKey = item.arxivId ? normalizeSourceId('arxiv', item.arxivId) : null
    const doiKey = item.doi ? normalizeSourceId('doi', item.doi) : null
    const titleKey = normalizeTitleKey(item.title)
    const existingPaperId =
      (arxivKey ? localByArxiv.get(arxivKey) : undefined) ??
      (doiKey ? localByDoi.get(doiKey) : undefined) ??
      (titleKey.length >= 10 ? localByTitle.get(titleKey) : undefined) ??
      null
    return { ...item, existingPaperId }
  })

  const filtered = onlyOpenPdf ? annotated.filter((i) => Boolean(i.pdfUrl || i.arxivId)) : annotated

  if (sort === 'recent') {
    filtered.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || (b.citationCount ?? 0) - (a.citationCount ?? 0))
  } else if (sort === 'citations') {
    filtered.sort((a, b) => (b.citationCount ?? -1) - (a.citationCount ?? -1) || (b.year ?? 0) - (a.year ?? 0))
  } else if (query && query.trim().length >= 3) {
    // Local relevance re-ranking: strongly boost exact title matches, then title + author + abstract coverage
    const trimmedQ = query.trim()
    const qTokens = trimmedQ
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)

    const scoreItem = (item: DiscoveryPaperItem): number => {
      const titleScore = scoreTitleMatch(trimmedQ, item.title)
      if (titleScore >= 0.85) return 10 + titleScore
      const authorText = item.authors.join(' ').toLowerCase()
      const absText = item.abstract.toLowerCase()
      let authorHits = 0
      let absHits = 0
      for (const tok of qTokens) {
        if (authorText.includes(tok)) authorHits += 1
        if (absText.includes(tok)) absHits += 1
      }
      const denom = Math.max(1, qTokens.length)
      return titleScore * 3 + (authorHits / denom) * 1.4 + (absHits / denom) * 0.6
    }

    const indexed = filtered.map((item, idx) => ({
      item,
      idx,
      relScore: scoreItem(item)
    }))
    indexed.sort((a, b) => {
      if (Math.abs(b.relScore - a.relScore) > 0.15) return b.relScore - a.relScore
      return a.idx - b.idx
    })
    return indexed.map((x) => x.item)
  }

  return filtered
}

interface CrossrefWorkItem {
  DOI?: string
  title?: string[]
  author?: Array<{ given?: string; family?: string; name?: string }>
  published?: { 'date-parts'?: number[][] }
  issued?: { 'date-parts'?: number[][] }
  'container-title'?: string[]
  'is-referenced-by-count'?: number
  abstract?: string
  URL?: string
  link?: Array<{ URL?: string; 'content-type'?: string }>
}

export function parseCrossrefWork(work: CrossrefWorkItem): DiscoveryPaperItem | null {
  const rawTitle = Array.isArray(work.title) ? work.title[0] : ''
  const title = rawTitle ? rawTitle.replace(/\s+/g, ' ').trim() : ''
  if (!title) return null

  const doi = normalizeDoiString(work.DOI)
  const arxivId = extractArxivIdFromUrlOrString(doi) ?? extractArxivIdFromUrlOrString(work.URL)
  const authors = (work.author ?? [])
    .map((a) => {
      if (a.name?.trim()) return a.name.trim()
      return [a.given?.trim(), a.family?.trim()].filter(Boolean).join(' ')
    })
    .filter(Boolean)

  const year =
    work.published?.['date-parts']?.[0]?.[0] ?? work.issued?.['date-parts']?.[0]?.[0] ?? null
  const venue = work['container-title']?.[0]?.trim() || (arxivId ? 'arXiv' : null)
  const citationCount =
    typeof work['is-referenced-by-count'] === 'number' ? work['is-referenced-by-count'] : null
  const abstract = work.abstract
    ? work.abstract.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    : ''

  let pdfUrl =
    work.link?.find((l) => l['content-type'] === 'application/pdf' && l.URL)?.URL ?? null
  if (!pdfUrl && arxivId) {
    pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`
  }
  const landingUrl =
    work.URL || (doi ? `https://doi.org/${doi}` : arxivId ? `https://arxiv.org/abs/${arxivId}` : null)

  const key = arxivId
    ? `arxiv:${normalizeSourceId('arxiv', arxivId)}`
    : doi
      ? `doi:${normalizeSourceId('doi', doi)}`
      : `title:${normalizeTitleKey(title)}`

  return {
    key,
    title,
    authors,
    year: typeof year === 'number' && year >= 1900 && year <= 2100 ? year : null,
    venue,
    citationCount,
    abstract,
    arxivId,
    doi,
    pdfUrl,
    landingUrl,
    sources: arxivId ? ['crossref', 'arxiv'] : ['crossref']
  }
}

async function searchCrossref(query: string, limit = 12): Promise<DiscoveryPaperItem[]> {
  const url = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${limit}`
  const res = await fetchWithTimeout(url, 10000)
  if (!res.ok) {
    throw new Error(`Crossref 请求失败 (${res.status})`)
  }
  const json = (await res.json()) as { message?: { items?: CrossrefWorkItem[] } }
  return (json.message?.items ?? [])
    .map(parseCrossrefWork)
    .filter((item): item is DiscoveryPaperItem => Boolean(item))
}

async function searchOpenAlex(
  query: string,
  sort: DiscoverySort,
  limit = 18,
  apiKey?: string
): Promise<DiscoveryPaperItem[]> {
  const selectFields = [
    'id',
    'doi',
    'title',
    'display_name',
    'publication_year',
    'cited_by_count',
    'abstract_inverted_index',
    'authorships',
    'primary_location',
    'best_oa_location',
    'locations',
    'open_access',
    'ids'
  ].join(',')
  const sortParam =
    sort === 'citations'
      ? '&sort=cited_by_count:desc'
      : sort === 'recent'
        ? '&sort=publication_year:desc'
        : ''
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${limit}&select=${selectFields}${sortParam}`
  const headers = apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : undefined
  const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, headers)
  if (res.status === 429) {
    throw new OpenAlexBudgetError()
  }
  if (!res.ok) {
    throw new Error(`OpenAlex 请求失败 (${res.status})`)
  }
  const json = (await res.json()) as { results?: OpenAlexWork[] }
  return (json.results ?? [])
    .map(parseOpenAlexWork)
    .filter((item): item is DiscoveryPaperItem => Boolean(item))
}

async function searchArxiv(query: string, sort: DiscoverySort, limit = 15): Promise<DiscoveryPaperItem[]> {
  const url = buildArxivSearchUrl(query, sort, limit)
  const res = await fetchArxivWithRetry(url)
  const xml = await res.text()
  const primary = parseArxivFeedXml(xml)

  // If the query looks like a multi-word title (e.g. "Attention Is All You Need") and no exact
  // title match appeared in the primary broad search, prepend a targeted exact-title phrase query.
  const wordCount = query.trim().split(/\s+/).filter(Boolean).length
  const parsedId = parsePaperIdentifier(query.trim())
  const hasExactHit = primary.some((item) => scoreTitleMatch(query, item.title) >= 0.85)
  if (!parsedId && wordCount >= 2 && wordCount <= 12 && !hasExactHit) {
    try {
      const exactUrl = buildArxivExactTitleUrl(query, 5)
      const exactRes = await fetchArxivWithRetry(exactUrl, { maxRetries: 0, timeoutMs: 8000 })
      const exactXml = await exactRes.text()
      const exactItems = parseArxivFeedXml(exactXml)
      if (exactItems.length > 0) {
        return [...exactItems, ...primary]
      }
    } catch {
      // Non-fatal: keep primary arXiv results
    }
  }
  return primary
}

export async function searchAcademicPapers(
  db: PaperLensDatabase,
  input: DiscoverySearchInput
): Promise<DiscoverySearchResult> {
  const query = input.query.trim()
  if (!query) {
    return { items: [], warnings: [] }
  }

  const openAlexApiKey = db.getAppSettings().openAlexApiKey?.trim() || ''

  const [oaSettled, axSettled] = await Promise.allSettled([
    searchOpenAlex(query, input.sort, 18, openAlexApiKey),
    searchArxiv(query, input.sort, 15)
  ])

  const warnings: string[] = []
  let oaItems = oaSettled.status === 'fulfilled' ? oaSettled.value : []
  const axItems = axSettled.status === 'fulfilled' ? axSettled.value : []
  let crossrefFallbackSucceeded = false

  if (oaSettled.status === 'rejected') {
    // Conditional Crossref fallback: only trigger when arXiv yielded < 5 items or user sorted by citations
    const shouldTryCrossref = axItems.length < 5 || input.sort === 'citations'
    if (shouldTryCrossref) {
      try {
        const crossrefItems = await searchCrossref(query, 12)
        if (crossrefItems.length > 0) {
          oaItems = crossrefItems
          crossrefFallbackSucceeded = true
        }
      } catch {
        // Crossref fallback also unavailable
      }
    }

    const isBudget429 = oaSettled.reason instanceof OpenAlexBudgetError
    if (isBudget429) {
      warnings.push(
        crossrefFallbackSucceeded
          ? 'OpenAlex 当前共享 IP 免费额度已用尽，已自动切换 arXiv + Crossref 检索（可在「设置 → 通用」填写个人免费 OpenAlex API Key）'
          : 'OpenAlex 当前共享 IP 免费额度已用尽，当前仅显示 arXiv 检索结果（可在「设置 → 通用」填写个人免费 OpenAlex API Key）'
      )
    } else {
      warnings.push(
        crossrefFallbackSucceeded
          ? 'OpenAlex 暂不可用，已自动切换 arXiv + Crossref 检索结果'
          : 'OpenAlex 暂不可用，当前仅显示 arXiv 检索结果'
      )
    }
  }
  if (axSettled.status === 'rejected') {
    const reason = axSettled.reason
    const isRateLimited =
      reason instanceof ArxivRateLimitError ||
      (reason instanceof Error && /429|限流|rate/i.test(reason.message))
    warnings.push(
      isRateLimited
        ? 'arXiv 当前触发限流，已自动展示 OpenAlex 检索结果（含 arXiv 预印本）'
        : 'arXiv 暂不可用，当前仅显示 OpenAlex 检索结果'
    )
  }
  if (
    oaSettled.status === 'rejected' &&
    axSettled.status === 'rejected' &&
    !crossrefFallbackSucceeded
  ) {
    throw new Error('学术检索引擎暂时无法连接，请检查网络或代理设置后重试')
  }

  const localPapers = db.listPapers()
  const items = mergeAndRankDiscoveryResults(
    oaItems,
    axItems,
    input.sort,
    Boolean(input.onlyOpenPdf),
    localPapers,
    query
  )

  return { items, warnings }
}

function buildOpenAlexAuthHeaders(apiKey?: string): Record<string, string> | undefined {
  const clean = apiKey?.trim()
  return clean ? { Authorization: `Bearer ${clean}` } : undefined
}

async function fetchOpenAlexCitedBy(
  workIdUrl: string | undefined,
  limit = 10,
  apiKey?: string
): Promise<DiscoveryPaperItem[]> {
  if (!workIdUrl) return []
  const shortId = workIdUrl.split('/').pop()?.trim() ?? ''
  if (!/^W\d+$/i.test(shortId)) return []

  const selectFields = [
    'id',
    'doi',
    'title',
    'display_name',
    'publication_year',
    'cited_by_count',
    'abstract_inverted_index',
    'authorships',
    'primary_location',
    'best_oa_location',
    'locations',
    'open_access',
    'ids'
  ].join(',')

  const url = `https://api.openalex.org/works?filter=cites:${encodeURIComponent(shortId)}&sort=cited_by_count:desc&per-page=${limit}&select=${selectFields}`
  try {
    const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, buildOpenAlexAuthHeaders(apiKey))
    if (!res.ok) return []
    const json = (await res.json()) as { results?: OpenAlexWork[] }
    return (json.results ?? [])
      .map(parseOpenAlexWork)
      .filter((item): item is DiscoveryPaperItem => Boolean(item))
  } catch {
    return []
  }
}

async function fetchOpenAlexWorksByIds(
  workUrls: string[],
  apiKey?: string
): Promise<DiscoveryPaperItem[]> {
  const shortIds = workUrls
    .map((u) => u.split('/').pop()?.trim() ?? '')
    .filter((id) => /^W\d+$/i.test(id))
    .slice(0, 12)
  if (shortIds.length === 0) return []

  const selectFields = [
    'id',
    'doi',
    'title',
    'display_name',
    'publication_year',
    'cited_by_count',
    'abstract_inverted_index',
    'authorships',
    'primary_location',
    'best_oa_location',
    'locations',
    'open_access',
    'ids'
  ].join(',')

  const url = `https://api.openalex.org/works?filter=openalex:${encodeURIComponent(shortIds.join('|'))}&per-page=${shortIds.length}&select=${selectFields}`
  const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, buildOpenAlexAuthHeaders(apiKey))
  if (!res.ok) return []
  const json = (await res.json()) as { results?: OpenAlexWork[] }
  return (json.results ?? [])
    .map(parseOpenAlexWork)
    .filter((item): item is DiscoveryPaperItem => Boolean(item))
}

export interface PaperIdentityHints {
  dois: string[]
  arxivIds: string[]
  candidateTitles: string[]
}

const NOISE_HEADER_RE =
  /^(?:arXiv:|preprint\b|published\s+as\b|under\s+review\b|proceedings\s+of\b|accepted\s+(?:at|to|by)\b|iclr\b|icml\b|neurips\b|cvpr\b|acl\b|emnlp\b|aaai\b|ieee\b|acm\b|vol\.|pp\.|issn\b|copyright\b|©|\d+\s*$)/i

function isLikelyMeaningfulTitle(raw: string): boolean {
  const s = raw.trim()
  if (s.length < 4 || s.length > 260) return false
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/i.test(s)) return false
  if (/^(?:paper|document|download|untitled|final|draft|manuscript|scan|s\d+[-_]\d+)[-_()0-9\s]*$/i.test(s)) {
    return false
  }
  const letters = (s.match(/[a-zA-Z\u4e00-\u9fa5]/g) ?? []).length
  return letters >= 4
}

function isMostlyEnglish(raw: string): boolean {
  const latin = (raw.match(/[A-Za-z]/g) ?? []).length
  const cjk = (raw.match(/[\u4e00-\u9fff]/g) ?? []).length
  if (latin < 4) return false
  return latin / (latin + cjk) >= 0.7
}

/**
 * Extracts arXiv IDs embedded anywhere inside text, including underscore-delimited filenames
 * like `A1_2101.02692_Where2Act_ICCV2021.zh-CN.mono` where `\b` fails because `_` is a word char.
 */
export function extractEmbeddedArxivIds(text: string): string[] {
  if (!text) return []
  const found: string[] = []
  const pushId = (raw: string) => {
    const clean = raw.trim().replace(/v\d+$/i, '')
    if (!clean) return
    const modernMatch = clean.match(/^(\d{2})(\d{2})\.(\d{4,5})$/)
    if (modernMatch) {
      const yy = Number.parseInt(modernMatch[1], 10)
      const mm = Number.parseInt(modernMatch[2], 10)
      // Modern arXiv IDs started 2007-04 (0704.xxxx)
      if (yy < 7 || yy > 39 || mm < 1 || mm > 12) return
    } else if (!/^[a-z-]+\/[0-9]{7}$/i.test(clean)) {
      return
    }
    if (!found.some((id) => id.toLowerCase() === clean.toLowerCase())) {
      found.push(clean)
    }
  }

  for (const m of text.matchAll(/(?:^|[^0-9])([0-9]{4}\.[0-9]{4,5})(?:v\d+)?(?=$|[^0-9])/g)) {
    pushId(m[1])
  }
  for (const m of text.matchAll(
    /(?:arXiv:\s*|arxiv\.org\/(?:abs|pdf)\/)([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/[0-9]{7}(?:v\d+)?)/gi
  )) {
    pushId(m[1])
  }
  return found
}

/**
 * Strips common local filename noise (index prefixes like `A1_`, embedded arXiv IDs,
 * conference+year tags like `ICCV2021`, and BabelDOC `.zh-CN.mono` / `.dual` suffixes).
 */
export function cleanFilenameToTitleCandidate(raw: string): string {
  let s = raw.trim()
  if (!s) return ''

  // Strip .pdf and translation/bilingual suffixes repeatedly
  let prev = ''
  while (prev !== s) {
    prev = s
    s = s
      .replace(/\.pdf$/i, '')
      .replace(/\.(?:zh(?:-[A-Za-z]+)?|en)(?:\.(?:mono|dual))?$/i, '')
      .replace(/\.(?:mono|dual|translated)$/i, '')
      .replace(/[-_\s]*(?:中文译版|中文版|译版)$/i, '')
      .trim()
  }

  // Strip leading manual ordering prefixes such as A1_, 01_, [1], (2)
  s = s.replace(/^(?:[A-Za-z]?\d{1,3}|[\[\(【]\d+[\]\)】])[-_.\s]+/, '')

  // Remove embedded modern arXiv IDs surrounded by separators
  s = s.replace(/(?:^|[\s_-])[0-9]{4}\.[0-9]{4,5}(?:v\d+)?(?=$|[\s_-])/g, ' ')

  // Strip trailing venue+year or bare year tags
  prev = ''
  while (prev !== s) {
    prev = s
    s = s
      .replace(
        /(?:[\s_-]+(?:ICCV|ECCV|CVPR|NeurIPS|NIPS|ICLR|ICML|ACL|EMNLP|NAACL|AAAI|IJCAI|SIGGRAPH|CoRL|RSS|ICRA|IROS|TPAMI|TIP|TVCG|arXiv)\s*[-_]?\s*(?:19|20)?\d{2}|[\s_-]+(?:19|20)\d{2})$/i,
        ''
      )
      .trim()
  }

  return s.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function extractPaperIdentityHints(
  paper: Pick<PaperRecord, 'title' | 'sourceType' | 'sourceId'> & { abstract?: string },
  firstPage?: Pick<PaperPageIndex, 'rawText' | 'blocks'> | null
): PaperIdentityHints {
  const dois: string[] = []
  const arxivIds: string[] = []
  const rawCandidates: Array<{ text: string; priority: number }> = []

  const addDoi = (raw: string | null | undefined) => {
    const clean = normalizeDoiString(raw?.replace(/[.,;)\]]+$/, ''))
    if (clean && !dois.some((d) => d.toLowerCase() === clean.toLowerCase())) {
      dois.push(clean)
    }
  }

  const addArxiv = (raw: string | null | undefined) => {
    if (!raw) return
    const clean = raw.trim().replace(/v\d+$/i, '')
    if (
      /^(?:[0-9]{4}\.[0-9]{4,5}|[a-z-]+\/[0-9]{7})$/i.test(clean) &&
      !arxivIds.some((a) => a.toLowerCase() === clean.toLowerCase())
    ) {
      arxivIds.push(clean)
    }
  }

  const addTitle = (raw: string | null | undefined, basePriority = 50) => {
    if (!raw) return
    const cleaned = raw
      .replace(/\.pdf$/i, '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!isLikelyMeaningfulTitle(cleaned)) return
    const key = normalizeTitleKey(cleaned)
    if (!key) return
    // English candidates strongly outrank Chinese translated headings for OpenAlex / Crossref lookup
    const langBonus = isMostlyEnglish(cleaned) ? 40 : 0
    const score = basePriority + langBonus
    const existing = rawCandidates.find((t) => normalizeTitleKey(t.text) === key)
    if (!existing) {
      rawCandidates.push({ text: cleaned, priority: score })
    } else if (score > existing.priority) {
      existing.priority = score
    }
  }

  // 1. Metadata from paper record
  if (paper.sourceType === 'doi' && paper.sourceId) addDoi(paper.sourceId)
  if (paper.sourceType === 'arxiv' && paper.sourceId) addArxiv(paper.sourceId)

  // Check if local filename/title itself contains an arXiv ID or DOI (supports `_`, `-`, spaces)
  const parsedFromTitle = parsePaperIdentifier(paper.title)
  if (parsedFromTitle?.kind === 'arxiv') addArxiv(parsedFromTitle.id)
  if (parsedFromTitle?.kind === 'doi') addDoi(parsedFromTitle.doi)
  for (const id of extractEmbeddedArxivIds(paper.title)) {
    addArxiv(id)
  }
  if (paper.abstract) {
    for (const id of extractEmbeddedArxivIds(paper.abstract)) {
      addArxiv(id)
    }
  }

  // 2. Scan Page 1 indexed text (first 2800 chars) for arXiv ID, DOI, and authentic paper title
  if (firstPage) {
    const headText = (firstPage.rawText || '').slice(0, 2800)
    for (const id of extractEmbeddedArxivIds(headText)) {
      addArxiv(id)
    }

    const doiMatches = headText.matchAll(/\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/g)
    for (const m of doiMatches) {
      const candidateDoi = m[1].replace(/[.,;)\]]+$/, '')
      const arxivFromDoi = extractArxivIdFromUrlOrString(candidateDoi)
      if (arxivFromDoi) addArxiv(arxivFromDoi)
      else addDoi(candidateDoi)
    }

    // Extract title from top blocks of Page 1 (blocks are ordered top-to-bottom by reading order)
    const topBlocks = (firstPage.blocks ?? [])
      .filter((b) => b.yRatio <= 0.34 && b.text && b.text.trim().length > 0)
      .map((b) => b.text.replace(/\s+/g, ' ').trim())
      .filter((line) => {
        if (line.length < 4 || line.length > 180) return false
        if (NOISE_HEADER_RE.test(line)) return false
        if (/@|https?:\/\/|github\.com|correspond/i.test(line)) return false
        if (/^abstract\b/i.test(line)) return false
        return true
      })

    if (topBlocks.length > 0) {
      const firstLine = topBlocks[0]
      const secondLine = topBlocks[1]
      const looksLikeAuthorLine = (line: string) =>
        (line.match(/,/g)?.length ?? 0) >= 2 ||
        /\b(university|institute|laboratory|lab|google|meta|microsoft|openai|department)\b/i.test(line)

      if (
        secondLine &&
        firstLine.length < 95 &&
        secondLine.length < 95 &&
        !looksLikeAuthorLine(secondLine)
      ) {
        addTitle(`${firstLine} ${secondLine}`, 65)
      }
      addTitle(firstLine, 60)

      // For translated Chinese headings like `Where2Act：从像素到动作的可...`, extract English method prefix
      const prefixMatch = firstLine.match(/^([A-Za-z][A-Za-z0-9-]{2,28})\s*[:：]/)
      if (prefixMatch?.[1] && !isMostlyEnglish(firstLine)) {
        addTitle(prefixMatch[1], 45)
      }
    }
  }

  // 3. Cleaned filename / authoritative paper.title
  const deepCleanedFilename = cleanFilenameToTitleCandidate(paper.title)
  if (deepCleanedFilename) {
    addTitle(deepCleanedFilename, paper.sourceType !== 'local' ? 95 : 58)
  }

  const simpleCleanedRecordTitle = paper.title
    .replace(/\.pdf$/i, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (simpleCleanedRecordTitle && simpleCleanedRecordTitle !== deepCleanedFilename) {
    addTitle(simpleCleanedRecordTitle, paper.sourceType !== 'local' ? 90 : 35)
  }

  rawCandidates.sort((a, b) => b.priority - a.priority)
  const candidateTitles = rawCandidates.map((c) => c.text)

  return { dois, arxivIds, candidateTitles }
}

function titleTokenSimilarity(a: string, b: string): number {
  const tokensA = new Set(normalizeTitleKey(a).split(' ').filter((w) => w.length >= 2))
  const tokensB = new Set(normalizeTitleKey(b).split(' ').filter((w) => w.length >= 2))
  if (tokensA.size === 0 || tokensB.size === 0) return 0
  let inter = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) inter++
  }
  return inter / Math.max(tokensA.size, tokensB.size)
}

function scoreTitleMatch(query: string, candidateTitle: string): number {
  const baseScore = titleTokenSimilarity(query, candidateTitle)
  const normQ = normalizeTitleKey(query)
  const normC = normalizeTitleKey(candidateTitle)
  if (!normQ || !normC) return baseScore
  if (normQ === normC) return 1

  const qTokens = normQ.split(' ').filter((w) => w.length >= 2)
  const cTokens = new Set(normC.split(' ').filter((w) => w.length >= 2))
  if (qTokens.length === 0 || cTokens.size === 0) return baseScore

  let hits = 0
  for (const t of qTokens) {
    if (cTokens.has(t)) hits++
  }
  const coverage = hits / qTokens.length

  // Exact method-acronym prefix match: e.g. "Where2Act" -> "Where2Act: From Pixels to Actions..."
  const colonPrefix = candidateTitle.split(/[:：]/)[0]?.trim() ?? ''
  if (
    colonPrefix &&
    qTokens.length <= 2 &&
    normalizeTitleKey(colonPrefix) === normQ &&
    normQ.length >= 4
  ) {
    return Math.max(baseScore, 0.85)
  }

  // Condensed filename keywords all contained inside a longer official paper title
  if (qTokens.length >= 3 && coverage >= 0.75) {
    return Math.max(baseScore, 0.5 + 0.35 * coverage)
  }

  return baseScore
}

async function lookupOpenAlexByDoi(doi: string, apiKey?: string): Promise<OpenAlexWork | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`,
      REQUEST_TIMEOUT_MS,
      buildOpenAlexAuthHeaders(apiKey)
    )
    if (res.ok) {
      return (await res.json()) as OpenAlexWork
    }
  } catch {
    // Ignore and continue fallback chain
  }
  return null
}

async function lookupOpenAlexByTitle(title: string, apiKey?: string): Promise<OpenAlexWork | null> {
  const sanitizedFilter = title.replace(/[,:|]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!sanitizedFilter) return null

  const urls = [
    `https://api.openalex.org/works?filter=title.search:${encodeURIComponent(sanitizedFilter)}&per-page=4`,
    `https://api.openalex.org/works?search=${encodeURIComponent(sanitizedFilter)}&per-page=4`
  ]

  const headers = buildOpenAlexAuthHeaders(apiKey)
  for (const url of urls) {
    try {
      const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, headers)
      if (!res.ok) continue
      const json = (await res.json()) as { results?: OpenAlexWork[] }
      const candidates = json.results ?? []
      if (candidates.length === 0) continue

      let best: OpenAlexWork | null = null
      let bestScore = 0
      let bestCitations = -1
      for (const c of candidates) {
        const cTitle = c.title || c.display_name || ''
        const score = scoreTitleMatch(title, cTitle)
        const citations = c.cited_by_count ?? 0
        if (score > bestScore + 0.03 || (Math.abs(score - bestScore) <= 0.03 && citations > bestCitations)) {
          bestScore = score
          bestCitations = citations
          best = c
        }
      }
      if (best && bestScore >= 0.45) {
        return best
      }
    } catch {
      // Try next strategy
    }
  }
  return null
}

async function resolveArxivTitle(arxivId: string): Promise<string | null> {
  try {
    const res = await fetchArxivWithRetry(
      `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`,
      { maxRetries: 1, baseDelayMs: 1200 }
    )
    const xml = await res.text()
    const items = parseArxivFeedXml(xml)
    return items[0]?.title ?? null
  } catch {
    return null
  }
}

async function lookupDoiViaCrossref(title: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.crossref.org/works?query.title=${encodeURIComponent(title)}&rows=2`
    )
    if (!res.ok) return null
    const json = (await res.json()) as {
      message?: { items?: Array<{ DOI?: string; title?: string[] }> }
    }
    for (const item of json.message?.items ?? []) {
      const itemTitle = item.title?.[0] ?? ''
      if (item.DOI && titleTokenSimilarity(title, itemTitle) >= 0.55) {
        return normalizeDoiString(item.DOI)
      }
    }
  } catch {
    // Ignore
  }
  return null
}

function hydrateExistingPaperIds(
  items: DiscoveryPaperItem[],
  localPapers: PaperRecord[]
): DiscoveryPaperItem[] {
  const localByArxiv = new Map<string, string>()
  const localByDoi = new Map<string, string>()
  const localByTitle = new Map<string, string>()
  for (const p of localPapers) {
    if (p.sourceType === 'arxiv' && p.sourceId) {
      localByArxiv.set(normalizeSourceId('arxiv', p.sourceId), p.id)
    }
    if (p.sourceType === 'doi' && p.sourceId) {
      localByDoi.set(normalizeSourceId('doi', p.sourceId), p.id)
    }
    const tk = normalizeTitleKey(p.title)
    if (tk.length >= 10) {
      localByTitle.set(tk, p.id)
    }
  }
  return items.map((item) => {
    const arxivKey = item.arxivId ? normalizeSourceId('arxiv', item.arxivId) : null
    const doiKey = item.doi ? normalizeSourceId('doi', item.doi) : null
    const titleKey = normalizeTitleKey(item.title)
    const existingPaperId =
      (arxivKey && localByArxiv.get(arxivKey)) ||
      (doiKey && localByDoi.get(doiKey)) ||
      (titleKey.length >= 10 && localByTitle.get(titleKey)) ||
      null
    return { ...item, existingPaperId }
  })
}

export async function findRelatedPapersForLocalPaper(
  db: PaperLensDatabase,
  paperId: string,
  manualQuery?: string,
  forceRefresh = false
): Promise<RelatedPapersResult> {
  const paper = db.getPaper(paperId)
  if (!paper) {
    throw new Error('找不到对应的文献记录')
  }

  const trimmedManual = manualQuery?.trim()
  const localPapers = db.listPapers()
  const headPagesMap = db.getPaperHeadPagesTextMap(2)
  const localCorpus = localPapers.map((p) => ({
    paper: p,
    headPagesText: headPagesMap.get(p.id) ?? ''
  }))

  // L0: Compact LRU + TTL cache hit (0 network calls; always recomputes live localSimilar & existingPaperId)
  if (!trimmedManual && !forceRefresh) {
    const cached = db.getCachedRelatedPapers(paperId)
    if (
      cached &&
      (cached.citedBy.length > 0 || cached.related.length > 0 || cached.references.length > 0)
    ) {
      const citedBy = hydrateExistingPaperIds(cached.citedBy, localPapers)
      const related = hydrateExistingPaperIds(cached.related, localPapers)
      const references = hydrateExistingPaperIds(cached.references, localPapers)
      const referencedLocalPaperIds = new Set(
        references.map((r) => r.existingPaperId).filter((id): id is string => Boolean(id))
      )
      const citingLocalPaperIds = new Set(
        citedBy.map((r) => r.existingPaperId).filter((id): id is string => Boolean(id))
      )
      const localSimilar = computeLocalSimilarPapers(paperId, localCorpus, {
        referencedLocalPaperIds,
        citingLocalPaperIds
      })
      return {
        matchedWorkTitle: cached.matchedWorkTitle,
        localSimilar,
        citedBy,
        related,
        references,
        warnings: cached.warnings
      }
    }
  }

  const warnings: string[] = []
  let matchedWork: OpenAlexWork | null = null
  const openAlexApiKey = db.getAppSettings().openAlexApiKey?.trim() || ''

  const firstPage = db.getPaperPages(paperId)[0] ?? null
  const hints = extractPaperIdentityHints(paper, firstPage)

  if (trimmedManual) {
    const parsedManual = parsePaperIdentifier(trimmedManual)
    if (parsedManual?.kind === 'doi') {
      hints.dois.unshift(parsedManual.doi)
    } else if (parsedManual?.kind === 'arxiv') {
      hints.arxivIds.unshift(parsedManual.id.replace(/v\d+$/i, ''))
    } else {
      hints.candidateTitles.unshift(trimmedManual)
    }
  }

  // L1: Exact DOI lookup in OpenAlex
  for (const doi of hints.dois) {
    matchedWork = await lookupOpenAlexByDoi(doi, openAlexApiKey)
    if (matchedWork) break
  }

  // L2: arXiv standard DOI lookup in OpenAlex (10.48550/arxiv.{id})
  if (!matchedWork) {
    for (const arxivId of hints.arxivIds) {
      matchedWork = await lookupOpenAlexByDoi(`10.48550/arxiv.${arxivId}`, openAlexApiKey)
      if (matchedWork) break
      // If OpenAlex hasn't indexed this arXiv paper yet, fetch official title from arXiv API
      const officialTitle = await resolveArxivTitle(arxivId)
      if (
        officialTitle &&
        !hints.candidateTitles.some((t) => normalizeTitleKey(t) === normalizeTitleKey(officialTitle))
      ) {
        hints.candidateTitles.unshift(officialTitle)
      }
    }
  }

  // L3: OpenAlex title search across candidate titles (English candidates prioritized over Chinese headings)
  if (!matchedWork) {
    for (const title of hints.candidateTitles.slice(0, 4)) {
      matchedWork = await lookupOpenAlexByTitle(title, openAlexApiKey)
      if (matchedWork) break
    }
  }

  // L4: Crossref title -> DOI -> OpenAlex exact lookup
  if (!matchedWork && hints.candidateTitles.length > 0) {
    const resolvedDoi = await lookupDoiViaCrossref(hints.candidateTitles[0])
    if (resolvedDoi) {
      matchedWork = await lookupOpenAlexByDoi(resolvedDoi, openAlexApiKey)
    }
  }

  if (matchedWork) {
    const relatedUrls = (matchedWork.related_works ?? []).slice(0, 10)
    const refUrls = (matchedWork.referenced_works ?? []).slice(0, 10)

    const [citedSettled, relSettled, refSettled] = await Promise.allSettled([
      fetchOpenAlexCitedBy(matchedWork.id, 10, openAlexApiKey),
      fetchOpenAlexWorksByIds(relatedUrls, openAlexApiKey),
      fetchOpenAlexWorksByIds(refUrls, openAlexApiKey)
    ])

    const rawCitedBy = citedSettled.status === 'fulfilled' ? citedSettled.value : []
    const rawRelated = relSettled.status === 'fulfilled' ? relSettled.value : []
    const rawRefs = refSettled.status === 'fulfilled' ? refSettled.value : []

    const citedBy = mergeAndRankDiscoveryResults(rawCitedBy, [], 'citations', false, localPapers)
    const related = mergeAndRankDiscoveryResults(rawRelated, [], 'citations', false, localPapers)
    const references = mergeAndRankDiscoveryResults(rawRefs, [], 'citations', false, localPapers)

    const referencedLocalPaperIds = new Set(
      references.map((r) => r.existingPaperId).filter((id): id is string => Boolean(id))
    )
    const citingLocalPaperIds = new Set(
      citedBy.map((r) => r.existingPaperId).filter((id): id is string => Boolean(id))
    )

    const localSimilar = computeLocalSimilarPapers(paperId, localCorpus, {
      referencedLocalPaperIds,
      citingLocalPaperIds
    })

    if (citedBy.length > 0 || related.length > 0 || references.length > 0) {
      const matchedWorkTitle = matchedWork.title || matchedWork.display_name || null
      db.saveCachedRelatedPapers(paperId, {
        matchedWorkTitle,
        citedBy,
        related,
        references,
        warnings
      })
      return {
        matchedWorkTitle,
        localSimilar,
        citedBy,
        related,
        references,
        warnings
      }
    }
  }

  const localSimilar = computeLocalSimilarPapers(paperId, localCorpus)

  // L5: Graceful fallback — prioritize matchedWork authoritative title before filename/extracted hints
  const fallbackQuery =
    trimmedManual ||
    matchedWork?.title ||
    matchedWork?.display_name ||
    hints.candidateTitles[0] ||
    cleanFilenameToTitleCandidate(paper.title) ||
    paper.title.replace(/_/g, ' ').trim()
  if (fallbackQuery) {
    try {
      const searchRes = await searchAcademicPapers(db, {
        query: fallbackQuery,
        sort: 'relevance',
        onlyOpenPdf: false
      })
      const selfTitleKey = normalizeTitleKey(fallbackQuery)
      const filtered = searchRes.items
        .filter((it) => {
          if (it.existingPaperId === paper.id) return false
          if (titleTokenSimilarity(it.title, fallbackQuery) >= 0.92) return false
          if (normalizeTitleKey(it.title) === selfTitleKey) return false
          return true
        })
        .slice(0, 10)

      if (filtered.length > 0) {
        const matchedWorkTitle = matchedWork?.title || fallbackQuery
        const fallbackWarnings = [
          `OpenAlex 暂未收录该文献引文图谱，已基于「${fallbackQuery.slice(0, 60)}」检索相似推荐`
        ]
        db.saveCachedRelatedPapers(paperId, {
          matchedWorkTitle,
          citedBy: [],
          related: filtered,
          references: [],
          warnings: fallbackWarnings
        })
        return {
          matchedWorkTitle,
          localSimilar,
          citedBy: [],
          related: filtered,
          references: [],
          warnings: fallbackWarnings
        }
      }
    } catch {
      // Fall through to clean message below
    }
  }

  return {
    matchedWorkTitle: null,
    localSimilar,
    citedBy: [],
    related: [],
    references: [],
    warnings: ['暂未自动匹配到该文献，可在上方输入真实论文标题、arXiv 号或 DOI 手动匹配。']
  }
}

export interface OpenPdfFallbackResult {
  arxivId: string | null
  pdfUrl: string | null
  doi: string | null
}

/**
 * Silently resolves an open-access PDF / arXiv link for discovered papers (e.g., from Scholar Inbox)
 * that lack direct pdfUrl / arxivId, using DOI lookup first and strict title matching against
 * OpenAlex & arXiv second.
 */
export async function resolveOpenPdfFallback(
  item: Pick<DiscoveryPaperItem, 'title' | 'doi' | 'arxivId' | 'pdfUrl'>,
  openAlexApiKey?: string
): Promise<OpenPdfFallbackResult | null> {
  if (item.arxivId || item.pdfUrl) {
    return {
      arxivId: item.arxivId ?? null,
      pdfUrl: item.pdfUrl ?? (item.arxivId ? `https://arxiv.org/pdf/${item.arxivId}.pdf` : null),
      doi: item.doi ?? null
    }
  }

  // 1. Exact DOI lookup via OpenAlex
  if (item.doi) {
    try {
      const work = await lookupOpenAlexByDoi(item.doi, openAlexApiKey)
      const parsed = work ? parseOpenAlexWork(work) : null
      if (parsed && (parsed.arxivId || parsed.pdfUrl)) {
        return {
          arxivId: parsed.arxivId,
          pdfUrl: parsed.pdfUrl,
          doi: parsed.doi ?? item.doi
        }
      }
    } catch {
      // Fall through to title lookup
    }
  }

  // 2. Strict title lookup across arXiv & OpenAlex
  const cleanTitle = (item.title ?? '').trim()
  if (cleanTitle.length < 8) return null

  const [arxivSettled, openAlexSettled] = await Promise.allSettled([
    searchArxiv(cleanTitle, 'relevance', 5),
    lookupOpenAlexByTitle(cleanTitle, openAlexApiKey)
  ])

  if (arxivSettled.status === 'fulfilled') {
    let bestItem: DiscoveryPaperItem | null = null
    let bestScore = 0
    for (const cand of arxivSettled.value) {
      if (!cand.arxivId && !cand.pdfUrl) continue
      const score = scoreTitleMatch(cleanTitle, cand.title)
      if (score > bestScore) {
        bestScore = score
        bestItem = cand
      }
    }
    if (bestItem && bestScore >= 0.82) {
      return {
        arxivId: bestItem.arxivId,
        pdfUrl: bestItem.pdfUrl,
        doi: bestItem.doi ?? item.doi ?? null
      }
    }
  }

  if (openAlexSettled.status === 'fulfilled' && openAlexSettled.value) {
    const parsed = parseOpenAlexWork(openAlexSettled.value)
    if (parsed && (parsed.arxivId || parsed.pdfUrl)) {
      const score = scoreTitleMatch(cleanTitle, parsed.title)
      if (score >= 0.8) {
        return {
          arxivId: parsed.arxivId,
          pdfUrl: parsed.pdfUrl,
          doi: parsed.doi ?? item.doi ?? null
        }
      }
    }
  }

  return null
}
