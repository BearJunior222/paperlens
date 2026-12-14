import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { scanExtensions } from '../src/main/services/extension-scanner'
import {
  buildChatOutlineForThread,
  cleanupChatOutlineCacheForMessages
} from '../src/main/services/chat-outline-runner'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-extensions')
const workspaceExtensionsDir = path.resolve(process.cwd(), 'extensions')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('extensions scanner & general settings persistence', () => {
  it('scans extensions directory with manifest, bare folder fallback, and ignores hidden folders', () => {
    const extRoot = path.join(tmpDir, 'extensions')
    fs.mkdirSync(path.join(extRoot, '.hidden-dir'), { recursive: true })
    fs.mkdirSync(path.join(extRoot, '_draft'), { recursive: true })
    fs.mkdirSync(path.join(extRoot, 'bare-plugin'), { recursive: true })
    fs.mkdirSync(path.join(extRoot, 'arxiv-helper'), { recursive: true })
    fs.writeFileSync(
      path.join(extRoot, 'arxiv-helper', 'manifest.json'),
      JSON.stringify({
        id: 'arxiv-helper',
        name: 'arXiv Helper',
        version: '1.2.0',
        description: 'Quick arXiv metadata lookup'
      })
    )

    const items = scanExtensions(extRoot, { 'arxiv-helper': true })
    expect(items).toHaveLength(2)

    const arxiv = items.find((i) => i.id === 'arxiv-helper')
    expect(arxiv?.name).toBe('arXiv Helper')
    expect(arxiv?.version).toBe('1.2.0')
    expect(arxiv?.description).toBe('Quick arXiv metadata lookup')
    expect(arxiv?.enabled).toBe(true)

    const bare = items.find((i) => i.id === 'bare-plugin')
    expect(bare?.name).toBe('bare-plugin')
    expect(bare?.enabled).toBe(false)
  })

  it('persists global defaultSettingsTab and enabledExtensions across reloads', async () => {
    const dbPath = path.join(tmpDir, 'general.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const initial = db.getAppSettings()
    expect(initial.defaultSettingsTab).toBe('models')
    expect(initial.enabledExtensions).toEqual({})

    const saved = db.saveAppSettings({
      defaultSettingsTab: 'general',
      enabledExtensions: { 'arxiv-helper': true, 'bare-plugin': false }
    })
    expect(saved.defaultSettingsTab).toBe('general')
    expect(saved.enabledExtensions).toEqual({ 'arxiv-helper': true, 'bare-plugin': false })

    const reloaded = new PaperLensDatabase(dbPath)
    await reloaded.init()
    const afterReload = reloaded.getAppSettings()
    expect(afterReload.defaultSettingsTab).toBe('general')
    expect(afterReload.enabledExtensions).toEqual({ 'arxiv-helper': true, 'bare-plugin': false })

    const fallback = reloaded.saveAppSettings({
      defaultSettingsTab: 'invalid-tab' as never
    })
    expect(fallback.defaultSettingsTab).toBe('models')
  })

  it('discovers workspace chat-outline plugin disabled by default and builds immutable cached outlines', async () => {
    const discovered = scanExtensions(workspaceExtensionsDir, {})
    const chatOutline = discovered.find((e) => e.id === 'chat-outline')
    expect(chatOutline).toBeTruthy()
    expect(chatOutline?.name).toBe('对话目录索引')
    expect(chatOutline?.enabled).toBe(false)

    const babeldocExt = discovered.find((e) => e.id === 'babeldoc-translate')
    expect(babeldocExt).toBeTruthy()
    expect(babeldocExt?.name).toBe('BabelDOC 英文文献翻译')
    expect(babeldocExt?.enabled).toBe(false)

    const discoveryTranslateExt = discovered.find((e) => e.id === 'discovery-translate')
    expect(discoveryTranslateExt).toBeTruthy()
    expect(discoveryTranslateExt?.name).toBe('探索论文标题与摘要翻译')
    expect(discoveryTranslateExt?.enabled).toBe(false)

    const dbPath = path.join(tmpDir, 'chat-outline.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const paper = db.createPaper({
      title: 'Attention Is All You Need',
      sourceType: 'local',
      filePath: 'source.pdf'
    })
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 4,
      selectionType: 'text',
      selectedText: 'Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V',
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.05 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })

    const m0 = db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '## 1. 核心直觉\n该公式定义了**缩放点积注意**机制，通过除以根号 d_k 防止梯度消失。'
    })
    const m1User = db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'user',
      content: '请问这里的缩放因子为什么要除以根号 d_k，如果不除梯度会怎样变化？'
    })
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '当维度较大时点积方差会放大到 d_k 倍，导致 softmax 进入饱和区。'
    })
    // In-flight user question without an assistant reply yet (must NOT appear in outline)
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'user',
      content: '正在等待流式回复的追问'
    })

    // 1. Disabled by default -> returns empty list
    const whenDisabled = await buildChatOutlineForThread({
      db,
      extensionsDir: workspaceExtensionsDir,
      input: {
        threadId: thread.id,
        threadTitle: thread.title,
        contentKind: thread.contentKind,
        selectedText: thread.selectedText
      }
    })
    expect(whenDisabled).toEqual([])

    // 2. Enable plugin without configured AI -> local zero-token fallback with original words
    db.saveAppSettings({ enabledExtensions: { 'chat-outline': true } })
    const localEntries = await buildChatOutlineForThread({
      db,
      extensionsDir: workspaceExtensionsDir,
      input: {
        threadId: thread.id,
        threadTitle: thread.title,
        contentKind: thread.contentKind,
        selectedText: thread.selectedText
      }
    })
    expect(localEntries).toHaveLength(2)
    expect(localEntries[0].messageId).toBe(m0.id)
    expect(localEntries[0].title).toBe('缩放点积注意')
    expect(localEntries[1].messageId).toBe(m1User.id)
    expect(localEntries[1].title).toContain('缩放因子为什么要除以根号 d_k')

    // 3. Configure AI model & add a new completed follow-up -> existing cached titles are NEVER overwritten,
    // while new turn uses AI and is also cached permanently
    db.saveModelProfile({
      name: 'Mock Text',
      baseUrl: 'https://example.com/v1',
      apiKey: 'sk-mock',
      modelId: 'mock-model',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '现在流式回复完成了。'
    })

    const mockAi = vi.fn().mockResolvedValue('正在等待流式回复的追问')
    const mixedEntries = await buildChatOutlineForThread({
      db,
      extensionsDir: workspaceExtensionsDir,
      input: {
        threadId: thread.id,
        threadTitle: thread.title,
        contentKind: thread.contentKind,
        selectedText: thread.selectedText
      },
      aiCompleter: mockAi
    })

    expect(mixedEntries).toHaveLength(3)
    expect(mixedEntries[0].title).toBe('缩放点积注意')
    expect(mixedEntries[1].title).toBe(localEntries[1].title)
    expect(mixedEntries[2].title).toBe('正在等待流式回复的追问')
    // Only the 1 brand-new message invoked AI; the 2 previously cached titles were untouched
    expect(mockAi).toHaveBeenCalledTimes(1)

    // Subsequent call uses cache exclusively (0 AI calls, immutable titles)
    await buildChatOutlineForThread({
      db,
      extensionsDir: workspaceExtensionsDir,
      input: {
        threadId: thread.id,
        threadTitle: thread.title,
        contentKind: thread.contentKind,
        selectedText: thread.selectedText
      },
      aiCompleter: mockAi
    })
    expect(mockAi).toHaveBeenCalledTimes(1)

    // Deleting a thread cleans up its cached outline titles
    cleanupChatOutlineCacheForMessages(db, [m0.id, m1User.id])
    const remainingCache = db.getPluginData<Record<string, string>>('chat-outline', 'titles', {})
    expect(remainingCache[m0.id]).toBeUndefined()
    expect(remainingCache[m1User.id]).toBeUndefined()
  })
})
