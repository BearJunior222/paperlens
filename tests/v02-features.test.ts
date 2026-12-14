import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { PaperImporter } from '../src/main/services/paper-importer'
import { exportPaperToObsidianMarkdown } from '../src/main/services/markdown-exporter'
import { parseLooseJson } from '../src/main/services/structure-analyzer'
import { checkPythonEnvironment, runLocalPythonCode } from '../src/main/services/python-runner'

const tmpRoot = path.resolve(process.cwd(), '.app-data', 'test-v02')

afterEach(() => {
  if (fs.existsSync(tmpRoot)) {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  }
})

describe('v0.2 attachments, settings, and Obsidian Markdown export', () => {
  it('stores cross-page attachments, app settings, and exports Obsidian Markdown with assets', async () => {
    fs.mkdirSync(tmpRoot, { recursive: true })
    const db = new PaperLensDatabase(path.join(tmpRoot, 'v02.db'))
    await db.init()

    const savedSettings = db.saveAppSettings({
      readerPersona: '熟悉 PyTorch，跳过基础科普',
      pythonPath: 'C:\\Python\\pytorch\\python.exe'
    })
    expect(savedSettings.readerPersona).toContain('PyTorch')

    // Create dummy PNG files to verify asset copying
    const snipPng = path.join(tmpRoot, 'snip.png')
    const refPng = path.join(tmpRoot, 'ref.png')
    fs.writeFileSync(snipPng, Buffer.from([137, 80, 78, 71]))
    fs.writeFileSync(refPng, Buffer.from([137, 80, 78, 71]))

    const paper = db.createPaper({
      title: 'FlashAttention: Fast and Memory-Efficient Exact Attention',
      authors: ['Tri Dao'],
      abstract: 'IO-aware exact attention algorithm.',
      sourceType: 'arxiv',
      sourceId: '2205.14135',
      filePath: 'source.pdf',
      pageCount: 16
    })

    db.updatePaper(paper.id, {
      sectionSummaries: [
        {
          title: '3 FlashAttention Algorithm',
          pageNumber: 4,
          level: 1,
          summary: '通过分块 tiling 与在线 softmax 避免在 HBM 中物化 N×N 注意力矩阵。',
          keyPoints: ['分块加载 Q/K/V 至 SRAM', '反向传播重算避免显存爆炸']
        }
      ],
      notations: [
        { symbol: 'N', meaning: '序列长度', dimension: '标量', firstPage: 2, source: 'auto' },
        { symbol: 'Q, K, V', meaning: '注意力输入矩阵', dimension: '[N, d]', firstPage: 2, source: 'auto' }
      ]
    })

    const t1 = db.createThread({
      paperId: paper.id,
      pageNumber: 3,
      selectionType: 'region',
      selectedText: 'Figure 1: Tiling diagram',
      imagePath: snipPng,
      rects: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.3 }],
      contentKind: 'figure',
      depthMode: 'technical'
    })
    db.updateThread(t1.id, { pinned: true })

    const att = db.createThreadAttachment({
      threadId: t1.id,
      paperId: paper.id,
      pageNumber: 4,
      selectionType: 'region',
      selectedText: 'Online softmax rescaling eq',
      imagePath: refPng,
      rects: [{ x: 0.1, y: 0.5, w: 0.7, h: 0.1 }]
    })
    expect(db.listThreadAttachments(t1.id)).toHaveLength(1)
    expect(att.pageNumber).toBe(4)

    db.createMessage({
      paperId: paper.id,
      threadId: t1.id,
      role: 'assistant',
      content:
        '## 1. 核心直觉\n利用在线 softmax 统计量 \\(m_i, l_i\\) 合并分块结果。\n\n## 推荐追问\n- 这条推荐追问不应被导出到 Obsidian 笔记'
    })

    // Unpinned second thread
    db.createThread({
      paperId: paper.id,
      pageNumber: 8,
      selectionType: 'text',
      selectedText: 'Minor ablation note',
      rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.05 }],
      contentKind: 'general',
      depthMode: 'intuitive'
    })

    const exportDir = path.join(tmpRoot, 'obsidian-out')
    const exported = exportPaperToObsidianMarkdown({
      db,
      paperId: paper.id,
      scope: 'pinned',
      targetDirectory: exportDir
    })

    expect(exported.exportedThreads).toBe(1)
    expect(exported.copiedImages).toBe(2)
    expect(exported.filePath && fs.existsSync(exported.filePath)).toBe(true)

    const md = fs.readFileSync(exported.filePath!, 'utf8')
    expect(md).toContain('source_id: "2205.14135"')
    expect(md).toContain('## 章节精读要点')
    expect(md).toContain('## 全篇符号与维度表')
    expect(md).toContain('跨页对照引用')
    expect(md).toContain('$m_i, l_i$')
    expect(md).not.toContain('推荐追问')
    expect(md).not.toContain('Minor ablation note')

    db.close()
  })

  it('resolves portable relative snips and heals moved legacy absolute paths during Obsidian export', async () => {
    const movedDataRoot = path.join(tmpRoot, 'moved-install-dir', 'data')
    fs.mkdirSync(movedDataRoot, { recursive: true })
    const db = new PaperLensDatabase(path.join(movedDataRoot, 'paperlens.db'))
    await db.init()

    // Fresh DB has neutral empty pythonPath (no hardcoded personal Anaconda path)
    expect(db.getAppSettings().pythonPath).toBe('')

    const importer = new PaperImporter(db, movedDataRoot)
    const paper = db.createPaper({
      title: 'Portable Paper',
      sourceType: 'local',
      filePath: 'source.pdf'
    })

    const savedRel = importer.saveSnipImage(
      paper.id,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
    )
    expect(savedRel).toMatch(/^snips\/.+\.png$/)
    expect(path.isAbsolute(savedRel)).toBe(false)
    expect(importer.resolveSnipImagePath(savedRel, paper.id)).not.toBeNull()

    // Simulate legacy DB storing an absolute path from a previous drive/directory
    const legacyMovedPath = `Z:\\OldMachine\\PaperLens\\data\\library\\${paper.id}\\${savedRel.replace('/', '\\')}`
    expect(importer.resolveSnipImagePath(legacyMovedPath, paper.id)).not.toBeNull()

    db.createThread({
      paperId: paper.id,
      pageNumber: 1,
      selectionType: 'region',
      selectedText: 'Eq (1)',
      imagePath: legacyMovedPath,
      rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.1 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })

    const outDir = path.join(tmpRoot, 'portable-export')
    const exported = exportPaperToObsidianMarkdown({
      db,
      paperId: paper.id,
      scope: 'all',
      targetDirectory: outDir,
      resolveSnipPath: (imgPath, pId) => importer.resolveSnipImagePath(imgPath, pId)
    })
    expect(exported.copiedImages).toBe(1)

    db.close()
  })
})

