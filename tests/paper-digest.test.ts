import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  mindMapToMermaid,
  normalizeMindMapTree
} from '../src/main/services/structure-analyzer'
import { exportPaperToObsidianMarkdown } from '../src/main/services/markdown-exporter'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-digest-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Paper digest & mind map', () => {
  it('normalizes mind map trees, converts page strings, and exports valid Mermaid syntax', () => {
    const tree = normalizeMindMapTree(
      {
        label: 'Attention Is All You Need',
        children: [
          {
            label: '核心方法',
            pageNumber: 'p.3',
            children: [
              { label: 'Scaled Dot-Product Attention (公式1)', pageNumber: 4 },
              { label: 'Multi-Head Attention', pageNumber: '第 5 页' }
            ]
          },
          {
            label: '实验结论',
            pageNumber: 8,
            children: [{ label: 'WMT 2014 EN-DE 28.4 BLEU', pageNumber: 8 }]
          }
        ]
      },
      'Fallback Title'
    )

    expect(tree.id).toBe('n0')
    expect(tree.children).toHaveLength(2)
    expect(tree.children?.[0].pageNumber).toBe(3)
    expect(tree.children?.[0].children?.[1].pageNumber).toBe(5)

    const mermaid = mindMapToMermaid(tree)
    expect(mermaid).toContain('mindmap')
    expect(mermaid).toContain('root((Attention Is All You Need))')
    expect(mermaid).toContain('Multi-Head Attention p.5')
    expect(mermaid).not.toContain('(公式1)')
  })

  it('builds a deterministic fallback mind map when raw tree is missing', () => {
    const tree = normalizeMindMapTree(
      null,
      'Demo Paper',
      [{ title: '1. Intro', pageNumber: 1, level: 1, summary: 'Bg', keyPoints: ['Point A'] }],
      ['Contribution 1']
    )

    expect(tree.label).toBe('Demo Paper')
    expect(tree.children?.length).toBe(2)
    expect(tree.children?.[0].label).toBe('核心要点')
    expect(tree.children?.[1].label).toBe('1. Intro')
  })

  it('persists digest_json in SQLite and includes digest + mermaid mindmap in Obsidian export', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()

    const paper = db.createPaper({
      id: 'p-digest-1',
      title: 'Attention Is All You Need',
      sourceType: 'arxiv',
      sourceId: '1706.03762',
      filePath: path.join(root, 'source.pdf')
    })

    const digest = {
      tldr: '提出完全基于自注意力机制的 Transformer 架构，取代循环与卷积结构。',
      problem: 'RNN 序列计算难以并行，长距离依赖路径长。',
      method: '采用多头缩放点积注意力与位置编码。',
      keyContributions: ['提出多头自注意力机制', '实现高度并行训练'],
      experiments: ['WMT 2014 EN-DE 达到 28.4 BLEU'],
      limitations: ['自注意力复杂度随序列长度平方增长'],
      mindMap: normalizeMindMapTree(
        {
          label: 'Transformer',
          children: [{ label: '多头注意力', pageNumber: 4 }]
        },
        paper.title
      ),
      generatedAt: Date.now(),
      modelUsed: 'TestModel (test-v1)'
    }

    const updated = db.updatePaper(paper.id, { digest })
    expect(updated?.digest?.tldr).toBe(digest.tldr)
    expect(db.getPaper(paper.id)?.digest?.mindMap.children?.[0].pageNumber).toBe(4)

    const outDir = path.join(root, 'export')
    const exported = exportPaperToObsidianMarkdown({
      db,
      paperId: paper.id,
      scope: 'all',
      targetDirectory: outDir
    })
    const md = fs.readFileSync(exported.filePath!, 'utf8')
    expect(md).toContain('## 全文导读与核心要点')
    expect(md).toContain('提出多头自注意力机制')
    expect(md).toContain('```mermaid')
    expect(md).toContain('多头注意力 p.4')

    db.close()
  })
})
