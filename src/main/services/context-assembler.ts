import type {
  ContextPacket,
  NotationItem,
  OutlineNode,
  PaperPageIndex,
  PaperRecord
} from '@shared/types'

const CROSS_REF_PATTERNS: Array<{ type: string; regex: RegExp; searchPrefix: RegExp }> = [
  {
    type: 'Eq.',
    regex: /\b(?:Eqs?\.?|Equation)\s*\(?(\d+(?:\.\d+)?)\)?/gi,
    searchPrefix: /\(\s*ID\s*\)|(?:Eq\.?|Equation)\s*\(?ID\)?/i
  },
  {
    type: 'Fig.',
    regex: /\b(?:Figs?\.?|Figure)\s*(\d+[a-z]?)/gi,
    searchPrefix: /(?:Figure|Fig\.?)\s*ID\s*[:.]/i
  },
  {
    type: 'Table',
    regex: /\b(?:Tables?|Tab\.?)\s*(\d+[a-z]?)/gi,
    searchPrefix: /(?:Table|Tab\.?)\s*ID\s*[:.]/i
  },
  {
    type: 'Algorithm',
    regex: /\b(?:Algorithm|Alg\.?)\s*(\d+)/gi,
    searchPrefix: /(?:Algorithm|Alg\.?)\s*ID\b/i
  }
]

export function findCurrentSection(outline: OutlineNode[], pageNumber: number): string | null {
  if (!outline || outline.length === 0) return null
  let matched: OutlineNode | null = null
  for (const node of outline) {
    if (node.pageNumber !== null && node.pageNumber <= pageNumber) {
      matched = node
    }
  }
  return matched ? matched.title : null
}

function buildNormalizedStrippedIndex(text: string): {
  stripped: string
  indexMap: number[]
} {
  const chars: string[] = []
  const indexMap: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (/\s/.test(ch)) continue
    const norm = ch.normalize('NFKC').toLowerCase()
    for (let j = 0; j < norm.length; j++) {
      const nc = norm[j]
      if (/\s/.test(nc)) continue
      chars.push(nc)
      indexMap.push(i)
    }
  }
  return { stripped: chars.join(''), indexMap }
}

function normalizeQueryStripped(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
}

function locateSelectionInPage(
  cleanCurrent: string,
  selectedText: string
): { start: number; end: number } | null {
  const strippedQuery = normalizeQueryStripped(selectedText)
  if (strippedQuery.length < 4) return null

  const { stripped: strippedPage, indexMap } = buildNormalizedStrippedIndex(cleanCurrent)
  if (!strippedPage) return null

  // 1. Direct exact match on NFKC + whitespace-normalized prefix (handles Chinese CJK compatibility ideographs & PDF wrap spaces)
  const primaryProbe = strippedQuery.slice(0, Math.min(strippedQuery.length, 64))
  const exactIdx = strippedPage.indexOf(primaryProbe)
  if (exactIdx !== -1) {
    const start = indexMap[exactIdx]
    const endIdx = Math.min(strippedPage.length - 1, exactIdx + Math.min(strippedQuery.length, 160) - 1)
    const end = Math.min(cleanCurrent.length, (indexMap[endIdx] ?? start) + 1)
    return { start, end }
  }

  // 2. Multi-probe fuzzy anchoring (resilient to two-column PDF interleaved characters like "轻松理解每 在 个物体")
  const probeLen = Math.min(12, Math.max(6, Math.floor(strippedQuery.length / 4)))
  const fractions = [0, 0.15, 0.35, 0.55, 0.75]
  const hits: Array<{ pageIdx: number; queryOffset: number }> = []
  for (const frac of fractions) {
    const qOff = Math.min(
      Math.max(0, strippedQuery.length - probeLen),
      Math.floor(strippedQuery.length * frac)
    )
    const probe = strippedQuery.slice(qOff, qOff + probeLen)
    if (probe.length < 6) continue
    const hit = strippedPage.indexOf(probe)
    if (hit !== -1) {
      hits.push({ pageIdx: hit, queryOffset: qOff })
    }
  }

  if (hits.length === 0) return null
  hits.sort((a, b) => a.pageIdx - b.pageIdx)
  const first = hits[0]
  const approxStartStripped = Math.max(0, first.pageIdx - first.queryOffset)
  const start = indexMap[approxStartStripped] ?? indexMap[first.pageIdx]
  const approxEndStripped = Math.min(
    strippedPage.length - 1,
    approxStartStripped + Math.min(strippedQuery.length, 240)
  )
  const end = Math.min(cleanCurrent.length, (indexMap[approxEndStripped] ?? start) + 1)
  return { start, end }
}