describe('parseLooseJson', () => {
  it('extracts JSON wrapped in markdown fences', () => {
    const parsed = parseLooseJson<{ sections: unknown[] }>('```json\n{"sections": [1, 2]}\n```')
    expect(parsed.sections).toEqual([1, 2])
  })
})

describe('local PyTorch runner', () => {
  const localPy = process.env.PAPERLENS_TEST_PYTHON?.trim() || ''

  it('detects configured PyTorch env and executes a real PyTorch tensor verification snippet', async () => {
    if (!localPy || !fs.existsSync(localPy)) return
    const env = await checkPythonEnvironment(localPy)
    expect(env.available).toBe(true)
    expect(env.packages?.torch).toBe(true)

    const run = await runLocalPythonCode({
      pythonPath: localPy,
      sandboxRoot: path.join(tmpRoot, 'sandbox'),
      code: [
        'import torch, math',
        'q = torch.randn(2, 4, 8)',
        'k = torch.randn(2, 4, 8)',
        'scores = torch.matmul(q, k.transpose(-2, -1)) / math.sqrt(8)',
        'attn = torch.softmax(scores, dim=-1)',
        'print("attn_shape:", list(attn.shape))',
        'print("row_sum_ok:", torch.allclose(attn.sum(dim=-1), torch.ones(2, 4)))'
      ].join('\n')
    })

    expect(run.ok).toBe(true)
    expect(run.stdout).toContain('attn_shape: [2, 4, 4]')
    expect(run.stdout).toContain('row_sum_ok: True')
    expect(run.images).toBeUndefined()
  }, 25000)

  it('captures generated visualization images cleanly and deletes temp run directories afterwards', async () => {
    if (!localPy || !fs.existsSync(localPy)) return
    const sandboxRoot = path.join(tmpRoot, 'sandbox-viz')
    const run = await runLocalPythonCode({
      pythonPath: localPy,
      sandboxRoot,
      code: [
        'import base64',
        'png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")',
        'with open("preview.png", "wb") as f:',
        '    f.write(png)',
        'print("chart_saved: ok")'
      ].join('\n')
    })

    expect(run.ok).toBe(true)
    expect(run.stdout).toContain('chart_saved: ok')
    expect(run.images).toHaveLength(1)
    expect(run.images?.[0]).toMatch(/^data:image\/png;base64,/)
    // Temp run directory must be fully cleaned up (zero leftover files)
    expect(fs.readdirSync(sandboxRoot)).toEqual([])
  }, 15000)
})
