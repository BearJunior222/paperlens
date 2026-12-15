import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { scanExtensions } from '../src/main/services/extension-scanner'
import { createHardenedCipher } from '../src/main/services/secret-cipher'
import {
  ScholarInboxClient,
  ScholarInboxError,
  extractShaKeyFromInput,
  normalizeScholarInboxPapers
} from '../src/main/services/scholar-inbox-client'
import {
  annotateDiscoveryLibraryMatches,
  areTitlesSamePaper,
  buildDecayedNegativeVector,
  buildPositiveProfileFromSeeds,
  buildSemanticQueryFromSeeds,
  clearScholarInboxFeedback,
  computeNegativePenalty,
  deduplicateScholarInboxItems,
  extractPageOneIdentity,
  extractSeedCleanIdentity,
  extractSoftDecayedNegativeTerms,
  fetchAlignedRecommendations,
  hydrateSeedsWithScholarInbox,
  rankAlignedSemanticResults,
  recordPaperDismissal,
  rerankByRecentReading,
  restoreDismissedPaper,
  selectRecentReadingSeeds,
  syncRecentSeedsToCloudCollection
} from '../src/main/services/scholar-inbox-aligner'
import type { DiscoveryPaperItem, ModelProfile } from '../src/shared/types'
import {
  createTabRequestGuard,
  resolvePaperLibraryStatus
} from '../src/shared/scholar-inbox-guard'