const SECTION_BOUNDARY_RE =
  /(?:^|[\s。！？.!?])(?:摘要(?:\s|[。.:：]|$)|Abstract(?:\s|[.:]|$)|(?:\d+(?:\.\d+)*\.?\s*(?:引言|绪论|相关工作|研究背景|方法|预备知识|实验|实验结果|讨论|局限|结论|总结|参考文献|附录|Introduction|Related\s+Work|Background|Preliminaries|Method(?:ology|s)?|Approach|Experiments?|Evaluation|Results?|Discussion|Limitations?|Conclusion|References|Appendix))(?:\s|[。.:：]|$)|(?:图\s*\d+\s*[.。:：]|表\s*\d+\s*[.。:：]|Figure\s*\d+\s*[:.]|Fig\.\s*\d+\s*[:.]|Table\s*\d+\s*[:.]))/gi

function clipAtSectionBoundaries(
  cleanCurrent: string,
  rawStart: number,
  matchStart: number,
  matchEnd: number,
  rawEnd: number
): { start: number; end: number } {
  let start = rawStart
  let end = rawEnd

  // Never walk backward across an earlier Abstract / Section / Figure-caption heading
  if (matchStart > rawStart) {
    const beforeSlice = cleanCurrent.slice(rawStart, matchStart)
    let lastBoundaryOffset = -1
    for (const m of beforeSlice.matchAll(SECTION_BOUNDARY_RE)) {
      if (m.index !== undefined) {
        lastBoundaryOffset = m.index
      }
    }
    if (lastBoundaryOffset !== -1) {
      start = rawStart + lastBoundaryOffset
    }
  }

  // Never walk forward across a subsequent Section / Figure-caption / References heading
  if (rawEnd > matchEnd) {
    const afterSlice = cleanCurrent.slice(matchEnd, rawEnd)
    for (const m of afterSlice.matchAll(SECTION_BOUNDARY_RE)) {
      if (m.index !== undefined && m.index > 0) {
        end = matchEnd + m.index
        break
      }
    }
  }

  return { start: Math.max(0, start), end: Math.min(cleanCurrent.length, end) }
}

