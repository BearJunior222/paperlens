import { describe, expect, it } from 'vitest'
import type { PaperRecord } from '@shared/types'
import {
  computeLocalSimilarPapers,
  tokenizeAcademicText
} from '../src/main/services/local-similarity'

function makePaper(partial: Partial<PaperRecord> & { id: string; title: string }): PaperRecord {
  return {
    id: partial.id,
    projectId: partial.projectId ?? null,
    folderId: null,
    title: partial.title,
    authors: partial.authors ?? [],
    abstract: partial.abstract ?? '',
    sourceType: partial.sourceType ?? 'local',
    sourceId: partial.sourceId ?? null,
    filePath: 'source.pdf',
    pageCount: 10,
    lastReadPage: 1,
    tags: partial.tags ?? [],
    outline: [],
    sectionSummaries: [],
    digest: partial.digest ?? null,
    notations: [],
    readerPersona: '',
    lastReadAt: null,
    createdAt: 1,
    updatedAt: 1
  }
}

describe('local zero-cache TF-IDF similarity', () => {
  it('tokenizes English technical terms and Chinese 2-grams while stripping stopwords', () => {
    const tokens = tokenizeAcademicText('Efficient KV-Cache Compression for Transformer 推理加速与显存优化')
    expect(tokens).toContain('kv-cache')
    expect(tokens).toContain('compression')
    expect(tokens).toContain('transformer')
    expect(tokens).toContain('推理')
    expect(tokens).toContain('显存')
    expect(tokens).not.toContain('for')
  })

  it('ranks domain-similar papers above unrelated ones and extracts explainable shared keywords', () => {
    const target = makePaper({
      id: 'p-target',
      title: 'KIVI: A Tuning-Free Asymmetric 2bit Quantization for KV Cache',
      authors: ['Zirui Liu', 'Jiayi Yuan'],
      abstract: 'We study per-channel key quantization and per-token value quantization for KV cache memory reduction in long-context LLM decoding.'
    })
    const close = makePaper({
      id: 'p-close',
      title: 'H2O: Heavy-Hitter Oracle for Efficient KV Cache Eviction in LLM Decoding',
      authors: ['Zhenyu Zhang', 'Zirui Liu'],
      abstract: 'Reducing KV cache memory footprint during long-context autoregressive decoding via heavy-hitter token eviction and quantization.'
    })
    const unrelated = makePaper({
      id: 'p-unrelated',
      title: 'Protein Folding Prediction with Equivariant Graph Convolutions',
      authors: ['Alice Smith'],
      abstract: 'We predict 3D atomic coordinates of amino acid residues in molecular biology benchmarks.'
    })

    const res = computeLocalSimilarPapers('p-target', [
      { paper: target },
      { paper: close },
      { paper: unrelated }
    ])

    expect(res).toHaveLength(1)
    expect(res[0].paperId).toBe('p-close')
    expect(res[0].reasons).toContain('共同作者')
    expect(res[0].sharedKeywords.some((k) => ['cache', 'kv', 'quantization', 'decoding'].includes(k))).toBe(true)
  })

  it('adds direct citation badges when OpenAlex citation graph links local papers', () => {
    const target = makePaper({ id: 'p-a', title: 'FlashAttention-2' })
    const refPaper = makePaper({ id: 'p-b', title: 'FlashAttention IO-Aware' })
    const citingPaper = makePaper({ id: 'p-c', title: 'RingAttention Blockwise' })

    const res = computeLocalSimilarPapers(
      'p-a',
      [{ paper: target }, { paper: refPaper }, { paper: citingPaper }],
      {
        referencedLocalPaperIds: new Set(['p-b']),
        citingLocalPaperIds: new Set(['p-c'])
      }
    )

    const byId = new Map(res.map((r) => [r.paperId, r]))
    expect(byId.get('p-b')?.reasons).toContain('本文引用')
    expect(byId.get('p-c')?.reasons).toContain('引用本文')
  })
})
