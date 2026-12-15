import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { PaperImporter } from '../src/main/services/paper-importer'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-tmp')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('PaperLensDatabase', () => {
  it('persists papers, indexed pages, anchored threads, messages, and model profiles across reloads', async () => {
    const dbPath = path.join(tmpDir, 'unit-test.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const paper = db.createPaper({
      title: 'Denoising Diffusion Probabilistic Models',
      authors: ['Jonathan Ho'],
      sourceType: 'arxiv',
      sourceId: '2006.11239',
      filePath: 'source.pdf'
    })

    db.savePaperPages(paper.id, [
      { pageNumber: 1, rawText: 'Diffusion models define a Markov chain.', blocks: [] }
    ])
    expect(db.hasPaperIndex(paper.id)).toBe(true)

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 2,
      selectionType: 'region',
      selectedText: 'L_simple',
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.1 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })

    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '## 1. 核心直觉\n简化变分下界目标函数。',
      modelUsed: 'GPT-4o'
    })

    const profile = db.saveModelProfile({
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1/',
      apiKey: 'sk-test-secret',
      modelId: 'gpt-4o',
      supportsVision: true,
      isDefaultText: true,
      isDefaultVision: true
    })
    expect(profile.baseUrl).toBe('https://api.openai.com/v1')
    expect(profile.apiKey).toBe('sk-test-secret')

    db.close()

    // Re-open database from disk to verify atomic persistence
    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()

    expect(reopened.listPapers()).toHaveLength(1)
    expect(reopened.listThreads(paper.id)).toHaveLength(1)
    expect(reopened.listThreadMessages(thread.id)).toHaveLength(1)
    expect(reopened.getPreferredProfile(true)?.modelId).toBe('gpt-4o')

    // Cascade delete paper removes threads & messages
    reopened.deletePaper(paper.id)
    expect(reopened.listThreads(paper.id)).toHaveLength(0)
    expect(reopened.listThreadMessages(thread.id)).toHaveLength(0)
    reopened.close()
  })

  it('persists custom model profile order across reloads and cleans up on delete', async () => {
    const dbPath = path.join(tmpDir, 'model-order.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const m1 = db.saveModelProfile({
      name: 'Model A',
      baseUrl: 'https://a.example/v1',
      apiKey: 'k1',
      modelId: 'model-a',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })
    const m2 = db.saveModelProfile({
      name: 'Model B',
      baseUrl: 'https://b.example/v1',
      apiKey: 'k2',
      modelId: 'model-b',
      supportsVision: true,
      isDefaultText: false,
      isDefaultVision: true
    })
    const m3 = db.saveModelProfile({
      name: 'Model C',
      baseUrl: 'https://c.example/v1',
      apiKey: 'k3',
      modelId: 'model-c',
      supportsVision: false,
      isDefaultText: false,
      isDefaultVision: false
    })

    const reordered = db.reorderModelProfiles([m3.id, m1.id, m2.id])
    expect(reordered.map((p) => p.id)).toEqual([m3.id, m1.id, m2.id])
    db.close()

    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.listModelProfiles().map((p) => p.id)).toEqual([m3.id, m1.id, m2.id])

    reopened.deleteModelProfile(m1.id)
    expect(reopened.listModelProfiles().map((p) => p.id)).toEqual([m3.id, m2.id])
    reopened.close()
  })

  it('persists full-paper chat threads and per-thread modelProfileId without altering global defaults', async () => {
    const dbPath = path.join(tmpDir, 'full-paper-chat.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const defaultModel = db.saveModelProfile({
      name: 'Default Text',
      baseUrl: 'https://a.example/v1',
      apiKey: 'k1',
      modelId: 'text-default',
      supportsVision: false,
      isDefaultText: true,
      isDefaultVision: false
    })
    const altModel = db.saveModelProfile({
      name: 'Alt Vision',
      baseUrl: 'https://b.example/v1',
      apiKey: 'k2',
      modelId: 'vision-alt',
      supportsVision: true,
      isDefaultText: false,
      isDefaultVision: true
    })
    const paper = db.createPaper({
      title: 'Test Paper',
      sourceType: 'local',
      filePath: 'source.pdf'
    })

    const chatThread = db.createThread({
      paperId: paper.id,
      pageNumber: 0,
      selectionType: 'chat',
      selectedText: '',
      rects: [],
      contentKind: 'general',
      depthMode: 'technical',
      modelProfileId: altModel.id
    })
    expect(chatThread.selectionType).toBe('chat')
    expect(chatThread.title).toBe('全文对话')
    expect(chatThread.modelProfileId).toBe(altModel.id)

    db.updateThread(chatThread.id, { modelProfileId: defaultModel.id })
    db.close()

    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    const loaded = reopened.getThread(chatThread.id)
    expect(loaded?.selectionType).toBe('chat')
    expect(loaded?.modelProfileId).toBe(defaultModel.id)
    // Global default text model remains untouched
    expect(reopened.getPreferredProfile(false)?.id).toBe(defaultModel.id)
    expect(reopened.getPreferredProfile(true)?.id).toBe(altModel.id)
    reopened.close()
  })

  it('persists visionHandoffToText setting and thread ocrText across reloads', async () => {
    const dbPath = path.join(tmpDir, 'vision-handoff.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    expect(db.getAppSettings().visionHandoffToText).toBe(false)
    const updatedSettings = db.saveAppSettings({ visionHandoffToText: true })
    expect(updatedSettings.visionHandoffToText).toBe(true)

    const paper = db.createPaper({
      title: 'Attention Is All You Need',
      sourceType: 'local',
      filePath: 'source.pdf'
    })
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 4,
      selectionType: 'region',
      selectedText: '',
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.2 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })
    expect(thread.ocrText).toBeNull()

    const ocrFormula = '$$\\text{Attention}(Q,K,V)=\\text{softmax}(QK^T/\\sqrt{d_k})V$$'
    db.updateThread(thread.id, { ocrText: ocrFormula })
    db.close()

    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.getAppSettings().visionHandoffToText).toBe(true)
    expect(reopened.getThread(thread.id)?.ocrText).toBe(ocrFormula)
    reopened.close()
  })

  it('handles rapid consecutive contentKind updates and invalid kind safely without failing', async () => {
    const dbPath = path.join(tmpDir, 'rapid-kind.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const paper = db.createPaper({
      title: 'Rapid Kind Paper',
      sourceType: 'local',
      filePath: 'source.pdf'
    })
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 1,
      selectionType: 'text',
      selectedText: 'Self-attention mechanism',
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.03 }],
      contentKind: 'general',
      depthMode: 'technical'
    })

    const kinds = ['formula', 'figure', 'algorithm', 'table', 'concept', 'general', 'concept'] as const
    for (const k of kinds) {
      const updated = db.updateThread(thread.id, { contentKind: k })
      expect(updated?.contentKind).toBe(k)
    }

    // Unknown contentKind value must not crash and must preserve previous valid kind
    const safeResult = db.updateThread(thread.id, {
      contentKind: 'nonexistent_kind' as unknown as 'concept'
    })
    expect(safeResult?.contentKind).toBe('concept')

    db.close()
    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.getThread(thread.id)?.contentKind).toBe('concept')
    reopened.close()
  })

  it('supports hierarchical project folders, cycle prevention, safe promotion on delete, and cross-project cleanup', async () => {
    const dbPath = path.join(tmpDir, 'project-folders.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()
    expect(db.getSchemaVersion()).toBe(6)

    const projA = db.saveProject({ name: 'LLM Systems', color: '#007AFF', readerPersona: 'Focus on memory' })
    const projB = db.saveProject({ name: 'Vision Models', color: '#34C759' })

    const rootFolder = db.saveProjectFolder({ projectId: projA.id, name: 'Attention' })
    const subFolder = db.saveProjectFolder({
      projectId: projA.id,
      parentId: rootFolder.id,
      name: 'KV Cache'
    })
    const leafFolder = db.saveProjectFolder({
      projectId: projA.id,
      parentId: subFolder.id,
      name: 'Quantization'
    })

    // Cycle prevention: moving rootFolder under its descendant leafFolder must throw
    expect(() =>
      db.saveProjectFolder({
        id: rootFolder.id,
        projectId: projA.id,
        parentId: leafFolder.id,
        name: 'Attention'
      })
    ).toThrow(/子文件夹/)

    // Assign papers into nested folders
    const p1 = db.createPaper({
      projectId: projA.id,
      folderId: subFolder.id,
      title: 'PagedAttention',
      sourceType: 'local',
      filePath: 'p1.pdf'
    })
    const p2 = db.createPaper({
      projectId: projA.id,
      folderId: leafFolder.id,
      title: 'KIVI Quantization',
      sourceType: 'local',
      filePath: 'p2.pdf'
    })
    expect(p1.folderId).toBe(subFolder.id)
    expect(p2.folderId).toBe(leafFolder.id)

    // Deleting middle folder `subFolder` must safely promote p1 and leafFolder up to rootFolder
    expect(db.deleteProjectFolder(subFolder.id)).toBe(true)
    expect(db.getProjectFolder(subFolder.id)).toBeNull()
    expect(db.getPaper(p1.id)?.folderId).toBe(rootFolder.id)
    expect(db.getProjectFolder(leafFolder.id)?.parentId).toBe(rootFolder.id)
    expect(db.getPaper(p2.id)?.folderId).toBe(leafFolder.id)

    // Moving p1 to another project clears its old folderId automatically
    const moved = db.updatePaper(p1.id, { projectId: projB.id })
    expect(moved?.projectId).toBe(projB.id)
    expect(moved?.folderId).toBeNull()

    // Deleting projA removes its folders while safely preserving p2 in unassigned (projectId & folderId = null)
    db.deleteProject(projA.id)
    expect(db.listProjectFolders(projA.id)).toHaveLength(0)
    expect(db.getPaper(p2.id)?.projectId).toBeNull()
    expect(db.getPaper(p2.id)?.folderId).toBeNull()

    db.close()
    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.getPaper(p1.id)?.projectId).toBe(projB.id)
    expect(reopened.getPaper(p2.id)?.projectId).toBeNull()
    reopened.close()
  })

  it('deep-searches library across title, abstract, full PDF pages, and breakdown notes with snippets', async () => {
    const dbPath = path.join(tmpDir, 'deep-search.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const pTitle = db.createPaper({
      title: 'Attention Is All You Need',
      authors: ['Ashish Vaswani'],
      sourceType: 'arxiv',
      sourceId: '1706.03762',
      filePath: 'a.pdf'
    })
    const pBody = db.createPaper({
      title: 'Efficient Serving Paper',
      authors: ['Jane Doe'],
      abstract: 'System optimizations for inference.',
      sourceType: 'local',
      filePath: 'b.pdf'
    })
    db.savePaperPages(pBody.id, [
      { pageNumber: 1, rawText: 'Introduction to serving systems.', blocks: [] },
      { pageNumber: 4, rawText: 'We introduce PagedAttention with non-contiguous KV cache blocks.', blocks: [] }
    ])
    const pNote = db.createPaper({
      title: 'Another Paper',
      authors: ['John Smith'],
      sourceType: 'local',
      filePath: 'c.pdf'
    })
    const thread = db.createThread({
      paperId: pNote.id,
      pageNumber: 2,
      selectionType: 'text',
      selectedText: 'Rotary positional embedding derivation',
      rects: [],
      contentKind: 'formula',
      depthMode: 'technical',
      title: 'RoPE 推导'
    })
    db.createMessage({
      paperId: pNote.id,
      threadId: thread.id,
      scope: 'thread',
      role: 'assistant',
      content: '这里详细推导了复数旋转矩阵与相对位置编码的等价性。'
    })

    // 1. Title hit
    const m1 = db.searchLibraryPapers('attention need')
    expect(m1.some((m) => m.paperId === pTitle.id && m.matchType === 'title')).toBe(true)

    // 2. Full PDF page text hit with exact page number & snippet
    const m2 = db.searchLibraryPapers('pagedattention kv cache')
    expect(m2).toHaveLength(1)
    expect(m2[0].paperId).toBe(pBody.id)
    expect(m2[0].matchType).toBe('fulltext')
    expect(m2[0].pageNumber).toBe(4)
    expect(m2[0].snippet).toContain('PagedAttention')

    // 3. Breakdown note / message hit
    const m3 = db.searchLibraryPapers('复数旋转矩阵')
    expect(m3).toHaveLength(1)
    expect(m3[0].paperId).toBe(pNote.id)
    expect(m3[0].matchType).toBe('note')
    expect(m3[0].snippet).toContain('复数旋转矩阵')

    db.close()
  })

  it('atomically batch-moves papers across projects, folders, and unassigned', async () => {
    const dbPath = path.join(tmpDir, 'batch-move.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const proj = db.saveProject({ name: 'Diffusion', color: '#007AFF' })
    const folder = db.saveProjectFolder({ projectId: proj.id, name: 'Samplers' })
    const p1 = db.createPaper({ title: 'DDPM', sourceType: 'local', filePath: '1.pdf' })
    const p2 = db.createPaper({ title: 'DDIM', sourceType: 'local', filePath: '2.pdf' })
    const p3 = db.createPaper({ title: 'Flow Matching', sourceType: 'local', filePath: '3.pdf' })

    const movedToFolder = db.movePapersLocation([p1.id, p2.id], proj.id, folder.id)
    expect(movedToFolder.moved).toHaveLength(2)
    expect(movedToFolder.skippedDuplicates).toHaveLength(0)
    expect(movedToFolder.moved.every((p) => p.projectId === proj.id && p.folderId === folder.id)).toBe(true)
    expect(db.getPaper(p3.id)?.projectId).toBeNull()

    const movedToUnassigned = db.movePapersLocation([p1.id, p2.id], null, folder.id)
    expect(movedToUnassigned.moved).toHaveLength(2)
    expect(movedToUnassigned.moved.every((p) => p.projectId === null && p.folderId === null)).toBe(true)

    db.close()
    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.getPaper(p1.id)?.projectId).toBeNull()
    expect(reopened.getPaper(p2.id)?.folderId).toBeNull()
    reopened.close()
  })

  it('orders papers by recently read first and recently imported first without being perturbed by folder moves', async () => {
    const dbPath = path.join(tmpDir, 'paper-sorting.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const proj = db.saveProject({ name: 'NLP', color: '#007AFF' })
    const p1 = db.createPaper({ title: 'Oldest Imported', sourceType: 'local', filePath: '1.pdf' })
    const p2 = db.createPaper({ title: 'Middle Imported', sourceType: 'local', filePath: '2.pdf' })
    const p3 = db.createPaper({ title: 'Newest Imported', sourceType: 'local', filePath: '3.pdf' })

    // Initially ordered by recently imported first: p3, p2, p1
    expect(db.listPapers().map((p) => p.id)).toEqual([p3.id, p2.id, p1.id])

    // Opening/reading p1 floats it to the top
    db.markPaperRead(p1.id, p3.createdAt + 100)
    expect(db.listPapers().map((p) => p.id)).toEqual([p1.id, p3.id, p2.id])

    // Moving p2 into a project MUST NOT float p2 above p1 or p3
    db.movePapersLocation([p2.id], proj.id, null)
    expect(db.listPapers().map((p) => p.id)).toEqual([p1.id, p3.id, p2.id])

    // Importing p4 after reading p1 floats p4 ahead of p1 when createdAt is newer
    const p4 = db.createPaper({ title: 'Fresh Import', sourceType: 'local', filePath: '4.pdf' })
    if (p4.createdAt <= (db.getPaper(p1.id)?.lastReadAt ?? 0)) {
      db.markPaperRead(p1.id, p4.createdAt + 50)
      expect(db.listPapers().map((p) => p.id)[0]).toBe(p1.id)
    } else {
      expect(db.listPapers().map((p) => p.id)[0]).toBe(p4.id)
    }

    db.close()
  })

  it('batch-deletes multiple papers with cascade cleanup while preserving remaining papers', async () => {
    const dbPath = path.join(tmpDir, 'batch-delete.db')
    const db = new PaperLensDatabase(dbPath)
    await db.init()

    const p1 = db.createPaper({ title: 'Delete Me 1', sourceType: 'local', filePath: 'a.pdf' })
    const p2 = db.createPaper({ title: 'Delete Me 2', sourceType: 'local', filePath: 'b.pdf' })
    const keep = db.createPaper({ title: 'Keep Me', sourceType: 'local', filePath: 'c.pdf' })

    const t1 = db.createThread({
      paperId: p1.id,
      pageNumber: 1,
      selectionType: 'text',
      selectedText: 'alpha',
      rects: [],
      contentKind: 'concept',
      depthMode: 'technical',
      title: 'Thread 1'
    })
    db.createMessage({
      paperId: p1.id,
      threadId: t1.id,
      role: 'assistant',
      content: 'Breakdown 1'
    })
    db.savePaperPages(p1.id, [{ pageNumber: 1, rawText: 'Page 1 text', blocks: [] }])

    const deleted = db.deletePapers([p1.id, p2.id, p1.id])
    expect(deleted).toEqual([p1.id, p2.id])
    expect(db.listPapers().map((p) => p.id)).toEqual([keep.id])
    expect(db.listThreads(p1.id)).toEqual([])
    expect(db.getPaperPages(p1.id)).toEqual([])

    db.close()
    const reopened = new PaperLensDatabase(dbPath)
    await reopened.init()
    expect(reopened.listPapers().map((p) => p.id)).toEqual([keep.id])
    reopened.close()
  })

  it('renames PDF to readable title before trashing and rolls back safely on trash failure', async () => {
    const dataRoot = path.join(tmpDir, 'trash-data')
    fs.mkdirSync(dataRoot, { recursive: true })
    const db = new PaperLensDatabase(path.join(dataRoot, 'paperlens.db'))
    await db.init()
    const importer = new PaperImporter(db, dataRoot)

    const pOk = db.createPaper({
      title: 'Attention: Is All You Need?',
      sourceType: 'local',
      filePath: ''
    })
    const okDir = path.join(dataRoot, 'library', pOk.id)
    const okSnips = path.join(okDir, 'snips')
    fs.mkdirSync(okSnips, { recursive: true })
    fs.writeFileSync(path.join(okDir, 'source.pdf'), '%PDF-1.4 ok')
    fs.writeFileSync(path.join(okSnips, 'snip1.png'), 'png')

    const trashedPaths: string[] = []
    const okRes = await importer.trashPaperFiles(pOk.id, pOk.title, '', async (fullPath) => {
      trashedPaths.push(fullPath)
      expect(fs.existsSync(fullPath)).toBe(true)
      fs.unlinkSync(fullPath)
    })
    expect(okRes).toEqual({ ok: true, trashedPdf: true })
    expect(trashedPaths).toHaveLength(1)
    expect(path.basename(trashedPaths[0])).toBe('Attention Is All You Need.pdf')
    expect(fs.existsSync(okDir)).toBe(false)

    // Failure case: rollback renamed PDF back to source.pdf and keep directory intact
    const pFail = db.createPaper({
      title: 'Protected Paper',
      sourceType: 'local',
      filePath: ''
    })
    const failDir = path.join(dataRoot, 'library', pFail.id)
    fs.mkdirSync(failDir, { recursive: true })
    const origPdf = path.join(failDir, 'source.pdf')
    fs.writeFileSync(origPdf, '%PDF-1.4 keep')

    const failRes = await importer.trashPaperFiles(pFail.id, pFail.title, '', async () => {
      throw new Error('Recycle Bin disabled')
    })
    expect(failRes.ok).toBe(false)
    expect(failRes.trashedPdf).toBe(false)
    expect(failRes.error).toContain('Recycle Bin disabled')
    expect(fs.existsSync(origPdf)).toBe(true)
    expect(fs.readFileSync(origPdf, 'utf8')).toBe('%PDF-1.4 keep')

    db.close()
  })
})