export function extractSurroundingWindowWithMeta(
  pages: PaperPageIndex[],
  pageNumber: number,
  selectedText: string,
  windowChars = 360,
  options?: { stitchPageEdges?: boolean; fallbackPageCap?: number }
): { text: string; matched: boolean } {
  const stitchPageEdges = options?.stitchPageEdges ?? false
  const pageMap = new Map<number, PaperPageIndex>()
  for (const p of pages) {
    pageMap.set(p.pageNumber, p)
  }

  const current = pageMap.get(pageNumber)?.rawText ?? ''
  if (!current) return { text: '', matched: false }

  const cleanCurrent = current.replace(/\s+/g, ' ')
  const located = locateSelectionInPage(cleanCurrent, selectedText)

  if (!located) {
    const cap = options?.fallbackPageCap ?? Math.min(windowChars * 2, 500)
    if (!stitchPageEdges) {
      return { text: `[第 ${pageNumber} 页局部正文] ${cleanCurrent.slice(0, cap)}`, matched: false }
    }
    const prevTail = (pageMap.get(pageNumber - 1)?.rawText ?? '').replace(/\s+/g, ' ').slice(-200)
    const nextHead = (pageMap.get(pageNumber + 1)?.rawText ?? '').replace(/\s+/g, ' ').slice(0, 200)
    const combined = [
      prevTail ? `[第 ${pageNumber - 1} 页末尾] ${prevTail}` : '',
      `[第 ${pageNumber} 页正文] ${cleanCurrent.slice(0, cap)}`,
      nextHead ? `[第 ${pageNumber + 1} 页开头] ${nextHead}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')
    return { text: combined, matched: false }
  }

  const rawStart = Math.max(0, located.start - windowChars)
  const rawEnd = Math.min(cleanCurrent.length, located.end + windowChars)
  const clipped = clipAtSectionBoundaries(
    cleanCurrent,
    rawStart,
    located.start,
    located.end,
    rawEnd
  )
  let excerpt = cleanCurrent.slice(clipped.start, clipped.end).trim()

  // Only stitch adjacent page boundary when the selection genuinely touches the page edge
  if (stitchPageEdges) {
    if (clipped.start < 120 && clipped.start === rawStart) {
      const prevText = (pageMap.get(pageNumber - 1)?.rawText ?? '').replace(/\s+/g, ' ')
      if (prevText) {
        excerpt = `[第 ${pageNumber - 1} 页接续] ${prevText.slice(-220)}\n\n${excerpt}`
      }
    }
    if (cleanCurrent.length - clipped.end < 120 && clipped.end === rawEnd) {
      const nextText = (pageMap.get(pageNumber + 1)?.rawText ?? '').replace(/\s+/g, ' ')
      if (nextText) {
        excerpt = `${excerpt}\n\n[第 ${pageNumber + 1} 页接续] ${nextText.slice(0, 220)}`
      }
    }
  } else {
    if (located.start < 40 && clipped.start === rawStart) {
      const prevText = (pageMap.get(pageNumber - 1)?.rawText ?? '').replace(/\s+/g, ' ')
      if (prevText) {
        excerpt = `[第 ${pageNumber - 1} 页接续] ${prevText.slice(-160)}\n\n${excerpt}`
      }
    }
    if (cleanCurrent.length - located.end < 40 && clipped.end === rawEnd) {
      const nextText = (pageMap.get(pageNumber + 1)?.rawText ?? '').replace(/\s+/g, ' ')
      if (nextText) {
        excerpt = `${excerpt}\n\n[第 ${pageNumber + 1} 页接续] ${nextText.slice(0, 160)}`
      }
    }
  }

  return { text: excerpt, matched: true }
}

export function extractSurroundingWindow(
  pages: PaperPageIndex[],
  pageNumber: number,
  selectedText: string,
  windowChars = 360,
  options?: { stitchPageEdges?: boolean; fallbackPageCap?: number }
): string {
  return extractSurroundingWindowWithMeta(pages, pageNumber, selectedText, windowChars, options).text
}

export function extractCrossReferences(
  pages: PaperPageIndex[],
  sourceText: string,
  currentPageNumber: number,
  maxRefs = 4
): Array<{ label: string; pageNumber: number; excerpt: string }> {
  const results: Array<{ label: string; pageNumber: number; excerpt: string }> = []
  const seen = new Set<string>()

  for (const pattern of CROSS_REF_PATTERNS) {
    const matches = sourceText.matchAll(pattern.regex)
    for (const match of matches) {
      const refId = match[1]
      const key = `${pattern.type}:${refId}`
      if (seen.has(key)) continue
      seen.add(key)

      const escapedId = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const targetRegex = new RegExp(pattern.searchPrefix.source.replace(/ID/g, escapedId), 'i')

      for (const page of pages) {
        const compact = page.rawText.replace(/\s+/g, ' ')
        const found = compact.match(targetRegex)
        if (found && found.index !== undefined) {
          // Prefer cross-page definition or caption
          if (page.pageNumber === currentPageNumber && pattern.type === 'Eq.') {
            continue
          }
          const begin = Math.max(0, found.index - 120)
          const finish = Math.min(compact.length, found.index + 320)
          results.push({
            label: `${pattern.type} ${refId}`,
            pageNumber: page.pageNumber,
            excerpt: compact.slice(begin, finish).trim()
          })
          break
        }
      }

      if (results.length >= maxRefs) {
        return results
      }
    }
  }

  return results
}

function matchesNotationSymbol(symbol: string, text: string): boolean {
  const cleaned = symbol.replace(/[$\\{}]/g, '').trim()
  if (!cleaned) return false
  if (/^[a-z]$/.test(cleaned)) {
    return new RegExp(`(^|[^A-Za-z])${cleaned}($|[^A-Za-z])`).test(text)
  }
  if (/^[A-Z]$/.test(cleaned)) {
    return new RegExp(`(^|[^A-Za-z])${cleaned}($|[^a-z])`).test(text)
  }
  return text.includes(cleaned)
}

export function selectRelevantNotations(
  notations: NotationItem[],
  combinedText: string,
  maxItems = 12,
  strictOnly = false
): NotationItem[] {
  if (!notations || notations.length === 0) return []
  const matched = notations.filter((item) => matchesNotationSymbol(item.symbol, combinedText))
  if (strictOnly || matched.length >= maxItems) {
    return matched.slice(0, maxItems)
  }
  const rest = notations.filter((item) => !matched.includes(item))
  return [...matched, ...rest].slice(0, maxItems)
}

export interface AssembleContextOptions {
  compactForFollowUp?: boolean
  followUpQuestion?: string
  quotedExcerpt?: string | null
  attachedTexts?: string[]
}

const TECHNICAL_TERM_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'about',
  'paper',
  'method',
  'model',
  'object',
  'action',
  'task',
  'table',
  'figure',
  'section',
  'equation',
  'algorithm',
  'using',
  'based',
  'given',
  'where',
  'which'
])

const DEFINITION_CUE_RE =
  /(?:\b(?:define[ds]?|denote[ds]?|represent[ds]?|refer[ds]?\s+to|consist[ds]?\s+of|where\b|called|named|is\s+a|computes?|predicts?)\b|定义为|记为|记作|表示为|指的是|是指|称为|命名为|用来|用于|衡量|采用一个|本质上是|由.*组成|预测.*的)/i

export function extractDistinctiveTechnicalTerms(sourceText: string): string[] {
  const normalized = sourceText.normalize('NFKC')
  const terms: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const clean = raw.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key) || TECHNICAL_TERM_STOPWORDS.has(key)) return
    seen.add(key)
    terms.push(clean)
  }

  // 1. Subscripted math / architecture symbols (e.g. d_k, f_p, D_r, a_p, R_{z|p}, SO(3), SE(3))
  for (const m of normalized.matchAll(/\b(?:[A-Za-z]{1,4}_\{?[A-Za-z0-9|,]+\}?|(?:SO|SE)\(\d+\))\b/g)) {
    add(m[0])
  }
  // 2. Distinctive CamelCase / alphanumeric / hyphenated technical identifiers (e.g. PointNet++, ResNet-18, KV-cache, cVAE, LoRA, MLP, UNet)
  for (const m of normalized.matchAll(
    /\b(?:[A-Z][a-z0-9]*[A-Z][A-Za-z0-9_+-]*|[a-z]+[A-Z][A-Za-z0-9_+-]*|[A-Z]{2,}[A-Za-z0-9_+-]*|[A-Za-z]+-[A-Za-z0-9]+)\b/g
  )) {
    if (m[0].length >= 2 && m[0].length <= 28) {
      add(m[0])
    }
  }
  // 3. Chinese technical module / concept phrases ending in concrete technical heads (avoid everyday intro prose)
  for (const m of normalized.matchAll(
    /[\u4e00-\u9fff]{2,5}(?:模块|网络|得分|机制|损失|分布|特征|提议|评分|编码器|解码器|基元|原语|策略|表示|注意力|归一化|矩阵|变换|架构|主干|分支|向量|张量|算法)/g
  )) {
    add(m[0])
  }

  return terms.slice(0, 10)
}

export function extractCrossPageTermDefinitions(
  pages: PaperPageIndex[],
  sourceText: string,
  currentPageNumber: number,
  maxItems = 2
): Array<{ term: string; pageNumber: number; excerpt: string }> {
  if (!pages.length || maxItems <= 0) return []
  const terms = extractDistinctiveTechnicalTerms(sourceText)
  if (terms.length === 0) return []

  const candidates: Array<{
    term: string
    pageNumber: number
    excerpt: string
    score: number
  }> = []
  const seenPages = new Set<number>()

  for (const term of terms) {
    let bestForTerm: { term: string; pageNumber: number; excerpt: string; score: number } | null =
      null
    const termLower = term.toLowerCase()
    const isShortAscii = /^[A-Za-z0-9_+-]{2,3}$/.test(term)
    const boundaryRe = isShortAscii
      ? new RegExp(`(^|[^A-Za-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_])`, 'i')
      : null

    for (const page of pages) {
      if (page.pageNumber === currentPageNumber) continue
      const compact = page.rawText.normalize('NFKC').replace(/\s+/g, ' ').trim()
      if (!compact) continue

      let hitIdx = -1
      if (boundaryRe) {
        const bm = compact.match(boundaryRe)
        if (bm && bm.index !== undefined) {
          hitIdx = bm.index + (bm[1]?.length ?? 0)
        }
      } else {
        hitIdx = compact.toLowerCase().indexOf(termLower)
      }
      if (hitIdx === -1) continue

      // Skip matches inside Page 1 Abstract block so high-level abstract summary never sneaks back in
      if (page.pageNumber === 1) {
        const beforeHit = compact.slice(Math.max(0, hitIdx - 420), hitIdx)
        const hasAbstractBefore = /(?:摘要|Abstract)/i.test(beforeHit)
        const hasIntroBetween = /(?:1\.?\s*(?:引言|绪论|Introduction))/i.test(beforeHit)
        if (hasAbstractBefore && !hasIntroBetween) {
          continue
        }
      }

      const start = Math.max(0, hitIdx - 70)
      const end = Math.min(compact.length, hitIdx + term.length + 150)
      const excerpt = compact.slice(start, end).trim()
      const hasDefCue = DEFINITION_CUE_RE.test(excerpt)
      const isEarlierPage = page.pageNumber < currentPageNumber

      // Require either an earlier-page origin or an explicit definition cue so random mentions are ignored
      if (!isEarlierPage && !hasDefCue) continue

      let score = 10
      if (isEarlierPage) score += 30
      if (hasDefCue) score += 20
      if (term.includes('_') || /(?:模块|网络|损失|得分|基元|编码器|解码器|注意力)/.test(term)) {
        score += 10
      }

      if (!bestForTerm || score > bestForTerm.score) {
        bestForTerm = { term, pageNumber: page.pageNumber, excerpt, score }
      }
    }

    if (bestForTerm) {
      candidates.push(bestForTerm)
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.pageNumber - b.pageNumber)
  const results: Array<{ term: string; pageNumber: number; excerpt: string }> = []
  for (const c of candidates) {
    if (results.length >= maxItems) break
    if (seenPages.has(c.pageNumber) && results.some((r) => r.excerpt === c.excerpt)) continue
    seenPages.add(c.pageNumber)
    results.push({ term: c.term, pageNumber: c.pageNumber, excerpt: c.excerpt })
  }
  return results
}

export interface AssembleContextResult {
  packet: ContextPacket
  surroundingMatched: boolean
}

export function assembleContextPacketWithMeta(
  paper: PaperRecord,
  pages: PaperPageIndex[],
  pageNumber: number,
  selectedText: string,
  options?: AssembleContextOptions
): AssembleContextResult {
  const compact = Boolean(options?.compactForFollowUp)
  const windowRes = extractSurroundingWindowWithMeta(
    pages,
    pageNumber,
    selectedText,
    compact ? 260 : 360,
    { stitchPageEdges: false, fallbackPageCap: compact ? 450 : 500 }
  )
  const currentSection = findCurrentSection(paper.outline, pageNumber)

  // Always restrict cross-reference and notation matching strictly to the selected/quoted/attached
  // anchor (+ current follow-up question), NEVER unrelated surrounding paragraphs.
  const focusAnchorText = [
    selectedText,
    options?.quotedExcerpt ?? '',
    ...(options?.attachedTexts ?? []),
    options?.followUpQuestion ?? ''
  ]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n')

  const crossReferences = extractCrossReferences(
    pages,
    focusAnchorText,
    pageNumber,
    compact ? 2 : 3
  )
  const relevantNotations = selectRelevantNotations(
    paper.notations,
    focusAnchorText,
    compact ? 6 : 8,
    true
  )

  // Initial breakdown ONLY: lightweight outline roadmap + 1–2 cross-page term/symbol definitions
  // (follow-ups stay purely local unless user explicitly attaches/references another page)
  const paperOutline =
    !compact && paper.outline.length > 0
      ? paper.outline
          .slice(0, 16)
          .map((o) => `${o.title}${o.pageNumber ? ` (p.${o.pageNumber})` : ''}`)
      : undefined

  const relatedDefinitions = !compact
    ? extractCrossPageTermDefinitions(pages, focusAnchorText, pageNumber, 2)
    : undefined

  return {
    packet: {
      paperTitle: paper.title,
      // Never inject whole-paper abstract into selection breakdown or follow-ups so high-level paper summary never hijacks focus
      paperAbstract: '',
      currentSection,
      ...(paperOutline && paperOutline.length > 0 ? { paperOutline } : {}),
      surroundingText: windowRes.text,
      crossReferences,
      ...(relatedDefinitions && relatedDefinitions.length > 0 ? { relatedDefinitions } : {}),
      relevantNotations
    },
    surroundingMatched: windowRes.matched
  }
}

export function assembleContextPacket(
  paper: PaperRecord,
  pages: PaperPageIndex[],
  pageNumber: number,
  selectedText: string,
  options?: AssembleContextOptions
): ContextPacket {
  return assembleContextPacketWithMeta(paper, pages, pageNumber, selectedText, options).packet
}

const BROAD_PAPER_QUESTION_RE =
  /(?:总结全文|概括全文|全文总结|整篇论文|整体框架|整体架构|主要贡献|核心贡献|论文贡献|全部实验|所有实验|总体局限|思维导图|全篇脉络|summarize\s+(?:the\s+)?(?:whole\s+)?paper|overall\s+(?:architecture|framework|contribution)|main\s+contributions?)/i

/**
 * Returns true only when the user explicitly asks for a whole-paper macro summary/overview.
 * Narrow detail questions, quoted-sentence follow-ups, and cross-page reference questions return false.
 */
export function isBroadFullPaperQuestion(question: string): boolean {
  const trimmed = question.trim()
  if (!trimmed) return false
  return BROAD_PAPER_QUESTION_RE.test(trimmed)
}

const FOCUS_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'what',
  'why',
  'how',
  'when',
  'where',
  'which',
  'does',
  'into',
  'about',
  'their',
  'there',
  'these',
  'those',
  'then',
  'than',
  'have',
  'has',
  'been',
  'were',
  'will',
  'would',
  'could',
  'should',
  'using',
  'used',
  'based',
  'paper',
  'method',
  'model'
])

function extractFocusQueryTerms(text: string): string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  const add = (tok: string) => {
    const clean = tok.trim().toLowerCase()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    terms.push(clean)
  }

  // Exact structural references like Table 2, Fig. 3, Eq. (4), Algorithm 1
  for (const m of text.matchAll(/\b(?:eqs?\.?|equation|figs?\.?|figure|tables?|tab\.?|algorithm|alg\.?)\s*\(?(\d+[a-z]?)\)?/gi)) {
    add(m[0].replace(/\s+/g, ' '))
  }
  // English / technical identifiers (including hyphenated/alphanumeric terms like LoRA, L2, KV-cache)
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,28}/g)) {
    const lower = m[0].toLowerCase()
    if (lower.length >= 2 && !FOCUS_STOPWORDS.has(lower)) {
      add(lower)
    }
  }
  // Chinese 2-4 char chunks (skip ultra-generic question filler)
  for (const m of text.matchAll(/[\u4e00-\u9fff]{2,8}/g)) {
    const seg = m[0]
    if (/^(?:请问|一下|什么|为什么|怎么|如何|这里|这个|那个|解释|说明|一下吗|能否|可以)$/.test(seg)) {
      continue
    }
    add(seg)
    if (seg.length > 4) {
      add(seg.slice(0, 2))
      add(seg.slice(-2))
    }
  }
  return terms.slice(0, 24)
}

function extractExplicitPageMentions(text: string): number[] {
  const pages = new Set<number>()
  for (const m of text.matchAll(/(?:\bp\.?\s*(\d{1,3})\b|第\s*(\d{1,3})\s*页|page\s+(\d{1,3})\b)/gi)) {
    const num = Number.parseInt(m[1] || m[2] || m[3] || '', 10)
    if (Number.isFinite(num) && num >= 1 && num <= 500) {
      pages.add(num)
    }
  }
  return Array.from(pages)
}

function extractBestWindowFromPage(cleanText: string, terms: string[], windowChars: number): string {
  if (cleanText.length <= windowChars) return cleanText
  const lower = cleanText.toLowerCase()
  let bestPos = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1) {
      bestPos = idx
      break
    }
  }
  if (bestPos === -1) {
    return `${cleanText.slice(0, windowChars)}...`
  }
  const start = Math.max(0, bestPos - Math.floor(windowChars * 0.35))
  const end = Math.min(cleanText.length, start + windowChars)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < cleanText.length ? '...' : ''
  return `${prefix}${cleanText.slice(start, end)}${suffix}`
}

/**
 * Assembles a tight, query-focused context (typically 4,000–7,500 chars instead of 48,000 chars)
 * for targeted follow-up turns in full-paper chat so the whole paper never drowns out the user's question.
 */
export function assembleFocusedPaperContext(params: {
  paper: PaperRecord
  pages: PaperPageIndex[]
  focusText: string
  secondaryFocusText?: string
  priorityPages?: number[]
  maxChars?: number
  maxPages?: number
  includeOutline?: boolean
}): string {
  const {
    paper,
    pages,
    focusText,
    secondaryFocusText = '',
    priorityPages = [],
    maxChars = 6500,
    maxPages = 3,
    includeOutline = true
  } = params
  const headerParts: string[] = [`论文标题：${paper.title}`]
  if (includeOutline && paper.outline.length > 0) {
    const outlineLines = paper.outline
      .slice(0, 20)
      .map((o) => `- ${o.title}${o.pageNumber ? ` (p.${o.pageNumber})` : ''}`)
    headerParts.push(`章节目录：\n${outlineLines.join('\n')}`)
  }
  const relevantNotations = selectRelevantNotations(paper.notations, focusText, 8, true)
  if (relevantNotations.length > 0) {
    const notationLines = relevantNotations.map(
      (n) => `- ${n.symbol}: ${n.meaning}${n.dimension ? ` [维度: ${n.dimension}]` : ''}`
    )
    headerParts.push(`相关符号表：\n${notationLines.join('\n')}`)
  }

  const headerText = headerParts.join('\n\n')
  if (pages.length === 0) {
    const abs = paper.abstract.trim().slice(0, 320)
    return abs ? `${headerText}\n\n摘要节选：${abs}` : headerText
  }

  const primaryTerms = extractFocusQueryTerms(focusText)
  const primarySet = new Set(primaryTerms)
  const secondaryTerms = secondaryFocusText
    ? extractFocusQueryTerms(secondaryFocusText).filter((t) => !primarySet.has(t))
    : []
  const mentionedPages = new Set<number>([
    ...priorityPages,
    ...extractExplicitPageMentions(focusText)
  ])

  const scored = pages
    .map((p) => {
      const clean = p.rawText.replace(/\s+/g, ' ').trim()
      if (!clean) return { page: p, clean, score: -1 }
      const lower = clean.toLowerCase()
      let score = mentionedPages.has(p.pageNumber) ? 120 : 0
      for (const term of primaryTerms) {
        if (lower.includes(term)) {
          score += term.length >= 4 ? 12 : 5
        }
      }
      if (primaryTerms.length < 3) {
        for (const term of secondaryTerms) {
          if (lower.includes(term)) {
            score += 2
          }
        }
      }
      return { page: p, clean, score }
    })
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score || a.page.pageNumber - b.page.pageNumber)

  const selected = scored.filter((s) => s.score > 0).slice(0, Math.max(1, maxPages))
  const fallbackSelected = selected.length > 0 ? selected : scored.slice(0, Math.min(2, maxPages))
  const windowTerms = primaryTerms.length > 0 ? primaryTerms : secondaryTerms

  const budget = Math.max(1400, maxChars - headerText.length - 120)
  const perPageWindow = Math.max(
    600,
    Math.min(1200, Math.floor(budget / Math.max(1, fallbackSelected.length)))
  )
  const snippets: string[] = []
  let used = 0

  for (const entry of fallbackSelected.sort((a, b) => a.page.pageNumber - b.page.pageNumber)) {
    const excerpt = extractBestWindowFromPage(entry.clean, windowTerms, perPageWindow)
    const block = `[第 ${entry.page.pageNumber} 页相关片段]\n${excerpt}`
    if (used + block.length > budget && snippets.length > 0) break
    snippets.push(block)
    used += block.length + 2
  }

  return `${headerText}\n\n---\n\n与本次追问最相关的原文片段（仅作低权重核对参考）：\n${snippets.join('\n\n')}`
}

export function assembleFullPaperContext(
  paper: PaperRecord,
  pages: PaperPageIndex[],
  maxChars = 48000
): string {
  const headerParts: string[] = [`论文标题：${paper.title}`]
  if (paper.authors.length > 0) {
    headerParts.push(`作者：${paper.authors.slice(0, 12).join(', ')}`)
  }
  if (paper.abstract.trim()) {
    headerParts.push(`摘要：${paper.abstract.trim().slice(0, 2000)}`)
  }
  if (paper.outline.length > 0) {
    const outlineLines = paper.outline
      .slice(0, 40)
      .map((o) => `${'  '.repeat(Math.max(0, o.level - 1))}- ${o.title}${o.pageNumber ? ` (p.${o.pageNumber})` : ''}`)
    headerParts.push(`目录结构：\n${outlineLines.join('\n')}`)
  }
  if (paper.notations.length > 0) {
    const notationLines = paper.notations
      .slice(0, 30)
      .map((n) => `- ${n.symbol}: ${n.meaning}${n.dimension ? ` [维度: ${n.dimension}]` : ''}`)
    headerParts.push(`已记录符号表：\n${notationLines.join('\n')}`)
  }

  const headerText = headerParts.join('\n\n')
  const sortedPages = [...pages].sort((a, b) => a.pageNumber - b.pageNumber)
  if (sortedPages.length === 0) {
    return `${headerText}\n\n（注：当前论文全文文本尚未完成索引，请结合已有标题与摘要作答。）`
  }

  const budget = Math.max(4000, maxChars - headerText.length - 120)
  const pageChunks: string[] = []
  let used = 0
  let truncated = false

  for (const p of sortedPages) {
    const clean = p.rawText.replace(/\s+/g, ' ').trim()
    if (!clean) continue
    const block = `[第 ${p.pageNumber} 页]\n${clean}`
    if (used + block.length > budget) {
      const remaining = budget - used
      if (remaining > 200) {
        pageChunks.push(`${block.slice(0, remaining)}...`)
      }
      truncated = true
      break
    }
    pageChunks.push(block)
    used += block.length + 2
  }

  const body = pageChunks.join('\n\n')
  const suffix = truncated
    ? `\n\n（注：因论文篇幅较长，已按页截断保留前 ${pageChunks.length}/${sortedPages.length} 页核心全文。）`
    : ''
  return `${headerText}\n\n---\n\n论文全文内容：\n${body}${suffix}`
}
