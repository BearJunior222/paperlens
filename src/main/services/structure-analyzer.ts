import type {
  MindMapNode,
  NotationItem,
  PaperDigest,
  PaperRecord,
  SectionSummary
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { streamOpenAIChat } from './llm-client'

interface RawMindMapNode {
  id?: string
  label?: string
  title?: string
  note?: string
  pageNumber?: number | string | null
  children?: RawMindMapNode[]
}

interface DigestJsonPayload {
  tldr?: string
  problem?: string
  method?: string
  keyContributions?: string[]
  experiments?: string[]
  limitations?: string[]
  sections?: Array<{
    title?: string
    pageNumber?: number | null
    level?: number
    summary?: string
    keyPoints?: string[]
  }>
  mindMap?: RawMindMapNode
}

function toValidPageNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw)
  }
  if (typeof raw === 'string') {
    const m = raw.match(/\d+/)
    if (m) {
      const n = Number.parseInt(m[0], 10)
      if (Number.isFinite(n) && n >= 1) return n
    }
  }
  return null
}

function sanitizeStringList(raw: unknown, maxItems = 6): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
    .filter(Boolean)
    .slice(0, maxItems)
}

export function normalizeMindMapTree(
  raw: RawMindMapNode | undefined | null,
  fallbackTitle: string,
  fallbackSections: SectionSummary[] = [],
  fallbackContributions: string[] = []
): MindMapNode {
  const cleanTitle = fallbackTitle.trim().slice(0, 64) || '论文思维导图'

  const walk = (node: RawMindMapNode, pathId: string, depth: number): MindMapNode | null => {
    const label = String(node.label ?? node.title ?? '').replace(/\s+/g, ' ').trim()
    if (!label) return null
    const note = typeof node.note === 'string' ? node.note.replace(/\s+/g, ' ').trim() : undefined
    const pageNumber = toValidPageNumber(node.pageNumber)
    const children: MindMapNode[] = []
    if (depth < 3 && Array.isArray(node.children)) {
      let childIdx = 0
      for (const child of node.children) {
        if (children.length >= 8) break
        if (!child || typeof child !== 'object') continue
        const normalized = walk(child, `${pathId}-${childIdx}`, depth + 1)
        if (normalized) {
          children.push(normalized)
          childIdx++
        }
      }
    }
    return {
      id: pathId,
      label: label.slice(0, 80),
      ...(note ? { note: note.slice(0, 140) } : {}),
      ...(pageNumber ? { pageNumber } : { pageNumber: null }),
      ...(children.length > 0 ? { children } : {})
    }
  }

  if (raw && typeof raw === 'object') {
    const parsedRoot = walk(raw, 'n0', 0)
    if (parsedRoot && (parsedRoot.children?.length ?? 0) > 0) {
      return parsedRoot
    }
  }

  // Deterministic fallback tree built from sections & key contributions
  const fallbackChildren: MindMapNode[] = []
  if (fallbackContributions.length > 0) {
    fallbackChildren.push({
      id: 'n0-contrib',
      label: '核心要点',
      pageNumber: 1,
      children: fallbackContributions.slice(0, 5).map((c, idx) => ({
        id: `n0-contrib-${idx}`,
        label: c.slice(0, 64),
        pageNumber: null
      }))
    })
  }
  for (let i = 0; i < Math.min(fallbackSections.length, 6); i++) {
    const sec = fallbackSections[i]
    fallbackChildren.push({
      id: `n0-sec-${i}`,
      label: sec.title.slice(0, 64),
      note: sec.summary || undefined,
      pageNumber: sec.pageNumber,
      children: sec.keyPoints.slice(0, 3).map((pt, j) => ({
        id: `n0-sec-${i}-${j}`,
        label: pt.slice(0, 64),
        pageNumber: sec.pageNumber
      }))
    })
  }

  return {
    id: 'n0',
    label: cleanTitle,
    pageNumber: 1,
    children: fallbackChildren
  }
}

