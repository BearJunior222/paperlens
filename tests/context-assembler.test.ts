import { describe, expect, it } from 'vitest'
import type { PaperPageIndex, PaperRecord } from '@shared/types'
import {
  assembleContextPacket,
  assembleContextPacketWithMeta,
  assembleFocusedPaperContext,
  assembleFullPaperContext,
  isBroadFullPaperQuestion
} from '../src/main/services/context-assembler'

const samplePaper: PaperRecord = {
  id: 'p1',
  projectId: null,
  folderId: null,
  title: 'Attention Is All You Need',
  authors: ['Ashish Vaswani'],
  abstract: 'We propose a new simple network architecture, the Transformer, based solely on attention.',
  sourceType: 'arxiv',
  sourceId: '1706.03762',
  filePath: 'source.pdf',
  pageCount: 4,
  lastReadPage: 1,
  tags: [],
  outline: [
    { title: '1 Introduction', pageNumber: 1, level: 1 },
    { title: '3 Model Architecture', pageNumber: 2, level: 1 },
    { title: '3.2 Attention', pageNumber: 3, level: 2 }
  ],
  sectionSummaries: [],
  digest: null,
  notations: [
    { symbol: 'd_k', meaning: 'Dimension of query and key vectors' },
    { symbol: 'Q', meaning: 'Query matrix' },
    { symbol: 'Z_unused', meaning: 'Unrelated notation' }
  ],
  readerPersona: '',
  lastReadAt: null,
  createdAt: 1,
  updatedAt: 1
}

const samplePages: PaperPageIndex[] = [
  {
    paperId: 'p1',
    pageNumber: 1,
    rawText: 'Figure 1: The Transformer - model architecture with encoder and decoder stacks.',
    blocks: []
  },
  {
    paperId: 'p1',
    pageNumber: 2,
    rawText: 'We define the dot-product score in Equation (1) as score = QK^T / sqrt(d_k).',
    blocks: []
  },
  {
    paperId: 'p1',
    pageNumber: 3,
    rawText:
      'In Section 3.2 we compute Scaled Dot-Product Attention using Eq. (1) and illustrate it in Fig. 1. For large values of d_k, the dot products grow large in magnitude.',
    blocks: []
  },
  {
    paperId: 'p1',
    pageNumber: 4,
    rawText: 'Table 1: Maximum path lengths and per-layer complexity for different layer types.',
    blocks: []
  }
]