function createMockCipher() {
  return createHardenedCipher({
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`MOCK_DPAPI:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const s = buf.toString('utf8')
      return s.startsWith('MOCK_DPAPI:') ? s.slice('MOCK_DPAPI:'.length) : s
    }
  })
}

function makeMockResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string | string[]> }
): Response {
  const status = init?.status ?? 200
  const headers = new Headers()
  const setCookies: string[] = []
  for (const [k, v] of Object.entries(init?.headers ?? {})) {
    if (k.toLowerCase() === 'set-cookie') {
      if (Array.isArray(v)) setCookies.push(...v)
      else setCookies.push(v)
    } else if (Array.isArray(v)) {
      headers.set(k, v.join(', '))
    } else {
      headers.set(k, v)
    }
  }
  if (setCookies.length > 0) {
    ;(headers as Headers & { getSetCookie?: () => string[] }).getSetCookie = () => setCookies
  }
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => text,
    json: async () => JSON.parse(text)
  } as unknown as Response
}

describe('Scholar Inbox plugin: client, encryption, alignment & negative feedback', () => {
  let tmpDir: string
  let dbPath: string
  let db: PaperLensDatabase

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-si-test-'))
    dbPath = path.join(tmpDir, 'paperlens.db')
    db = new PaperLensDatabase(dbPath, createMockCipher())
    await db.init()
  })

  afterEach(() => {
    db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('extractShaKeyFromInput parses magic URL & raw sha_key and blocks non-scholar-inbox SSRF hosts', () => {
    expect(
      extractShaKeyFromInput(
        'https://www.scholar-inbox.com/login?sha_key=abc123XYZ_99&date=02-14-2026'
      )
    ).toEqual({ kind: 'sha-key', shaKey: 'abc123XYZ_99' })

    expect(extractShaKeyFromInput('https://api.scholar-inbox.com/api/login/mySecretKey01/')).toEqual(
      { kind: 'sha-key', shaKey: 'mySecretKey01' }
    )

    expect(extractShaKeyFromInput('directKey_12345678')).toEqual({
      kind: 'sha-key',
      shaKey: 'directKey_12345678'
    })

    // SSRF guard: reject arbitrary hosts and insecure HTTP
    expect(() => extractShaKeyFromInput('https://evil.example.com/login?sha_key=12345678')).toThrow(
      ScholarInboxError
    )
    expect(() =>
      extractShaKeyFromInput('http://www.scholar-inbox.com/login?sha_key=12345678')
    ).toThrow(ScholarInboxError)
  })

  it('logs in via magic link, encrypts cookies with DPAPI (no plaintext on disk), persists across reload & logs out cleanly', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/login/magicKey9988/')) {
        return makeMockResponse(
          { ok: true },
          {
            status: 200,
            headers: {
              'set-cookie': ['session=topsecret_cookie_val; Path=/; HttpOnly; Secure']
            }
          }
        )
      }
      if (u.includes('/api/session_info')) {
        return makeMockResponse({ is_logged_in: true, email: 'researcher@uni.edu' })
      }
      return makeMockResponse({}, { status: 404 })
    })

    const client = new ScholarInboxClient(db, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {}
    })

    const loginRes = await client.loginWithMagicLink(
      'https://www.scholar-inbox.com/login?sha_key=magicKey9988&date=02-15-2026'
    )
    expect(loginRes.ok).toBe(true)
    expect(loginRes.status.connected).toBe(true)
    expect(loginRes.status.accountLabel).toBe('researcher@uni.edu')

    // Verify raw persisted plugin_data does NOT contain plaintext cookie value
    const rawPlugin = db.getPluginData<Record<string, unknown>>('scholar-inbox', 'session', {})
    expect(String(rawPlugin.cookiesEnc)).toMatch(/^enc:/)
    expect(JSON.stringify(rawPlugin)).not.toContain('topsecret_cookie_val')

    // Verify reload preserves encrypted session and config defaults
    db.close()
    const reloaded = new PaperLensDatabase(dbPath, createMockCipher())
    await reloaded.init()
    const reloadedClient = new ScholarInboxClient(reloaded, {
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {}
    })
    const status = await reloadedClient.getStatus(false)
    expect(status.connected).toBe(true)
    expect(status.accountLabel).toBe('researcher@uni.edu')
    expect(reloaded.getScholarInboxConfig()).toEqual({
      autoBookmarkOnImport: true,
      alignedRankingMode: 'freshness-boost'
    })

    reloaded.saveScholarInboxConfig({
      autoBookmarkOnImport: false,
      alignedRankingMode: 'semantic-equal'
    })
    expect(reloaded.getScholarInboxConfig()).toEqual({
      autoBookmarkOnImport: false,
      alignedRankingMode: 'semantic-equal'
    })

    const afterLogout = reloadedClient.logout()
    expect(afterLogout.connected).toBe(false)
    expect(reloaded.getScholarInboxSession().cookies).toEqual([])
    reloaded.close()
    // Re-open db handle for afterEach cleanup
    db = new PaperLensDatabase(dbPath, createMockCipher())
    await db.init()
  })

  it('normalizes multi-shape Scholar Inbox payloads, retries on 429, and flags 401/logout redirects as sessionExpired', async () => {
    const normalized = normalizeScholarInboxPapers(
      {
        digest_df: [
          {
            paper_id: 'si-1001',
            title: 'Speculative KV Cache Compression',
            authors: [{ name: 'Alice Chen' }, { name: 'Bob Li' }],
            publication_date: 1735689600000, // 2025-01-01 epoch ms
            venue: 'ICLR 2025',
            abstract: 'Compresses key-value caches for long-context LLMs.',
            url: 'https://arxiv.org/abs/2501.01234v2',
            ranking_score: 0.93,
            bookmarked: true
          }
        ]
      },
      'digest'
    )
    expect(normalized).toHaveLength(1)
    expect(normalized[0]).toMatchObject({
      key: 'arxiv:2501.01234',
      scholarInboxId: 'si-1001',
      year: 2025,
      authors: ['Alice Chen', 'Bob Li'],
      arxivId: '2501.01234v2',
      pdfUrl: 'https://arxiv.org/pdf/2501.01234v2.pdf',
      relevanceScore: 0.93,
      bookmarked: true
    })

    db.saveScholarInboxSession({
      cookies: [{ name: 'session', value: 'valid-token' }],
      accountLabel: 'tester'
    })

    let calls = 0
    const fetchRetry = vi.fn(async () => {
      calls += 1
      if (calls === 1) return makeMockResponse({ detail: 'rate limited' }, { status: 429 })
      return makeMockResponse({
        papers: [{ id: 'p2', title: 'Test-Time Compute Scaling', year: 2025, hype: 88 }]
      })
    })
    const client = new ScholarInboxClient(db, {
      fetchImpl: fetchRetry as unknown as typeof fetch,
      sleepImpl: async () => {}
    })
    const trending = await client.getTrending({ category: 'CS', days: 7 })
    expect(calls).toBe(2)
    expect(trending[0].hypeScore).toBe(88)

    const fetchExpired = vi.fn(async () =>
      makeMockResponse('', { status: 302, headers: { location: '/api/logout' } })
    )
    const expiredClient = new ScholarInboxClient(db, {
      fetchImpl: fetchExpired as unknown as typeof fetch,
      sleepImpl: async () => {}
    })
    await expect(expiredClient.getDigest()).rejects.toMatchObject({
      sessionExpired: true
    })
  })

  it('selects strict project-scoped recent seeds weighted by recency × depth (including breakdown excerpts) and reranks with top-10% cloud protection', () => {
    const now = Date.now()
    const projA = db.saveProject({ name: 'LLM Systems' })
    const projB = db.saveProject({ name: 'Robotics' })

    const shallowPaper = db.createPaper({
      projectId: projA.id,
      title: 'General Survey on Deep Learning',
      authors: ['Someone'],
      abstract: 'Broad overview.',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'a.pdf'),
      pageCount: 20
    })
    db.updatePaper(shallowPaper.id, { lastReadPage: 1, lastReadAt: now - 1000 })

    const deepPaper = db.createPaper({
      projectId: projA.id,
      title: 'PagedAttention and KV Cache Eviction',
      authors: ['Jane Doe'],
      abstract: 'Memory management for transformer inference.',
      sourceType: 'arxiv',
      sourceId: '2401.11111',
      filePath: path.join(tmpDir, 'b.pdf'),
      pageCount: 14
    })
    db.updatePaper(deepPaper.id, { lastReadPage: 10, lastReadAt: now - 3600_000 })
    // Add 3 AI breakdown threads capturing exact technical points
    for (let i = 0; i < 3; i++) {
      db.createThread({
        paperId: deepPaper.id,
        pageNumber: 4 + i,
        selectionType: 'text',
        selectedText: 'speculative decoding with dynamic kv-cache quantization block tables',
        rects: [],
        contentKind: 'algorithm',
        depthMode: 'technical',
        title: 'KV Cache Block Quantization'
      })
    }

    const otherProjectPaper = db.createPaper({
      projectId: projB.id,
      title: 'Dexterous Robotic Manipulation Grasping',
      authors: ['Robo Author'],
      abstract: 'Tactile robot hand grasping.',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'c.pdf'),
      pageCount: 10
    })
    db.updatePaper(otherProjectPaper.id, { lastReadPage: 9, lastReadAt: now })

    const allPapers = db.listPapers()
    const signals = db.listPaperThreadSignals(allPapers.map((p) => p.id))

    const selection = selectRecentReadingSeeds({
      papers: allPapers,
      threadSignals: signals,
      projectId: projA.id,
      projectName: projA.name,
      now
    })

    // Strictly isolated to projA (no Robotics paper leaked!)
    expect(selection.activeSeeds.map((s) => s.paper.id)).not.toContain(otherProjectPaper.id)
    // Deeply studied paper beats shallowly glanced paper even if opened 1 hour earlier
    expect(selection.activeSeeds[0].paper.id).toBe(deepPaper.id)

    const profile = buildPositiveProfileFromSeeds(selection)
    // Breakdown excerpt technical term entered positive profile
    expect(profile.termWeights.has('quantization')).toBe(true)
    expect(profile.termWeights.has('speculative')).toBe(true)

    const digestCandidates: DiscoveryPaperItem[] = [
      {
        key: 'si:top-cloud',
        title: 'Breakthrough Protein Folding Foundation Model',
        authors: ['Bio Lead'],
        year: 2025,
        venue: 'Nature',
        citationCount: 50,
        abstract: 'Structural biology breakthrough unrelated to LLMs.',
        arxivId: null,
        doi: null,
        pdfUrl: null,
        landingUrl: null,
        sources: ['scholar-inbox'],
        scholarInboxId: 'top-cloud',
        relevanceScore: 0.99
      },
      {
        key: 'si:mid-generic',
        title: 'Another Unrelated Computer Graphics Renderer',
        authors: ['Gfx Author'],
        year: 2025,
        venue: 'SIGGRAPH',
        citationCount: 10,
        abstract: 'Ray tracing shaders.',
        arxivId: null,
        doi: null,
        pdfUrl: null,
        landingUrl: null,
        sources: ['scholar-inbox'],
        scholarInboxId: 'mid-generic',
        relevanceScore: 0.72
      },
      {
        key: 'si:recent-match',
        title: 'Adaptive KV Cache Quantization for Speculative Decoding',
        authors: ['Jane Doe'],
        year: 2025,
        venue: 'ICML',
        citationCount: 5,
        abstract: 'Dynamic kv-cache block tables and quantization for transformer inference.',
        arxivId: '2502.22222',
        doi: null,
        pdfUrl: null,
        landingUrl: null,
        sources: ['scholar-inbox'],
        scholarInboxId: 'recent-match',
        relevanceScore: 0.65
      }
    ]

    const alignedOrder = rerankByRecentReading({
      items: digestCandidates,
      profile,
      negativeRecords: [],
      dismissedKeys: new Set(),
      mode: 'aligned',
      now
    })
    // Recent match rises above mid-generic, while top 10% cloud breakthrough stays protected near top
    const matchIdx = alignedOrder.findIndex((i) => i.key === 'si:recent-match')
    const genericIdx = alignedOrder.findIndex((i) => i.key === 'si:mid-generic')
    expect(matchIdx).toBeLessThan(genericIdx)
    expect(alignedOrder[matchIdx].recentMatchAnchorTitle).toBe(deepPaper.title)
    expect(alignedOrder[matchIdx].recentMatchKeywords?.length).toBeGreaterThan(0)

    const cloudOrder = rerankByRecentReading({
      items: digestCandidates,
      profile,
      negativeRecords: [],
      dismissedKeys: new Set(),
      mode: 'cloud',
      now
    })
    expect(cloudOrder.map((i) => i.key)).toEqual(['si:top-cloud', 'si:mid-generic', 'si:recent-match'])
  })

  it('protects core positive terms via soft-decayed negative feedback, isolates by project, decays over 30 days, and supports restore/clear', () => {
    const now = Date.now()
    const projVideo = db.saveProject({ name: 'Video Diffusion' })
    const projMed = db.saveProject({ name: 'Medical Imaging' })

    const seedPaper = db.createPaper({
      projectId: projVideo.id,
      title: 'Temporal Diffusion Transformer for Video Generation',
      authors: ['Alice'],
      abstract: 'Diffusion transformer temporal video synthesis.',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'vid.pdf'),
      pageCount: 12
    })
    db.updatePaper(seedPaper.id, { lastReadPage: 8, lastReadAt: now })

    const profile = buildPositiveProfileFromSeeds(
      selectRecentReadingSeeds({
        papers: db.listPapers(),
        threadSignals: new Map(),
        projectId: projVideo.id,
        projectName: projVideo.name,
        now
      })
    )

    const offTopicMedDiffusion: DiscoveryPaperItem = {
      key: 'si:mri-1',
      title: 'Diffusion Model for MRI Brain Tumor Segmentation',
      authors: ['Doc'],
      year: 2025,
      venue: 'MICCAI',
      citationCount: 2,
      abstract: 'Clinical radiology MRI brain tumor segmentation using diffusion.',
      arxivId: null,
      doi: null,
      pdfUrl: null,
      landingUrl: null,
      sources: ['scholar-inbox'],
      scholarInboxId: 'mri-1'
    }

    const negTerms = extractSoftDecayedNegativeTerms(offTopicMedDiffusion, profile)
    // Core positive word 'diffusion' is protected (0 penalty), while off-topic terms 'tumor', 'mri', 'radiology' get full negative weight
    expect(negTerms.diffusion).toBeUndefined()
    expect(negTerms.tumor).toBeGreaterThan(0.5)
    expect(negTerms.radiology).toBeGreaterThan(0.5)

    // Record hide-and-downrank under projVideo
    const summary = recordPaperDismissal({
      db,
      item: offTopicMedDiffusion,
      mode: 'hide-and-downrank',
      profile,
      now
    })
    expect(summary.dismissedPapers).toHaveLength(1)
    expect(summary.activeNegativeScopeCount).toBe(1)

    const fbState = db.getScholarInboxFeedbackState()
    const videoNegs = fbState.negativeByScope[projVideo.id] ?? []
    const medNegs = fbState.negativeByScope[projMed.id] ?? []
    expect(videoNegs.length).toBe(1)
    // Strictly isolated: Medical Imaging project has zero negative penalty!
    expect(medNegs.length).toBe(0)

    // Verify 30-day decay reduces penalty smoothly and caps at 0.35
    const siblingMedPaper: DiscoveryPaperItem = {
      ...offTopicMedDiffusion,
      key: 'si:mri-2',
      title: 'Clinical Radiology MRI Brain Tumor Reconstruction'
    }
    const vecFresh = buildDecayedNegativeVector(videoNegs, now)
    const vec60DaysLater = buildDecayedNegativeVector(videoNegs, now + 60 * 86_400_000)
    expect(vec60DaysLater.norm).toBeLessThan(vecFresh.norm * 0.3)

    const pFresh = computeNegativePenalty(
      {
        weights: new Map([
          ['tumor', 2],
          ['radiology', 2],
          ['mri', 2]
        ]),
        norm: Math.sqrt(12)
      },
      vecFresh
    )
    expect(pFresh).toBeGreaterThan(0)
    expect(pFresh).toBeLessThanOrEqual(0.35)

    // Verify hide-only does not add negative terms
    recordPaperDismissal({
      db,
      item: siblingMedPaper,
      mode: 'hide-only',
      profile,
      now
    })
    expect(db.getScholarInboxFeedbackState().negativeByScope[projVideo.id]).toHaveLength(1)

    // Verify restore & clear
    const afterRestore = restoreDismissedPaper(db, offTopicMedDiffusion.key, now)
    expect(afterRestore.dismissedPapers.some((d) => d.key === offTopicMedDiffusion.key)).toBe(false)
    expect(afterRestore.activeNegativeTermCount).toBe(0)

    const afterClear = clearScholarInboxFeedback(db, null, now)
    expect(afterClear.dismissedPapers).toHaveLength(0)
  })

  it('protects high-match classic papers in freshness-boost mode, supports semantic-equal mode, caches Chinese LLM query extraction, and syncs cloud collections', async () => {
    const now = new Date('2026-06-15T00:00:00Z').getTime()
    const proj = db.saveProject({ name: 'RoPE Research' })

    const zhPaper = db.createPaper({
      projectId: proj.id,
      title: '旋转位置编码外推与长上下文注意力机制',
      authors: ['作者甲'],
      abstract: '针对长文本外推与位置编码插值的系统分析。',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'zh.pdf'),
      pageCount: 10
    })
    db.updatePaper(zhPaper.id, { lastReadPage: 8, lastReadAt: now })

    const selection = selectRecentReadingSeeds({
      papers: db.listPapers(),
      threadSignals: new Map(),
      projectId: proj.id,
      projectName: proj.name,
      now
    })

    const mockProfile: ModelProfile = {
      id: 'm1',
      name: 'Test LLM',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      modelId: 'test',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false,
      createdAt: now
    }
    const llmMock = vi.fn(async () => 'rotary position embedding length extrapolation long context')
    const q1 = await buildSemanticQueryFromSeeds({
      seeds: selection.activeSeeds,
      db,
      defaultTextProfile: mockProfile,
      llmExtractImpl: llmMock
    })
    expect(q1.usedLlm).toBe(true)
    expect(q1.query).toContain('rotary position embedding')
    expect(llmMock).toHaveBeenCalledTimes(1)

    // Second call hits hash cache (0 extra LLM calls!)
    const q2 = await buildSemanticQueryFromSeeds({
      seeds: selection.activeSeeds,
      db,
      defaultTextProfile: mockProfile,
      llmExtractImpl: llmMock
    })
    expect(q2.query).toBe(q1.query)
    expect(llmMock).toHaveBeenCalledTimes(1)

    // Test classic paper protection vs semantic-equal mode
    const enSeed = db.createPaper({
      projectId: proj.id,
      title: 'RoFormer Enhanced Transformer with Rotary Position Embedding',
      authors: ['Su'],
      abstract: 'Rotary position embedding extrapolation for long context attention.',
      sourceType: 'arxiv',
      sourceId: '2104.09864',
      filePath: path.join(tmpDir, 'en.pdf'),
      pageCount: 12
    })
    db.updatePaper(enSeed.id, { lastReadPage: 10, lastReadAt: now + 1000 })
    const enProfile = buildPositiveProfileFromSeeds(
      selectRecentReadingSeeds({
        papers: db.listPapers(),
        threadSignals: new Map(),
        projectId: proj.id,
        projectName: proj.name,
        now: now + 1000
      })
    )

    const classicHighMatch: DiscoveryPaperItem = {
      key: 'arxiv:2306.15595',
      title: 'Extending Context Window via Position Interpolation and Rotary Position Embedding',
      authors: ['Chen'],
      year: 2023,
      venue: 'arXiv',
      citationCount: 400,
      abstract: 'Rotary position embedding extrapolation and long context attention interpolation.',
      arxivId: '2306.15595',
      doi: null,
      pdfUrl: null,
      landingUrl: null,
      sources: ['scholar-inbox'],
      scholarInboxId: 'si-classic'
    }
    const recentWeakMatch: DiscoveryPaperItem = {
      key: 'arxiv:2601.00001',
      title: 'General Benchmarking of Multimodal Agents',
      authors: ['Other'],
      year: 2026,
      venue: 'ICLR',
      citationCount: 2,
      abstract: 'Web navigation benchmarks for agents.',
      arxivId: '2601.00001',
      doi: null,
      pdfUrl: null,
      landingUrl: null,
      sources: ['scholar-inbox'],
      scholarInboxId: 'si-recent'
    }

    const freshnessRanked = rankAlignedSemanticResults({
      items: [recentWeakMatch, classicHighMatch],
      profile: enProfile,
      negativeRecords: [],
      dismissedKeys: new Set(),
      currentLocationPapers: [],
      rankingMode: 'freshness-boost',
      timeWindow: '1y',
      now
    })
    // High-match classic paper is preserved even under '1y' window and ranks #1!
    expect(freshnessRanked[0].key).toBe('arxiv:2306.15595')

    const equalRanked = rankAlignedSemanticResults({
      items: [recentWeakMatch, classicHighMatch],
      profile: enProfile,
      negativeRecords: [],
      dismissedKeys: new Set(),
      currentLocationPapers: [],
      rankingMode: 'semantic-equal',
      timeWindow: 'all',
      now
    })
    expect(equalRanked[0].key).toBe('arxiv:2306.15595')

    // Cloud collection incremental sync + GTE-Large similar recommendation
    db.saveScholarInboxSession({
      cookies: [{ name: 'session', value: 'tok' }],
      accountLabel: 'sync-tester'
    })
    const addedPapers: string[] = []
    const syncFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/api/get_all_user_collections')) {
        return makeMockResponse({ collections: [{ id: 'c-1', name: 'Bookmarks' }] })
      }
      if (u.includes('/api/create_collection/')) {
        return makeMockResponse({ id: 'c-99', name: 'PaperLens · RoPE Research' })
      }
      if (u.includes('/api/get_collections') && !u.includes('similar')) {
        return makeMockResponse({ papers: [] })
      }
      if (u.includes('/api/search')) {
        return makeMockResponse({
          success: true,
          digest_df: [
            {
              paper_id: 'si-rope-seed',
              title: 'RoFormer Enhanced Transformer with Rotary Position Embedding',
              arxiv_id: '2104.09864'
            }
          ]
        })
      }
      if (u.includes('/api/add_batch_paper_to_collection/') || u.includes('/api/add_paper_to_collection/')) {
        addedPapers.push(String(init?.body ?? ''))
        return makeMockResponse({ success: true })
      }
      if (u.includes('/api/get_collections_similar_papers/')) {
        return makeMockResponse({
          papers: [
            {
              paper_id: 'si-yarn',
              title: 'YaRN Efficient Context Window Extension of Large Language Models',
              year: 2024,
              abstract: 'Rotary position embedding extrapolation for transformer context.',
              arxiv_id: '2309.00071'
            }
          ]
        })
      }
      return makeMockResponse({})
    })

    const syncClient = new ScholarInboxClient(db, {
      fetchImpl: syncFetch as unknown as typeof fetch,
      sleepImpl: async () => {}
    })
    const syncRes = await syncRecentSeedsToCloudCollection({
      client: syncClient,
      profile: enProfile,
      projectName: proj.name,
      negativeRecords: [],
      dismissedKeys: new Set(),
      dismissedScholarIds: new Set(),
      currentLocationPapers: db.listPapers(),
      rankingMode: 'semantic-equal',
      timeWindow: 'all'
    })
    expect(syncRes.collectionName).toBe('PaperLens · RoPE Research')
    expect(syncRes.matchedCount).toBe(1)
    expect(syncRes.addedCount).toBe(1)
    expect(addedPapers).toHaveLength(1)
    expect(syncRes.items[0].arxivId).toBe('2309.00071')
  })

  it('registers extensions/scholar-inbox manifest and defaults to disabled', () => {
    const extDir = path.resolve(__dirname, '..', 'extensions')
    const list = scanExtensions(extDir, {})
    const si = list.find((e) => e.id === 'scholar-inbox')
    expect(si).toBeDefined()
    expect(si?.enabled).toBe(false)
    expect(si?.name).toContain('Scholar Inbox')
  })

  it('uses POST /api/search (text & semantic) and Bookmarks collection routes for toggling bookmarks', async () => {
    db.saveScholarInboxSession({
      cookies: [{ name: 'session', value: 'tok-v2' }],
      accountLabel: 'route-tester'
    })
    const seen: Array<{ url: string; body: string }> = []
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      seen.push({ url: u, body: String(init?.body ?? '') })
      if (u.includes('/api/search')) {
        return makeMockResponse({
          success: true,
          digest_df: [{ paper_id: 99123, title: 'KV Cache Compression', arxiv_id: '2501.00001' }]
        })
      }
      if (u.includes('/api/get_all_user_collections')) {
        return makeMockResponse({ collections: [{ id: 42, name: 'Bookmarks' }] })
      }
      if (u.includes('/api/add_paper_to_collection/') || u.includes('/api/remove_paper_from_collection/')) {
        return makeMockResponse({ success: true })
      }
      return makeMockResponse({})
    })

    const client = new ScholarInboxClient(db, {
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleepImpl: async () => {}
    })

    const semRes = await client.search({ query: 'kv cache', mode: 'semantic', limit: 10 })
    expect(semRes).toHaveLength(1)
    expect(seen[0].url).toContain('/api/search')
    expect(JSON.parse(seen[0].body)).toMatchObject({ q: 'kv cache', mode: 'semantic', include: ['papers'] })

    const kwRes = await client.search({ query: 'kv cache', mode: 'keyword', limit: 10 })
    expect(kwRes).toHaveLength(1)
    expect(JSON.parse(seen[1].body)).toMatchObject({ q: 'kv cache', mode: 'text', include: ['papers'] })

    await client.toggleBookmark('99123', true)
    await client.toggleBookmark('99123', false)
    const addCall = seen.find((s) => s.url.includes('/api/add_paper_to_collection/'))
    const remCall = seen.find((s) => s.url.includes('/api/remove_paper_from_collection/'))
    expect(addCall).toBeDefined()
    expect(JSON.parse(addCall!.body)).toMatchObject({
      collection_id: 42,
      collection_name: 'Bookmarks',
      paper_id: 99123
    })
    expect(remCall).toBeDefined()
    expect(JSON.parse(remCall!.body)).toMatchObject({ collection_id: 42, paper_id: 99123 })
  })

  it('createTabRequestGuard isolates per-tab request sequences and drops stale or invalidated responses', () => {
    const guard = createTabRequestGuard(['digest', 'aligned', 'trending'] as const)
    const d1 = guard.next('digest')
    const a1 = guard.next('aligned')
    expect(guard.isCurrent('digest', d1)).toBe(true)
    expect(guard.isCurrent('aligned', a1)).toBe(true)

    // Rapid option switch on digest invalidates d1 without affecting aligned
    const d2 = guard.next('digest')
    expect(guard.isCurrent('digest', d1)).toBe(false)
    expect(guard.isCurrent('digest', d2)).toBe(true)
    expect(guard.isCurrent('aligned', a1)).toBe(true)

    // Source switch / unmount invalidates all in-flight requests
    guard.invalidateAll()
    expect(guard.isCurrent('digest', d2)).toBe(false)
    expect(guard.isCurrent('aligned', a1)).toBe(false)
  })

  it('cleans noisy local PDF filenames, hydrates official metadata with SQLite cache, and fuses GTE-Large neural neighbors + rich semantic recall', async () => {
    expect(
      extractSeedCleanIdentity({
        title: '03_Blended_Latent_Diffusion_2206.02779',
        sourceType: 'local',
        sourceId: null
      })
    ).toEqual({ cleanTitle: 'Blended Latent Diffusion', embeddedArxivId: '2206.02779' })

    expect(
      extractSeedCleanIdentity({
        title: 'B1_2301.08243_I_JEPA_CVPR2023.zh-CN.mono',
        sourceType: 'local',
        sourceId: null
      })
    ).toEqual({ cleanTitle: 'I JEPA', embeddedArxivId: '2301.08243' })

    const now = new Date('2026-06-15T00:00:00Z').getTime()
    const proj = db.saveProject({ name: 'WorldModel' })
    const p1 = db.createPaper({
      projectId: proj.id,
      title: '03_Blended_Latent_Diffusion_2206.02779',
      authors: [],
      abstract: '',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'p1.pdf'),
      pageCount: 20
    })
    const p2 = db.createPaper({
      projectId: proj.id,
      title: '02_RePaint_2201.09865',
      authors: [],
      abstract: '',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'p2.pdf'),
      pageCount: 20
    })
    db.updatePaper(p1.id, { lastReadPage: 8, lastReadAt: now })
    db.updatePaper(p2.id, { lastReadPage: 8, lastReadAt: now - 1000 })

    db.saveScholarInboxSession({
      cookies: [{ name: 'session', value: 'tok-dual' }],
      accountLabel: 'dual-tester'
    })

    let textSearchCalls = 0
    const dualFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/api/search')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.mode === 'text') {
          textSearchCalls += 1
          if (String(body.q).includes('Blended Latent Diffusion')) {
            return makeMockResponse({
              success: true,
              digest_df: [
                {
                  paper_id: '327686',
                  title: 'Blended Latent Diffusion',
                  arxiv_id: '2206.02779',
                  abstract:
                    'Text-driven local image editing in the latent space of pretrained latent diffusion models.'
                }
              ]
            })
          }
          if (String(body.q).includes('RePaint')) {
            return makeMockResponse({
              success: true,
              digest_df: [
                {
                  paper_id: '303924',
                  title: 'RePaint: Inpainting using Denoising Diffusion Probabilistic Models',
                  arxiv_id: '2201.09865',
                  abstract:
                    'Free-form image inpainting conditioning the reverse denoising diffusion process.'
                }
              ]
            })
          }
        }
        if (body.mode === 'semantic') {
          return makeMockResponse({
            success: true,
            digest_df: [
              // Already-in-library seed itself (noisy filename in local DB) -> MUST be filtered out!
              {
                paper_id: '303924',
                title: 'RePaint: Inpainting using Denoising Diffusion Probabilistic Models',
                arxiv_id: '2201.09865',
                year: 2022,
                similarity: 85,
                abstract: 'Free-form image inpainting conditioning the reverse denoising diffusion process.'
              },
              // Dual-hit candidate (in both neural neighbors and semantic search)
              {
                paper_id: '500001',
                title: 'GradPaint: Gradient-Guided Inpainting with Latent Diffusion Models',
                arxiv_id: '2502.11111',
                year: 2025,
                similarity: 78,
                abstract: 'Localized image inpainting and editing in latent diffusion models.'
              },
              // Semantic-only weaker candidate
              {
                paper_id: '500002',
                title: 'General Video Compression Benchmark',
                arxiv_id: '2505.22222',
                year: 2025,
                similarity: 55,
                abstract: 'Codec benchmark for streaming video.'
              }
            ]
          })
        }
      }
      if (u.includes('/api/get_similar_papers?paper_id=327686')) {
        return makeMockResponse({
          digest_df: [
            {
              paper_id: '500001',
              title: 'GradPaint: Gradient-Guided Inpainting with Latent Diffusion Models',
              arxiv_id: '2502.11111',
              year: 2025,
              abstract: 'Localized image inpainting and editing in latent diffusion models.'
            }
          ]
        })
      }
      if (u.includes('/api/get_similar_papers?paper_id=303924')) {
        return makeMockResponse({
          digest_df: [
            {
              paper_id: '500001',
              title: 'GradPaint: Gradient-Guided Inpainting with Latent Diffusion Models',
              arxiv_id: '2502.11111',
              year: 2025,
              abstract: 'Localized image inpainting and editing in latent diffusion models.'
            }
          ]
        })
      }
      return makeMockResponse({ digest_df: [] })
    })

    const client = new ScholarInboxClient(db, {
      fetchImpl: dualFetch as unknown as typeof fetch,
      sleepImpl: async () => {}
    })

    const selection = selectRecentReadingSeeds({
      papers: db.listPapers(),
      threadSignals: new Map(),
      projectId: proj.id,
      projectName: proj.name,
      now
    })

    const hydrated1 = await hydrateSeedsWithScholarInbox({
      seeds: selection.activeSeeds,
      client,
      db
    })
    expect(textSearchCalls).toBe(2)
    const h1P1 = hydrated1.find((s) => s.paper.id === p1.id)
    expect(h1P1?.hydrated?.scholarInboxId).toBe('327686')
    expect(h1P1?.hydrated?.officialAbstract).toContain('latent diffusion')

    // Second hydration call hits SQLite cache (0 extra text searches!)
    const hydrated2 = await hydrateSeedsWithScholarInbox({
      seeds: selection.activeSeeds,
      client,
      db
    })
    expect(textSearchCalls).toBe(2)
    const h2P2 = hydrated2.find((s) => s.paper.id === p2.id)
    expect(h2P2?.hydrated?.scholarInboxId).toBe('303924')

    const profile = buildPositiveProfileFromSeeds({
      ...selection,
      allSeeds: hydrated1,
      activeSeeds: hydrated1
    })

    const recall = await fetchAlignedRecommendations({
      client,
      db,
      profile,
      negativeRecords: [],
      dismissedKeys: new Set(),
      dismissedScholarIds: new Set(),
      currentLocationPapers: db.listPapers(),
      rankingMode: 'freshness-boost',
      timeWindow: '1y',
      now
    })

    // Already-read local seed RePaint (noisy filename 02_RePaint_2201.09865) was cleanly filtered out!
    expect(recall.items.some((i) => i.scholarInboxId === '303924')).toBe(false)
    // Dual-channel + multi-seed consensus neighbor GradPaint ranks #1 with high calibrated score!
    expect(recall.items[0].scholarInboxId).toBe('500001')
    expect(recall.items[0].relevanceScore).toBeGreaterThanOrEqual(0.85)
    expect(recall.items[0].recentMatchAnchorTitle).toBeTruthy()
  })

  it('areTitlesSamePaper merges cross-edition variants while preventing false merges on distinct methods & short titles', () => {
    const t1 = 'SDEdit: Guided Image Synthesis and Editing with Stochastic Differential Equations'
    const t2 = 'SDEdit: Image Synthesis and Editing with Stochastic Differential Equations'
    const t3 = 'Image Synthesis and Editing with Stochastic Differential Equations'

    expect(areTitlesSamePaper(t1, t2)).toBe(true)
    expect(areTitlesSamePaper(t1, t3)).toBe(true)
    expect(areTitlesSamePaper(t2, t3)).toBe(true)

    // Distinct method prefixes before colon must NOT be merged
    expect(
      areTitlesSamePaper(
        'GradPaint: Gradient-Guided Inpainting with Diffusion Models',
        'GuidPaint: Class-Guided Inpainting with Diffusion Models'
      )
    ).toBe(false)

    // Sequel / version suffix with distinct prefix must NOT be merged
    expect(
      areTitlesSamePaper(
        'PaperX: Fast Image Synthesis with Diffusion',
        'PaperX++: Fast Image Synthesis with Diffusion',
        ['Alice Chen'],
        ['Bob Wang']
      )
    ).toBe(false)

    // Short title (< 6 core tokens) with minor variant requires author overlap
    expect(
      areTitlesSamePaper(
        'Guided Latent Diffusion Image Editing',
        'Latent Diffusion Image Editing',
        ['Alice Chen'],
        ['Bob Wang']
      )
    ).toBe(false)
    expect(
      areTitlesSamePaper(
        'Guided Latent Diffusion Image Editing',
        'Latent Diffusion Image Editing',
        ['Chenlin Meng', 'Yutong He'],
        ['C. Meng']
      )
    ).toBe(true)
  })

  it('deduplicateScholarInboxItems collapses duplicate editions and preserves the richest metadata & bookmark', () => {
    const base: DiscoveryPaperItem = {
      key: 'si:101',
      title: 'Image Synthesis and Editing with Stochastic Differential Equations',
      authors: ['Chenlin Meng'],
      year: 2021,
      venue: null,
      citationCount: null,
      abstract: 'Short abstract.',
      arxivId: null,
      doi: null,
      pdfUrl: null,
      landingUrl: 'https://www.scholar-inbox.com/paper/101',
      sources: ['scholar-inbox'],
      scholarInboxId: '101',
      bookmarked: true
    }
    const rich: DiscoveryPaperItem = {
      key: 'arxiv:2108.01073',
      title: 'SDEdit: Guided Image Synthesis and Editing with Stochastic Differential Equations',
      authors: ['Chenlin Meng', 'Yutong He', 'Yang Song'],
      year: 2022,
      venue: 'ICLR 2022',
      citationCount: 1850,
      abstract:
        'We introduce SDEdit, a guided image synthesis and editing method based on stochastic differential equations that balances realism and faithfulness without task-specific training.',
      arxivId: '2108.01073',
      doi: null,
      pdfUrl: 'https://arxiv.org/pdf/2108.01073.pdf',
      landingUrl: 'https://arxiv.org/abs/2108.01073',
      sources: ['scholar-inbox'],
      scholarInboxId: '202',
      relevanceScore: 0.91,
      bookmarked: false
    }
    const thirdVariant: DiscoveryPaperItem = {
      ...base,
      key: 'si:303',
      scholarInboxId: '303',
      title: 'SDEdit: Image Synthesis and Editing with Stochastic Differential Equations',
      bookmarked: false
    }

    const deduped = deduplicateScholarInboxItems([base, rich, thirdVariant])
    expect(deduped).toHaveLength(1)
    expect(deduped[0].arxivId).toBe('2108.01073')
    expect(deduped[0].pdfUrl).toBe('https://arxiv.org/pdf/2108.01073.pdf')
    expect(deduped[0].citationCount).toBe(1850)
    expect(deduped[0].bookmarked).toBe(true)
    expect(deduped[0].abstract).toContain('balances realism and faithfulness')
  })

  it('recognizes arbitrarily renamed local PDFs in project subfolders via PDF Page 1 for both seed hydration, project-wide dedup, and UI status badges, and blocks dismissed variants', async () => {
    const now = Date.now()
    const proj = db.saveProject({ name: 'WorldModel文献库' })
    const folder = db.saveProjectFolder({
      projectId: proj.id,
      name: '局部重绘与FlowMatching视频编辑'
    })

    // User renamed the local PDF to a pure Chinese custom filename with empty abstract!
    const renamedPaper = db.createPaper({
      projectId: proj.id,
      folderId: folder.id,
      title: '我的自定义中文命名_随机微分方程笔记',
      authors: [],
      abstract: '',
      sourceType: 'local',
      filePath: path.join(tmpDir, 'custom_cn.pdf'),
      pageCount: 16
    })
    db.savePaperPages(renamedPaper.id, [
      {
        pageNumber: 1,
        rawText: [
          'Published as a conference paper at ICLR 2022',
          'arXiv:2108.01073v2 [cs.CV] 14 Jan 2022',
          'SDEdit: Guided Image Synthesis and Editing',
          'with Stochastic Differential Equations',
          'Chenlin Meng, Yutong He, Yang Song, Jiaming Song',
          'Abstract',
          'Guided image synthesis and editing with stochastic differential equations.'
        ].join('\n'),
        blocks: []
      }
    ])

    const headPagesMap = db.getPaperHeadPagesTextMap(1)
    const pageOneId = extractPageOneIdentity(headPagesMap.get(renamedPaper.id))
    expect(pageOneId.arxivIds).toContain('2108.01073')
    expect(pageOneId.candidateTitle).toContain('SDEdit: Guided Image Synthesis and Editing')

    db.saveScholarInboxSession({
      cookies: [{ name: 'session', value: 'tok-renamed' }],
      accountLabel: 'renamed-tester'
    })

    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/api/search')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { q?: string; mode?: string }
        if (body.mode === 'text' && body.q?.toLowerCase().includes('sdedit')) {
          return makeMockResponse({
            success: true,
            digest_df: [
              {
                paper_id: '700100',
                title: 'SDEdit: Guided Image Synthesis and Editing with Stochastic Differential Equations',
                arxiv_id: '2108.01073',
                year: 2022,
                authors: ['Chenlin Meng', 'Yutong He'],
                abstract:
                  'SDEdit synthesizes and edits realistic images using stochastic differential equations.'
              }
            ]
          })
        }
        if (body.mode === 'semantic') {
          return makeMockResponse({
            success: true,
            digest_df: [
              // Duplicate variant of the renamed local paper (different paper_id, NO arxiv_id!) -> MUST be filtered!
              {
                paper_id: '700199',
                title: 'SDEdit: Image Synthesis and Editing with Stochastic Differential Equations',
                year: 2022,
                similarity: 95,
                abstract: 'Image synthesis and editing using stochastic differential equations.'
              },
              // Another edition without prefix -> MUST also be filtered!
              {
                paper_id: '700198',
                title: 'Image Synthesis and Editing with Stochastic Differential Equations',
                year: 2021,
                similarity: 93,
                abstract: 'Image synthesis and editing using stochastic differential equations.'
              },
              // Dismissed paper variant (different paper_id & title tweak) -> MUST be filtered!
              {
                paper_id: '700299',
                title: 'FlowEdit: Text-Guided Inversion-Free Video Editing with Flow Matching',
                year: 2025,
                similarity: 88,
                abstract: 'Inversion-free text-guided editing via flow matching.'
              },
              // Genuine new recommendation appearing twice under two different paper_ids -> MUST merge to 1!
              {
                paper_id: '700301',
                title: 'DiffEdit: Diffusion-based Semantic Image Editing with Mask Guidance',
                year: 2023,
                similarity: 84,
                abstract: 'Short.'
              },
              {
                paper_id: '700302',
                title: 'Diffusion-based Semantic Image Editing with Mask Guidance',
                arxiv_id: '2210.11427',
                year: 2023,
                similarity: 86,
                abstract:
                  'DiffEdit automatically generates a mask highlighting regions to edit using diffusion model contrast.'
              }
            ]
          })
        }
      }
      if (u.includes('/api/get_similar_papers?paper_id=700100')) {
        return makeMockResponse({ digest_df: [] })
      }
      return makeMockResponse({ digest_df: [] })
    })

    const client = new ScholarInboxClient(db, {
      fetchImpl: mockFetch as unknown as typeof fetch,
      sleepImpl: async () => {}
    })

    const allPapers = db.listPapers()
    const selection = selectRecentReadingSeeds({
      papers: allPapers,
      threadSignals: new Map(),
      projectId: proj.id,
      projectName: proj.name,
      now
    })

    // 1. Seed hydration succeeds via Page 1 text even with pure-Chinese filename
    const hydratedSeeds = await hydrateSeedsWithScholarInbox({
      seeds: selection.activeSeeds,
      client,
      db,
      headPagesMap
    })
    expect(hydratedSeeds[0].hydrated?.scholarInboxId).toBe('700100')

    const profile = buildPositiveProfileFromSeeds({
      ...selection,
      allSeeds: hydratedSeeds,
      activeSeeds: hydratedSeeds
    })

    // 2. Dismiss one edition of FlowEdit; variant with slightly tweaked title must also be blocked
    const dismissedTitles = ['FlowEdit: Inversion-Free Video Editing with Flow Matching']

    // Project-wide scope papers (includes subfolder papers even when viewing project root!)
    const projectScopePapers = allPapers.filter((p) => p.projectId === proj.id)
    const recall = await fetchAlignedRecommendations({
      client,
      db,
      profile,
      negativeRecords: [],
      dismissedKeys: new Set(['si:700200']),
      dismissedScholarIds: new Set(['700200']),
      dismissedTitles,
      currentLocationPapers: projectScopePapers,
      headPagesMap,
      rankingMode: 'freshness-boost',
      timeWindow: 'all',
      now
    })

    // Only the merged single DiffEdit item survives!
    expect(recall.items).toHaveLength(1)
    expect(recall.items[0].arxivId).toBe('2210.11427')
    expect(recall.items[0].abstract).toContain('automatically generates a mask')

    // 3. Verify annotateDiscoveryLibraryMatches + resolvePaperLibraryStatus for digest/search/OpenAlex
    const searchResult: DiscoveryPaperItem = {
      key: 'si:700199',
      title: 'SDEdit: Image Synthesis and Editing with Stochastic Differential Equations',
      authors: ['Chenlin Meng'],
      year: 2022,
      venue: 'ICLR 2022',
      citationCount: 1800,
      abstract: 'Image synthesis and editing using stochastic differential equations.',
      arxivId: null,
      doi: null,
      pdfUrl: null,
      landingUrl: 'https://www.scholar-inbox.com/paper/700199',
      sources: ['scholar-inbox'],
      scholarInboxId: '700199'
    }
    const annotated = annotateDiscoveryLibraryMatches([searchResult], allPapers, undefined, headPagesMap)
    expect(annotated[0].matchedLibraryPaperIds).toContain(renamedPaper.id)

    // Inside folder -> shows inCurrentLocationPaperId
    const statusInFolder = resolvePaperLibraryStatus(annotated[0], allPapers, proj.id, folder.id)
    expect(statusInFolder.inCurrentLocationPaperId).toBe(renamedPaper.id)
    expect(statusInFolder.inOtherLocationPaperId).toBeNull()

    // At project root (outside subfolder) -> shows inOtherLocationPaperId
    const statusAtProjectRoot = resolvePaperLibraryStatus(annotated[0], allPapers, proj.id, null)
    expect(statusAtProjectRoot.inCurrentLocationPaperId).toBeNull()
    expect(statusAtProjectRoot.inOtherLocationPaperId).toBe(renamedPaper.id)

    // 4. Dismissed variant blocking also works in rerankByRecentReading (digest/trending/search)
    const reranked = rerankByRecentReading({
      items: [
        {
          ...searchResult,
          key: 'si:700299',
          scholarInboxId: '700299',
          title: 'FlowEdit: Text-Guided Inversion-Free Video Editing with Flow Matching'
        }
      ],
      profile,
      negativeRecords: [],
      dismissedKeys: new Set(['si:700200']),
      dismissedScholarIds: new Set(['700200']),
      dismissedTitles,
      mode: 'aligned',
      now
    })
    expect(reranked).toHaveLength(0)
  })
})