function sanitizeMermaidLabel(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[()[\]{}"`<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function mindMapToMermaid(root: MindMapNode): string {
  const lines: string[] = ['mindmap']
  const rootLabel = sanitizeMermaidLabel(root.label) || 'Paper'
  lines.push(`  root((${rootLabel}))`)

  const emit = (nodes: MindMapNode[] | undefined, depth: number): void => {
    if (!nodes || nodes.length === 0) return
    const indent = '  '.repeat(depth)
    for (const node of nodes) {
      const clean = sanitizeMermaidLabel(node.label)
      if (!clean) continue
      const suffix = node.pageNumber ? ` p.${node.pageNumber}` : ''
      lines.push(`${indent}${clean}${suffix}`)
      emit(node.children, depth + 1)
    }
  }

  emit(root.children, 2)
  return lines.join('\n')
}

function buildPaperDigestSample(
  pages: Array<{ pageNumber: number; rawText: string }>,
  maxTotalChars = 24000
): string {
  const perPageBudget = Math.max(950, Math.floor(maxTotalChars / Math.min(pages.length, 18)))
  const pageChunks: string[] = []
  let usedChars = 0

  for (const p of pages) {
    if (usedChars >= maxTotalChars) break
    const compact = p.rawText.replace(/\s+/g, ' ').trim()
    if (!compact) continue
    if (p.pageNumber > Math.ceil(pages.length * 0.65) && /^references\b/i.test(compact)) {
      break
    }
    const slice = compact.slice(0, perPageBudget)
    pageChunks.push(`=== 第 ${p.pageNumber} 页 ===\n${slice}`)
    usedChars += slice.length
  }

  return pageChunks.join('\n\n')
}

export async function generatePaperDigest(
  db: PaperLensDatabase,
  paperId: string
): Promise<PaperRecord> {
  const paper = db.getPaper(paperId)
  if (!paper) {
    throw new Error('找不到对应的文献记录')
  }
  const pages = db.getPaperPages(paperId)
  if (pages.length === 0) {
    throw new Error('该文献的全文索引尚未完成，请等待 PDF 加载完成后再试。')
  }

  const profile = db.getPreferredProfile(false)
  if (!profile) {
    throw new Error('尚未配置 AI 模型，请先点击右上角「设置」添加 OpenAI 兼容接口。')
  }

  const effectivePersona = db.resolveEffectivePaperPersona(paperId)
  const sampleText = buildPaperDigestSample(pages, 24000)

  const existingOutlineHint =
    paper.outline.length > 0
      ? `\n已检测到的 PDF 目录：\n${paper.outline
          .map((o) => `- ${o.title}${o.pageNumber ? ` (p.${o.pageNumber})` : ''}`)
          .join('\n')}`
      : ''

  const personaHint = effectivePersona.trim()
    ? `\n读者背景偏好：${effectivePersona.trim()}`
    : ''

  const systemPrompt = `你是面向 AI / 深度学习 / 算法论文精读的全文导读与思维导图提取专家。
请严格返回**合法 JSON 对象**（不要输出任何解释或 Markdown 包裹之外的文本），包含以下字段：
1. "tldr": 1–2 句高信息密度中文总览，说清本文做了什么、核心突破是什么。
2. "problem": 2–3 句概括研究背景与现有方法的核心痛点。
3. "method": 2–4 句概括本文核心方法、关键机制或算法流程。
4. "keyContributions": 字符串数组（3–5 条），精炼摘抄本论文最核心的创新点与技术要点。
5. "experiments": 字符串数组（2–4 条），概括主要实验设定、关键指标提升或消融结论。
6. "limitations": 字符串数组（1–3 条），指出隐含假设、计算开销或适用边界。
7. "sections": 按论文章节顺序给出的精读要点数组，每项含 {"title": string, "pageNumber": number|null, "level": 1|2, "summary": string, "keyPoints": string[]}。
8. "mindMap": 树状思维导图 JSON 对象，结构为 {"label": string, "note"?: string, "pageNumber"?: number|null, "children"?: [...]}：
   - 根节点 label 为论文简短中文/英文标题（≤24字）；
   - 一级分支 4 个左右（如「问题动机」「核心方法」「实验验证」「局限展望」）；
   - 每个一级分支下 2–4 个二级节点（节点 label 简洁精炼 ≤20字，尽量准确标注对应原文页码 pageNumber，便于点击跳页）。${personaHint}`

  const userPrompt = `论文标题：${paper.title}${existingOutlineHint}

以下为论文各页正文摘录：
${sampleText}

请严格输出合法 JSON：{"tldr": "...", "problem": "...", "method": "...", "keyContributions": [...], "experiments": [...], "limitations": [...], "sections": [...], "mindMap": {...}}`

  let rawResponse = ''
  await streamOpenAIChat({
    profile,
    temperature: 0.15,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ],
    onDelta: (delta) => {
      rawResponse += delta
    }
  })

  const parsed = parseLooseJson<DigestJsonPayload>(rawResponse)
  const sections: SectionSummary[] = (parsed.sections ?? [])
    .filter((s) => Boolean(s.title?.trim()))
    .map((s) => ({
      title: String(s.title).trim(),
      pageNumber: toValidPageNumber(s.pageNumber),
      level: s.level === 2 ? 2 : 1,
      summary: String(s.summary ?? '').trim(),
      keyPoints: sanitizeStringList(s.keyPoints, 4)
    }))

  const keyContributions = sanitizeStringList(parsed.keyContributions, 6)
  const experiments = sanitizeStringList(parsed.experiments, 5)
  const limitations = sanitizeStringList(parsed.limitations, 4)

  const mindMap = normalizeMindMapTree(
    parsed.mindMap,
    paper.title,
    sections,
    keyContributions
  )

  const digest: PaperDigest = {
    tldr: String(parsed.tldr ?? '').trim() || sections[0]?.summary || paper.abstract.slice(0, 220),
    problem: String(parsed.problem ?? '').trim(),
    method: String(parsed.method ?? '').trim(),
    keyContributions,
    experiments,
    limitations,
    mindMap,
    generatedAt: Date.now(),
    modelUsed: `${profile.name} (${profile.modelId})`
  }

  const updated = db.updatePaper(paperId, {
    digest,
    ...(sections.length > 0 ? { sectionSummaries: sections } : {})
  })
  if (!updated) {
    throw new Error('保存全文导读结果失败')
  }
  return updated
}