describe('assembleContextPacket', () => {
  it('resolves section anchor, cross references, and relevant notations', () => {
    const packet = assembleContextPacket(
      samplePaper,
      samplePages,
      3,
      'using Eq. (1) and illustrate it in Fig. 1. For large values of d_k'
    )

    expect(packet.currentSection).toBe('3.2 Attention')
    expect(packet.surroundingText).toContain('Scaled Dot-Product Attention')
    expect(packet.crossReferences.some((r) => r.label === 'Eq. 1' && r.pageNumber === 2)).toBe(true)
    expect(packet.crossReferences.some((r) => r.label === 'Fig. 1' && r.pageNumber === 1)).toBe(true)
    expect(packet.relevantNotations[0].symbol).toBe('d_k')
  })

  it('assembles ordered full-paper context including metadata, notations, and all pages', () => {
    const full = assembleFullPaperContext(samplePaper, samplePages)
    expect(full).toContain('Attention Is All You Need')
    expect(full).toContain('[第 1 页]')
    expect(full).toContain('[第 4 页]')
    expect(full).toContain('d_k: Dimension of query and key vectors')
    expect(full).toContain('Table 1: Maximum path lengths')
  })

  it('distinguishes broad full-paper questions from narrow follow-up questions and builds focused snippets', () => {
    expect(isBroadFullPaperQuestion('请总结全文的核心贡献')).toBe(true)
    expect(isBroadFullPaperQuestion('为什么这里要除以 sqrt(d_k)？')).toBe(false)
    expect(isBroadFullPaperQuestion('Table 1 中的路径长度怎么算出来的？')).toBe(false)

    // Add unrelated filler pages to verify focused context omits irrelevant prose
    const manyPages: PaperPageIndex[] = [
      ...samplePages,
      ...Array.from({ length: 8 }, (_, idx) => ({
        paperId: 'p1',
        pageNumber: idx + 5,
        rawText: `Appendix filler page ${idx + 5}: ` + 'unrelated background text '.repeat(80),
        blocks: []
      }))
    ]

    const full = assembleFullPaperContext(samplePaper, manyPages)
    const focused = assembleFocusedPaperContext({
      paper: samplePaper,
      pages: manyPages,
      focusText: 'Table 1 中的 Maximum path lengths 是如何计算的？',
      priorityPages: [4],
      maxChars: 3000
    })

    expect(focused).toContain('Table 1: Maximum path lengths')
    expect(focused).toContain('[第 4 页相关片段]')
    expect(focused.length).toBeLessThan(full.length * 0.4)
  })

  it('keeps follow-up context tightly locked onto selected text by dropping abstract, unrelated notations, and surrounding-only cross-refs', () => {
    const pagesWithNoise: PaperPageIndex[] = [
      ...samplePages.slice(0, 2),
      {
        paperId: 'p1',
        pageNumber: 3,
        rawText:
          'Earlier unrelated paragraph mentions Fig. 1 and Table 1 in detail. ' +
          'filler noise '.repeat(45) +
          'For large values of d_k, the dot products grow large in magnitude, pushing softmax into small gradients. ' +
          'later filler '.repeat(45) +
          'Another faraway mention of Eq. (1).',
        blocks: []
      },
      samplePages[3]
    ]

    const compact = assembleContextPacket(
      samplePaper,
      pagesWithNoise,
      3,
      'For large values of d_k, the dot products grow large in magnitude',
      {
        compactForFollowUp: true,
        followUpQuestion: '为什么 d_k 变大会导致梯度变小？'
      }
    )

    // Whole-paper abstract must be dropped on follow-up
    expect(compact.paperAbstract).toBe('')
    // Only notations actually appearing in the selected text / question may survive (drop Q & Z_unused)
    expect(compact.relevantNotations.map((n) => n.symbol)).toEqual(['d_k'])
    // Cross-references only mentioned in unrelated surrounding prose must NOT be recalled
    expect(compact.crossReferences).toEqual([])
    // Tight surrounding window stays small relative to the whole page
    expect(compact.surroundingText.length).toBeLessThan(700)
    expect(compact.surroundingText).toContain('For large values of d_k')

    // When the user's question explicitly asks about Eq. (1), that cross-ref IS recalled
    const withExplicitRef = assembleContextPacket(
      samplePaper,
      pagesWithNoise,
      3,
      'For large values of d_k, the dot products grow large in magnitude',
      {
        compactForFollowUp: true,
        followUpQuestion: '这和 Eq. (1) 的缩放项是什么关系？'
      }
    )
    expect(withExplicitRef.crossReferences.some((r) => r.label === 'Eq. 1')).toBe(true)
    expect(withExplicitRef.crossReferences.some((r) => r.label === 'Fig. 1')).toBe(false)
  })

  it('locates Chinese two-column PDF selections with CJK compatibility ideographs and clips Abstract / Figure captions on initial breakdown', () => {
    // Reproduces real BabelDOC Where2Act Page 1 layout (CJK compatibility ideographs 量/行/理/什 + interleaved column chars)
    const where2ActPage1: PaperPageIndex[] = [
      {
        paperId: 'p1',
        pageNumber: 1,
        rawText:
          'Where2Act 摘要 在本文中我们提取基本动作（如推或拉），并结合在线数据采样策略（on-policy）在模拟环境（SAPIEN）中进行训练。 ' +
          '1. 引言 我们人类在日常生活中与周围大量的物体进行交互。这种交互之所以成为可能，是因为我们能够轻松理解每 在 个物体可以做什么、交互可能发生在何处，以及我们应 在 如何精确移动以完成任务——我们可以拉动把手来打开抽 可 屉，推门上的任意位置来关上它，拨动开关来打开灯， 互 或按下按钮来启动微波炉。我们不仅理解哪些动作会成功，还知道哪些动作不会成功。 ' +
          '图 1. 所提出的 Where2Act 任务：像素上的预测可操作性得分、提出的交互轨迹和成功概率。',
        blocks: []
      }
    ]

    const selected =
      '我们人类在日常生活中与周围大量的物体进行交互。 这种交互之所以成为可能，是因为我们能够轻松理解每 个物体可以做什么、交互可能发生在何处，以及我们应 如何精确移动以完成任务——我们可以拉动把手来打开抽 屉，推门上的任意位置来关上它，拨动开关来打开灯， 或按下按钮来启动微波炉。'

    const { packet, surroundingMatched } = assembleContextPacketWithMeta(
      samplePaper,
      where2ActPage1,
      1,
      selected
    )

    expect(surroundingMatched).toBe(true)
    // Whole-paper abstract is never injected into initial selection breakdown
    expect(packet.paperAbstract).toBe('')
    // Backward & forward clipping must block both Abstract (SAPIEN / on-policy) and Figure 1 caption
    expect(packet.surroundingText).not.toContain('SAPIEN')
    expect(packet.surroundingText).not.toContain('在线数据采样策略')
    expect(packet.surroundingText).not.toContain('on-policy')
    expect(packet.surroundingText).not.toContain('可操作性得分')
    expect(packet.surroundingText).toContain('我们人类在日常生活中')
    // Unrelated paper notations must not leak into breakdown
    expect(packet.relevantNotations).toEqual([])
    // Everyday intro prose must recall 0 cross-page technical definitions
    expect(packet.relatedDefinitions).toBeUndefined()
  })

  it('recalls compact outline and cross-page term definitions ONLY on initial breakdown (not follow-ups)', () => {
    const multiPagePaper: PaperPageIndex[] = [
      {
        paperId: 'p1',
        pageNumber: 1,
        rawText:
          '摘要 本文提出动作提议模块 Dr 用于高效预测。 1. 引言 日常物体交互需要理解可操作性。',
        blocks: []
      },
      {
        paperId: 'p1',
        pageNumber: 2,
        rawText:
          'We define the action proposal module D_r as a single-layer MLP that takes pixel feature f_p and Gaussian noise z to output 3-DoF orientation.',
        blocks: []
      },
      {
        paperId: 'p1',
        pageNumber: 4,
        rawText:
          'During inference, we sample 100 noise vectors for D_r and pass them to the scoring head.',
        blocks: []
      }
    ]

    const initial = assembleContextPacket(
      samplePaper,
      multiPagePaper,
      4,
      'sample 100 noise vectors for D_r and pass them to the scoring head'
    )
    expect(initial.paperOutline?.length).toBeGreaterThan(0)
    expect(initial.relatedDefinitions?.some((d) => d.term === 'D_r' && d.pageNumber === 2)).toBe(
      true
    )

    // Follow-up stays strictly local (no outline dump, no automatic cross-page term recall)
    const followUp = assembleContextPacket(
      samplePaper,
      multiPagePaper,
      4,
      'sample 100 noise vectors for D_r and pass them to the scoring head',
      { compactForFollowUp: true, followUpQuestion: '为什么要采样 100 次？' }
    )
    expect(followUp.paperOutline).toBeUndefined()
    expect(followUp.relatedDefinitions).toBeUndefined()
  })
})
