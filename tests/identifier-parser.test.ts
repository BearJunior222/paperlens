import { describe, expect, it } from 'vitest'
import { normalizeBaseUrl, parsePaperIdentifier } from '../src/main/services/identifier-parser'

describe('parsePaperIdentifier', () => {
  it('parses arXiv URLs and IDs across common formats', () => {
    expect(parsePaperIdentifier('1706.03762')).toEqual({ kind: 'arxiv', id: '1706.03762' })
    expect(parsePaperIdentifier('2305.14314v2')).toEqual({ kind: 'arxiv', id: '2305.14314v2' })
    expect(parsePaperIdentifier('arXiv:2401.00001')).toEqual({ kind: 'arxiv', id: '2401.00001' })
    expect(parsePaperIdentifier('https://arxiv.org/abs/1706.03762v7')).toEqual({
      kind: 'arxiv',
      id: '1706.03762v7'
    })
    expect(parsePaperIdentifier('https://arxiv.org/pdf/2305.14314.pdf')).toEqual({
      kind: 'arxiv',
      id: '2305.14314'
    })
    expect(parsePaperIdentifier('hep-th/9901001')).toEqual({
      kind: 'arxiv',
      id: 'hep-th/9901001'
    })
  })

  it('parses DOI URLs and bare DOIs cleanly', () => {
    expect(parsePaperIdentifier('10.1038/s41586-021-03819-2')).toEqual({
      kind: 'doi',
      doi: '10.1038/s41586-021-03819-2'
    })
    expect(parsePaperIdentifier('https://doi.org/10.1145/3292500.3330701.')).toEqual({
      kind: 'doi',
      doi: '10.1145/3292500.3330701'
    })
    expect(parsePaperIdentifier('doi:10.48550/arXiv.1706.03762')).toEqual({
      kind: 'doi',
      doi: '10.48550/arXiv.1706.03762'
    })
  })

  it('returns null for unrecognized strings', () => {
    expect(parsePaperIdentifier('')).toBeNull()
    expect(parsePaperIdentifier('not a valid paper id')).toBeNull()
  })
})

describe('normalizeBaseUrl', () => {
  it('strips trailing slashes and /chat/completions suffix', () => {
    expect(normalizeBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1')
    expect(normalizeBaseUrl('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1'
    )
  })
})