interface StructureJsonPayload {
  sections?: Array<{
    title?: string
    pageNumber?: number | null
    level?: number
    summary?: string
    keyPoints?: string[]
  }>
  notations?: Array<{
    symbol?: string
    meaning?: string
    dimension?: string
    firstPage?: number | null
    notes?: string
  }>
}

export async function analyzePaperStructureLight(
  db: PaperLensDatabase,
  paperId: string
): Promise<PaperRecord> {
  const paper = db.getPaper(paperId)
  if (!paper) {
    throw new Error('找不到对应的文献记录')
  }
  const pages = db.getPaperPages(paperId)
  if (pages.length === 0) {
    throw new Error('该文献的全文索引尚未完成，请等待 PDF 加载完成后再试。')
  }

  const profile = db.getPreferredProfile(false)
  if (!profile) {
    throw new Error('尚未配置 AI 模型，请先点击右上角「设置」添加 OpenAI 兼容接口。')
  }

  const effectivePersona = db.resolveEffectivePaperPersona(paperId)

  // Build compact budgeted full-paper digest (~22k chars max) covering start, middle methods, and experiments
  const maxTotalChars = 22000
  const perPageBudget = Math.max(900, Math.floor(maxTotalChars / Math.min(pages.length, 16)))
  const pageChunks: string[] = []
  let usedChars = 0

  for (const p of pages) {
    if (usedChars >= maxTotalChars) break
    const compact = p.rawText.replace(/\s+/g, ' ').trim()
    if (!compact) continue
    // Skip pure reference pages near the end to save tokens
    if (p.pageNumber > Math.ceil(pages.length * 0.65) && /^references\b/i.test(compact)) {
      break
    }
    const slice = compact.slice(0, perPageBudget)
    pageChunks.push(`=== 第 ${p.pageNumber} 页 ===\n${slice}`)
    usedChars += slice.length
  }

  const existingOutlineHint =
    paper.outline.length > 0
      ? `\n已检测到的 PDF 目录：\n${paper.outline
          .map((o) => `- ${o.title}${o.pageNumber ? ` (p.${o.pageNumber})` : ''}`)
          .join('\n')}`
      : ''

  const personaHint = effectivePersona.trim()
    ? `\n读者背景偏好：${effectivePersona.trim()}`
    : ''

  const systemPrompt = `你是面向 AI / 深度学习 / 算法论文精读的结构化提取助手。
请以低冗余、高信息密度的方式，从提供的论文文本中仅提取两项核心产物，并严格返回**合法 JSON 对象**（不要输出任何额外说明文字）：
1. "sections"：按论文章节顺序给出的轻量精读目录摘要数组，每项包含：
   - "title": 章节标题（保留原文编号和标题，或附简短中文）
   - "pageNumber": 起始页码数字（若不确定填 null）
   - "level": 层级 1 或 2
   - "summary": 1–2 句中文精炼概括本节核心内容
   - "keyPoints": 2–3 条简短技术要点（数组）
2. "notations"：全篇最关键的数学符号、损失函数、超参数或张量变量表（10–25 项），每项包含：
   - "symbol": 简洁符号（如 "Q, K, V"、"d_k"、"\\mathcal{L}_{KL}"）
   - "meaning": 清晰的中文含义
   - "dimension": 张量形状或类型（若文中有写，如 "[B, L, d]" 或 "标量"，无则空字符串）
   - "firstPage": 首次出现页码（数字或 null）
   - "notes": 一句补充说明（可选）${personaHint}`

  const userPrompt = `论文标题：${paper.title}${existingOutlineHint}

以下为论文各页正文摘录：
${pageChunks.join('\n\n')}

请严格输出 JSON：{"sections": [...], "notations": [...]}`

  let rawResponse = ''
  await streamOpenAIChat({
    profile,
    temperature: 0.15,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ],
    onDelta: (delta) => {
      rawResponse += delta
    }
  })

  const parsed = parseLooseJson<StructureJsonPayload>(rawResponse)
  const sections: SectionSummary[] = (parsed.sections ?? [])
    .filter((s) => Boolean(s.title?.trim()))
    .map((s) => ({
      title: String(s.title).trim(),
      pageNumber: typeof s.pageNumber === 'number' ? s.pageNumber : null,
      level: s.level === 2 ? 2 : 1,
      summary: String(s.summary ?? '').trim(),
      keyPoints: Array.isArray(s.keyPoints)
        ? s.keyPoints.map((k) => String(k).trim()).filter(Boolean).slice(0, 4)
        : []
    }))

  const autoNotations: NotationItem[] = (parsed.notations ?? [])
    .filter((n) => Boolean(n.symbol?.trim()) && Boolean(n.meaning?.trim()))
    .map((n) => ({
      symbol: String(n.symbol).trim(),
      meaning: String(n.meaning).trim(),
      dimension: n.dimension ? String(n.dimension).trim() : undefined,
      firstPage: typeof n.firstPage === 'number' ? n.firstPage : undefined,
      notes: n.notes ? String(n.notes).trim() : undefined,
      source: 'auto' as const
    }))

  // Preserve user-added manual notations, deduplicating by symbol
  const manualNotations = paper.notations.filter((n) => n.source !== 'auto')
  const seenSymbols = new Set(manualNotations.map((n) => n.symbol.toLowerCase()))
  const mergedNotations: NotationItem[] = [
    ...manualNotations,
    ...autoNotations.filter((n) => !seenSymbols.has(n.symbol.toLowerCase()))
  ]

  const updatedOutline =
    paper.outline.length > 0
      ? paper.outline
      : sections.map((s) => ({
          title: s.title,
          pageNumber: s.pageNumber,
          level: s.level
        }))

  const updated = db.updatePaper(paperId, {
    outline: updatedOutline,
    sectionSummaries: sections,
    notations: mergedNotations
  })

  if (!updated) {
    throw new Error('保存结构分析结果失败')
  }
  return updated
}

export function parseLooseJson<T>(raw: string): T {
  const cleaned = raw.trim()
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : cleaned

  try {
    return JSON.parse(candidate) as T
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1)) as T
    }
    throw new Error('模型返回的结构分析结果不是有效 JSON，请重试或切换能力更强的文本模型。')
  }
}
