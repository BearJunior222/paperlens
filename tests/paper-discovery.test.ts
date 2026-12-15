import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PaperRecord } from '@shared/types'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  ArxivRateLimitError,
  buildArxivSearchUrl,
  cleanFilenameToTitleCandidate,
  extractEmbeddedArxivIds,
  extractPaperIdentityHints,
  fetchArxivWithRetry,
  findRelatedPapersForLocalPaper,
  mergeAndRankDiscoveryResults,
  parseArxivFeedXml,
  parseOpenAlexWork,
  reconstructOpenAlexAbstract,
  searchAcademicPapers
} from '../src/main/services/paper-discovery'

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Built-in academic discovery (OpenAlex + arXiv)', () => {
  it('reconstructs OpenAlex inverted-index abstract cleanly', () => {
    const abs = reconstructOpenAlexAbstract({
      Attention: [0],
      is: [1],
      all: [2],
      you: [3],
      'need.': [4]
    })
    expect(abs).toBe('Attention is all you need.')
  })

  it('parses arXiv Atom XML feed entries accurately', () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
        <entry>
          <id>http://arxiv.org/abs/1706.03762v7</id>
          <published>2017-06-12T17:57:34Z</published>
          <title>  Attention Is All
            You Need  </title>
          <summary>The dominant sequence transduction models...</summary>
          <author><name>Ashish Vaswani</name></author>
          <author><name>Noam Shazeer</name></author>
        </entry>
      </feed>`

    const items = parseArxivFeedXml(sampleXml)
    expect(items).toHaveLength(1)
    expect(items[0].arxivId).toBe('1706.03762v7')
    expect(items[0].title).toBe('Attention Is All You Need')
    expect(items[0].authors).toEqual(['Ashish Vaswani', 'Noam Shazeer'])
    expect(items[0].year).toBe(2017)
    expect(items[0].pdfUrl).toBe('https://arxiv.org/pdf/1706.03762v7.pdf')
  })

  it('merges duplicates across OpenAlex and arXiv, preserves citations + PDF URL, and flags existing local papers', () => {
    const oaItem = parseOpenAlexWork({
      id: 'https://openalex.org/W2626778328',
      doi: 'https://doi.org/10.48550/arxiv.1706.03762',
      title: 'Attention Is All You Need',
      publication_year: 2017,
      cited_by_count: 120000,
      primary_location: {
        source: { display_name: 'NeurIPS' },
        landing_page_url: 'https://arxiv.org/abs/1706.03762'
      },
      authorships: [{ author: { display_name: 'Ashish Vaswani' } }]
    })!

    const oaSecond = parseOpenAlexWork({
      id: 'https://openalex.org/W999999',
      doi: 'https://doi.org/10.1000/closed-paper',
      title: 'Closed Access Survey Paper',
      publication_year: 2024,
      cited_by_count: 42,
      primary_location: {
        landing_page_url: 'https://example.org/closed'
      }
    })!

    const axItem = parseArxivFeedXml(`
      <feed>
        <entry>
          <id>http://arxiv.org/abs/1706.03762v7</id>
          <published>2017-06-12T00:00:00Z</published>
          <title>Attention Is All You Need</title>
          <summary>Full abstract from arXiv.</summary>
          <author><name>Ashish Vaswani</name></author>
          <author><name>Noam Shazeer</name></author>
        </entry>
      </feed>`)[0]

    const localPapers: PaperRecord[] = [
      {
        id: 'local-att-1',
        projectId: null,
        folderId: null,
        title: 'Attention Is All You Need',
        authors: [],
        abstract: '',
        sourceType: 'arxiv',
        sourceId: '1706.03762',
        filePath: '/tmp/source.pdf',
        pageCount: 15,
        lastReadPage: 1,
        tags: [],
        outline: [],
        sectionSummaries: [],
        digest: null,
        notations: [],
        readerPersona: '',
        lastReadAt: null,
        createdAt: 1,
        updatedAt: 1
      }
    ]

    const mergedAll = mergeAndRankDiscoveryResults(
      [oaItem, oaSecond],
      [axItem],
      'citations',
      false,
      localPapers
    )
    expect(mergedAll).toHaveLength(2)
    expect(mergedAll[0].title).toBe('Attention Is All You Need')
    expect(mergedAll[0].sources).toEqual(['openalex', 'arxiv'])
    expect(mergedAll[0].citationCount).toBe(120000)
    expect(mergedAll[0].venue).toBe('NeurIPS')
    expect(mergedAll[0].pdfUrl).toContain('1706.03762')
    expect(mergedAll[0].existingPaperId).toBe('local-att-1')
    expect(mergedAll[1].existingPaperId).toBeNull()

    const mergedOpenPdfOnly = mergeAndRankDiscoveryResults(
      [oaItem, oaSecond],
      [axItem],
      'recent',
      true,
      localPapers
    )
    expect(mergedOpenPdfOnly).toHaveLength(1)
    expect(mergedOpenPdfOnly[0].title).toBe('Attention Is All You Need')
  })

  it('extracts arXiv ID, DOI, and real paper title from local filenames and Page 1 indexed text', () => {
    const hints = extractPaperIdentityHints(
      {
        title: '2305.14314v2',
        sourceType: 'local',
        sourceId: null
      },
      {
        rawText:
          'arXiv:2305.14314v1 [cs.LG] 23 May 2023\nQLoRA: Efficient Finetuning of Quantized LLMs\nTim Dettmers, Artidoro Pagnoni\nDOI: 10.1234/qlora.2023',
        blocks: [
          { text: 'arXiv:2305.14314v1 [cs.LG] 23 May 2023', yRatio: 0.04 },
          { text: 'QLoRA: Efficient Finetuning of', yRatio: 0.12 },
          { text: 'Quantized LLMs', yRatio: 0.16 },
          { text: 'Tim Dettmers, Artidoro Pagnoni, University of Washington', yRatio: 0.24 }
        ]
      }
    )

    expect(hints.arxivIds).toEqual(['2305.14314'])
    expect(hints.dois).toEqual(['10.1234/qlora.2023'])
    expect(hints.candidateTitles[0]).toBe('QLoRA: Efficient Finetuning of Quantized LLMs')
  })

  it('resolves related papers for local PDF via arXiv standard DOI in OpenAlex', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-rel-'))
    tempDirs.push(dir)
    const db = new PaperLensDatabase(path.join(dir, 'test.db'))
    await db.init()

    const paper = db.createPaper({
      id: 'local-arxiv-pdf',
      title: '1706.03762v7',
      sourceType: 'local',
      filePath: path.join(dir, 'source.pdf')
    })
    const localCiting = db.createPaper({
      id: 'local-bert-paper',
      title: 'BERT: Pre-training of Deep Bidirectional Transformers',
      sourceType: 'arxiv',
      sourceId: '1810.04805',
      filePath: path.join(dir, 'bert.pdf')
    })

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('10.48550%2Farxiv.1706.03762')) {
        return new Response(
          JSON.stringify({
            id: 'https://openalex.org/W2626778328',
            title: 'Attention Is All You Need',
            related_works: ['https://openalex.org/W111'],
            referenced_works: ['https://openalex.org/W222']
          }),
          { status: 200 }
        )
      }
      if (url.includes('filter=cites:W2626778328')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W333',
                title: 'BERT: Pre-training of Deep Bidirectional Transformers',
                publication_year: 2019,
                cited_by_count: 95000,
                primary_location: { landing_page_url: 'https://arxiv.org/abs/1810.04805' }
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('filter=openalex:W111')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W111',
                title: 'GPT-3: Language Models are Few-Shot Learners',
                publication_year: 2020,
                cited_by_count: 60000
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('filter=openalex:W222')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W222',
                title: 'Neural Machine Translation by Jointly Learning to Align and Translate',
                publication_year: 2015,
                cited_by_count: 45000
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 404 })
    })

    const res = await findRelatedPapersForLocalPaper(db, paper.id)
    expect(res.matchedWorkTitle).toBe('Attention Is All You Need')
    expect(res.citedBy).toHaveLength(1)
    expect(res.citedBy[0].title).toContain('BERT')
    expect(res.citedBy[0].existingPaperId).toBe(localCiting.id)
    expect(res.localSimilar.some((l) => l.paperId === localCiting.id && l.reasons.includes('引用本文'))).toBe(true)
    expect(res.related).toHaveLength(1)
    expect(res.related[0].title).toContain('GPT-3')
    expect(res.references).toHaveLength(1)
    expect(res.references[0].title).toContain('Neural Machine Translation')
    expect(fetchMock).toHaveBeenCalled()

    db.close()
  })

  it('normalizes multi-word arXiv Lucene queries with AND and routes exact arXiv IDs to id_list', () => {
    const multiWordUrl = buildArxivSearchUrl('KV cache compression', 'relevance', 10)
    expect(multiWordUrl).toContain('search_query=all:KV+AND+all:cache+AND+all:compression')
    expect(multiWordUrl).not.toContain('all:KV%20cache')

    const idUrl = buildArxivSearchUrl('arXiv:1706.03762v7', 'relevance', 5)
    expect(idUrl).toContain('id_list=1706.03762v7')
    expect(idUrl).not.toContain('search_query=')
  })

  it('retries arXiv HTTP 429 with short backoff and recovers cleanly', async () => {
    let calls = 0
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++
      if (calls === 1) {
        return new Response('Too Many Requests', { status: 429 })
      }
      return new Response('<feed></feed>', { status: 200 })
    })
    const sleep = vi.fn(async () => {})

    const res = await fetchArxivWithRetry('https://export.arxiv.org/api/query?id_list=1706.03762', {
      sleep,
      minIntervalMs: 0,
      maxRetries: 2,
      baseDelayMs: 10
    })
    expect(res.status).toBe(200)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalled()
  })

  it(
    'throws ArxivRateLimitError when retries are exhausted and shows calm rate-limit warning in search',
    async () => {
      const always429 = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('Rate limited', { status: 429 }))
      await expect(
        fetchArxivWithRetry('https://export.arxiv.org/api/query?id_list=1706.03762', {
          sleep: async () => {},
          minIntervalMs: 0,
          maxRetries: 1,
          baseDelayMs: 5
        })
      ).rejects.toBeInstanceOf(ArxivRateLimitError)
      always429.mockRestore()

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-arxiv-429-'))
      tempDirs.push(dir)
      const db = new PaperLensDatabase(path.join(dir, 'test.db'))
      await db.init()

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url.includes('export.arxiv.org')) {
          return new Response('Rate limited', { status: 429 })
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W2626778328',
                title: 'Attention Is All You Need',
                publication_year: 2017,
                cited_by_count: 120000
              }
            ]
          }),
          { status: 200 }
        )
      })

      const searchRes = await searchAcademicPapers(db, {
        query: 'attention transformer',
        sort: 'relevance'
      })
      expect(searchRes.items).toHaveLength(1)
      expect(searchRes.warnings.some((w) => w.includes('arXiv 当前触发限流'))).toBe(true)
      db.close()
    },
    15000
  )

  it('extracts underscore-delimited arXiv IDs and cleans BabelDOC translated filenames cleanly', () => {
    expect(extractEmbeddedArxivIds('A1_2101.02692_Where2Act_ICCV2021.zh-CN.mono')).toEqual([
      '2101.02692'
    ])
    expect(
      extractEmbeddedArxivIds('A4_2611.24182_ART_3D_Human_to_Robot_Affordance_2026.zh-CN.mono')
    ).toEqual(['2611.24182'])
    expect(cleanFilenameToTitleCandidate('A1_2101.02692_Where2Act_ICCV2021.zh-CN.mono')).toBe(
      'Where2Act'
    )
    expect(
      cleanFilenameToTitleCandidate(
        'A4_2611.24182_ART_3D_Human_to_Robot_Affordance_2026.zh-CN.mono'
      )
    ).toBe('ART 3D Human to Robot Affordance')

    // Translated Chinese Page 1 heading must NOT outrank clean English filename candidate
    const hints = extractPaperIdentityHints(
      {
        title: 'A1_2101.02692_Where2Act_ICCV2021.zh-CN.mono',
        sourceType: 'local',
        sourceId: null
      },
      {
        rawText: 'Where2Act：从像素到动作的可操作性学习\n摘要：本文提出...',
        blocks: [{ text: 'Where2Act：从像素到动作的可操作性学习', yRatio: 0.08 }]
      }
    )
    expect(hints.arxivIds).toContain('2101.02692')
    expect(hints.candidateTitles[0]).toBe('Where2Act')
  })

  it('matches acronym-only translated filenames via prefix boost and falls back to matchedWork.title', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-rel-zh-'))
    tempDirs.push(dir)
    const db = new PaperLensDatabase(path.join(dir, 'test.db'))
    await db.init()

    const paper = db.createPaper({
      title: 'A1_Where2Act_ICCV2021.zh-CN.mono',
      sourceType: 'local',
      filePath: path.join(dir, 'source.pdf')
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('title.search:Where2Act')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W3120441392',
                title: 'Where2Act: From Pixels to Actions for Articulated 3D Objects',
                publication_year: 2021,
                cited_by_count: 320,
                related_works: [],
                referenced_works: []
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('filter=cites:W3120441392')) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 })
      }
      // L5 fallback must search using matchedWork.title rather than noisy filename
      if (url.includes('From%20Pixels%20to%20Actions')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'https://openalex.org/W4312363187',
                title: 'AdaAfford: Learning to Adapt Manipulation Affordance for 3D Objects',
                publication_year: 2022,
                cited_by_count: 110
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('export.arxiv.org')) {
        return new Response('<feed></feed>', { status: 200 })
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    })

    const res = await findRelatedPapersForLocalPaper(db, paper.id)
    expect(res.matchedWorkTitle).toBe(
      'Where2Act: From Pixels to Actions for Articulated 3D Objects'
    )
    expect(res.related).toHaveLength(1)
    expect(res.related[0].title).toContain('AdaAfford')

    // Second lookup hits compact LRU cache with 0 network calls and live-hydrates newly imported papers
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const callsBeforeCache = fetchSpy.mock.calls.length
    const newlyImported = db.createPaper({
      title: 'AdaAfford: Learning to Adapt Manipulation Affordance for 3D Objects',
      sourceType: 'local',
      filePath: path.join(dir, 'ada.pdf')
    })
    const cachedRes = await findRelatedPapersForLocalPaper(db, paper.id)
    expect(fetchSpy.mock.calls.length).toBe(callsBeforeCache)
    expect(cachedRes.related[0].existingPaperId).toBe(newlyImported.id)

    // Explicit forceRefresh bypasses cache
    await findRelatedPapersForLocalPaper(db, paper.id, undefined, true)
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsBeforeCache)

    db.close()
  })

  it('strips arXiv Lucene stopwords (e.g. Attention Is All You Need), boosts exact title to #1, and falls back conditionally to Crossref on OpenAlex 429', async () => {
    const stopwordUrl = buildArxivSearchUrl('Attention Is All You Need', 'relevance', 15)
    expect(stopwordUrl).toContain('search_query=all:Attention+AND+all:Need')
    expect(stopwordUrl).not.toContain('all:Is')
    expect(stopwordUrl).not.toContain('all:All')
    expect(stopwordUrl).not.toContain('all:You')

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-disc-429-'))
    tempDirs.push(dir)
    const db = new PaperLensDatabase(path.join(dir, 'test.db'))
    await db.init()

    // Save optional OpenAlex API Key and confirm Bearer header is transmitted
    db.saveAppSettings({ openAlexApiKey: 'oa-free-key-123' })
    expect(db.getAppSettings().openAlexApiKey).toBe('oa-free-key-123')

    let seenOpenAlexAuth = ''
    let seenCrossref = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('api.openalex.org')) {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenOpenAlexAuth = headers.Authorization ?? ''
        return new Response(JSON.stringify({ error: 'Rate limit exceeded', reason: 'daily_budget' }), {
          status: 429
        })
      }
      if (url.includes('export.arxiv.org') && url.includes('ti:%22Attention')) {
        return new Response(
          `<feed>
            <entry>
              <id>http://arxiv.org/abs/1706.03762v7</id>
              <published>2017-06-12T00:00:00Z</published>
              <title>Attention Is All You Need</title>
              <summary>The dominant sequence transduction models...</summary>
              <author><name>Ashish Vaswani</name></author>
            </entry>
          </feed>`,
          { status: 200 }
        )
      }
      if (url.includes('export.arxiv.org')) {
        return new Response(
          `<feed>
            <entry>
              <id>http://arxiv.org/abs/2105.01601v1</id>
              <published>2021-05-04T00:00:00Z</published>
              <title>Do You Even Need Attention?</title>
              <summary>Feed-forward layers on ImageNet.</summary>
              <author><name>Someone Else</name></author>
            </entry>
          </feed>`,
          { status: 200 }
        )
      }
      if (url.includes('api.crossref.org')) {
        seenCrossref = true
        return new Response(
          JSON.stringify({
            message: {
              items: [
                {
                  DOI: '10.1000/crossref-fallback',
                  title: ['Transformer Survey'],
                  author: [{ given: 'Jane', family: 'Doe' }],
                  published: { 'date-parts': [[2024]] },
                  'container-title': ['ACM Computing Surveys'],
                  'is-referenced-by-count': 320
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      return new Response('{}', { status: 404 })
    })

    const res = await searchAcademicPapers(db, {
      query: 'Attention Is All You Need',
      sort: 'relevance',
      onlyOpenPdf: false
    })

    expect(seenOpenAlexAuth).toBe('Bearer oa-free-key-123')
    // arXiv returned only 2 items (< 5), so conditional Crossref fallback kicked in
    expect(seenCrossref).toBe(true)
    // Exact title phrase hit is boosted to #1!
    expect(res.items[0].title).toBe('Attention Is All You Need')
    expect(res.items.some((i) => i.sources.includes('crossref'))).toBe(true)
    expect(res.warnings[0]).toContain('OpenAlex')

    db.close()
  })
})
