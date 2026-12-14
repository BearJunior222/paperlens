import type { LocalSimilarPaperItem, PaperRecord } from '@shared/types'

export interface LocalSimilarityCorpusDoc {
  paper: PaperRecord
  headPagesText?: string
}

export interface LocalSimilarityOptions {
  referencedLocalPaperIds?: Set<string>
  citingLocalPaperIds?: Set<string>
  limit?: number
  minScore?: number
}

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'been', 'have',
  'has', 'had', 'not', 'but', 'can', 'will', 'may', 'might', 'also', 'such', 'than', 'then',
  'into', 'onto', 'over', 'under', 'between', 'through', 'during', 'before', 'after', 'above',
  'below', 'about', 'against', 'their', 'there', 'these', 'those', 'which', 'where', 'when',
  'while', 'using', 'used', 'based', 'approach', 'method', 'methods', 'paper', 'study', 'work',
  'results', 'result', 'model', 'models', 'show', 'shows', 'shown', 'propose', 'proposed',
  'present', 'presented', 'demonstrate', 'evaluate', 'evaluated', 'experiments', 'experimental',
  'performance', 'achieve', 'achieves', 'achieved', 'different', 'various', 'several', 'many',
  'more', 'most', 'some', 'other', 'only', 'both', 'each', 'however', 'therefore', 'thus',
  'moreover', 'furthermore', 'first', 'second', 'third', 'new', 'novel', 'existing', 'recent',
  'section', 'figure', 'table', 'equation', 'introduction', 'conclusion', 'abstract', 'appendix',
  'et', 'al', 'eg', 'ie', 'vs', 'via', 'per', 'all', 'our', 'we', 'they', 'its', 'one', 'two',
  'three', 'can', 'use', 'high', 'low', 'large', 'small', 'well', 'very', 'much', 'task', 'tasks',
  'data', 'dataset', 'datasets', 'training', 'trained', 'input', 'output', 'layer', 'layers',
  'network', 'networks', 'learning', 'neural', 'deep', 'system', 'systems', 'problem', 'problems'
])

const ZH_STOP_CHARS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '个', '上', '也',
  '很', '到', '说', '要', '去', '你', '会', '着', '没有', '看', '好', '自己', '这', '那',
  '与', '及', '对', '中', '为', '等', '可', '以', '由', '于', '将', '把', '被', '从', '向',
  '或', '而', '但', '并', '且', '其', '该', '本', '文', '提', '出', '通', '过', '进', '行',
  '使', '用', '结', '果', '表', '明', '方', '法', '模', '型', '实', '验', '研', '究'
])

/**
 * Bilingual tokenizer tailored for academic text (English technical terms + Chinese 2-grams).
 * Zero external dependencies, zero disk cache.
 */
export function tokenizeAcademicText(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  const lower = text.toLowerCase()

  // 1. English words & hyphenated technical identifiers (e.g., kv-cache, gpt-4, attention, lora)
  const enMatches = lower.matchAll(/[a-z][a-z0-9-]{1,32}/g)
  for (const m of enMatches) {
    const raw = m[0].replace(/^-+|-+$/g, '')
    if (raw.length < 2 || EN_STOPWORDS.has(raw)) continue
    tokens.push(raw)
    if (raw.includes('-')) {
      for (const part of raw.split('-')) {
        if (part.length >= 2 && !EN_STOPWORDS.has(part)) {
          tokens.push(part)
        }
      }
    }
  }

  // 2. Chinese 2-grams over contiguous CJK runs
  const zhRuns = text.matchAll(/[\u4e00-\u9fa5]{2,}/g)
  for (const m of zhRuns) {
    const run = m[0]
    for (let i = 0; i < run.length - 1; i++) {
      const a = run[i]
      const b = run[i + 1]
      if (ZH_STOP_CHARS.has(a) && ZH_STOP_CHARS.has(b)) continue
      const gram = a + b
      tokens.push(gram)
    }
  }

  return tokens
}

function addWeightedTokens(
  tf: Map<string, number>,
  text: string | null | undefined,
  weight: number
): void {
  if (!text) return
  const tokens = tokenizeAcademicText(text)
  for (const tok of tokens) {
    tf.set(tok, (tf.get(tok) ?? 0) + weight)
  }
}

function buildDocumentTermWeights(doc: LocalSimilarityCorpusDoc): Map<string, number> {
  const tf = new Map<string, number>()
  const { paper, headPagesText } = doc

  addWeightedTokens(tf, paper.title, 3.0)
  if (paper.digest) {
    addWeightedTokens(tf, paper.digest.tldr, 2.2)
    addWeightedTokens(tf, paper.digest.problem, 1.8)
    addWeightedTokens(tf, paper.digest.method, 2.2)
    if (paper.digest.keyContributions.length > 0) {
      addWeightedTokens(tf, paper.digest.keyContributions.join(' '), 1.6)
    }
  }
  addWeightedTokens(tf, paper.abstract, 1.8)
  if (paper.tags.length > 0) {
    addWeightedTokens(tf, paper.tags.join(' '), 1.5)
  }
  if (headPagesText) {
    addWeightedTokens(tf, headPagesText.slice(0, 4200), 1.0)
  }

  // Sublinear TF dampening: 1 + ln(tf) so repeated boilerplate terms do not dominate
  for (const [term, count] of tf.entries()) {
    tf.set(term, 1 + Math.log(count))
  }
  return tf
}

function normalizeAuthorKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z\u4e00-\u9fa5\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function countSharedAuthors(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a.map(normalizeAuthorKey).filter((s) => s.length >= 3))
  let shared = 0
  for (const name of b) {
    const key = normalizeAuthorKey(name)
    if (key.length >= 3 && setA.has(key)) shared++
  }
  return shared
}

/**
 * Computes zero-cache, offline-capable local paper similarity using TF-IDF cosine similarity
 * plus explainable author / direct-citation / project signals.
 */
export function computeLocalSimilarPapers(
  targetPaperId: string,
  corpus: LocalSimilarityCorpusDoc[],
  options: LocalSimilarityOptions = {}
): LocalSimilarPaperItem[] {
  const targetDoc = corpus.find((d) => d.paper.id === targetPaperId)
  if (!targetDoc || corpus.length < 2) return []

  const limit = options.limit ?? 6
  const minScore = options.minScore ?? 0.08
  const referencedIds = options.referencedLocalPaperIds ?? new Set<string>()
  const citingIds = options.citingLocalPaperIds ?? new Set<string>()

  // 1. Build term-weight maps for all documents & document frequency (DF)
  const docTfs = new Map<string, Map<string, number>>()
  const df = new Map<string, number>()

  for (const doc of corpus) {
    const tf = buildDocumentTermWeights(doc)
    docTfs.set(doc.paper.id, tf)
    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1)
    }
  }

  const N = corpus.length
  const idf = (term: string): number => Math.log((N + 1) / ((df.get(term) ?? 0) + 1)) + 1

  // 2. Build weighted TF-IDF vector for target paper
  const targetTf = docTfs.get(targetPaperId)!
  const targetVec = new Map<string, number>()
  let targetNormSq = 0
  for (const [term, w] of targetTf.entries()) {
    const val = w * idf(term)
    targetVec.set(term, val)
    targetNormSq += val * val
  }
  const targetNorm = Math.sqrt(targetNormSq)

  // 3. Score each candidate paper in the local library
  const scored: LocalSimilarPaperItem[] = []

  for (const doc of corpus) {
    const cand = doc.paper
    if (cand.id === targetPaperId) continue

    const candTf = docTfs.get(cand.id)!
    let dot = 0
    let candNormSq = 0
    const sharedTermContribs: Array<{ term: string; contrib: number }> = []

    for (const [term, w] of candTf.entries()) {
      const candVal = w * idf(term)
      candNormSq += candVal * candVal
      const tVal = targetVec.get(term)
      if (tVal !== undefined) {
        const contrib = tVal * candVal
        dot += contrib
        sharedTermContribs.push({ term, contrib })
      }
    }

    const candNorm = Math.sqrt(candNormSq)
    const cosine = targetNorm > 0 && candNorm > 0 ? dot / (targetNorm * candNorm) : 0

    const reasons: string[] = []
    let boost = 0

    const isReferenced = referencedIds.has(cand.id)
    const isCiting = citingIds.has(cand.id)
    if (isReferenced) {
      reasons.push('本文引用')
      boost += 0.35
    }
    if (isCiting) {
      reasons.push('引用本文')
      boost += 0.35
    }

    const sharedAuthors = countSharedAuthors(targetDoc.paper.authors, cand.authors)
    if (sharedAuthors > 0) {
      reasons.push('共同作者')
      boost += Math.min(0.18, 0.09 * sharedAuthors)
    }

    if (targetDoc.paper.projectId && cand.projectId === targetDoc.paper.projectId) {
      boost += 0.02
    }

    const totalScore = Math.min(1, cosine + boost)
    const hasStrongSignal = isReferenced || isCiting || sharedAuthors > 0
    if (!hasStrongSignal && totalScore < minScore) continue

    sharedTermContribs.sort((a, b) => b.contrib - a.contrib)
    const sharedKeywords = sharedTermContribs
      .filter((x) => x.term.length >= 2)
      .slice(0, 4)
      .map((x) => x.term)

    scored.push({
      paperId: cand.id,
      title: cand.title,
      authors: cand.authors,
      projectId: cand.projectId,
      sourceType: cand.sourceType,
      sourceId: cand.sourceId,
      score: Number(totalScore.toFixed(3)),
      sharedKeywords,
      reasons
    })
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}
