import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { DuplicatePaperError, PaperImporter } from '../src/main/services/paper-importer'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperlens-dedup-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('PaperImporter deduplication', () => {
  it('blocks duplicate local PDF imports by content hash even when renamed, and allows distinct PDFs with same name', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    const pdfA1 = path.join(root, 'attention.pdf')
    const pdfA2 = path.join(root, 'renamed-copy.pdf')
    const pdfB = path.join(root, 'sub', 'attention.pdf')
    fs.mkdirSync(path.dirname(pdfB), { recursive: true })

    const bytesA = Buffer.from('%PDF-1.4\nAttention Is All You Need\n' + 'A'.repeat(2048))
    const bytesB = Buffer.from('%PDF-1.4\nDifferent Paper Content\n' + 'B'.repeat(2048))
    fs.writeFileSync(pdfA1, bytesA)
    fs.writeFileSync(pdfA2, bytesA)
    fs.writeFileSync(pdfB, bytesB)

    const first = importer.importLocalPdf(pdfA1)
    expect(db.listPapers()).toHaveLength(1)

    // Same bytes, different filename -> blocked
    expect(() => importer.importLocalPdf(pdfA2)).toThrowError(DuplicatePaperError)
    // Same bytes via drag-and-drop buffer -> blocked
    expect(() => importer.importLocalPdfBuffer('dragged.pdf', new Uint8Array(bytesA))).toThrowError(
      DuplicatePaperError
    )
    expect(db.listPapers()).toHaveLength(1)

    // Different bytes, same filename -> allowed
    const second = importer.importLocalPdf(pdfB)
    expect(second.id).not.toBe(first.id)
    expect(db.listPapers()).toHaveLength(2)

    db.close()
  })

  it('lazily backfills content_hash for legacy papers without hash and blocks re-importing them', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    const legacyBytes = Buffer.from('%PDF-1.4\nLegacy Paper\n' + 'L'.repeat(2048))
    const legacyDir = path.join(root, 'library', 'legacy-1')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyFile = path.join(legacyDir, 'source.pdf')
    fs.writeFileSync(legacyFile, legacyBytes)

    // Simulate a legacy DB record with NULL content_hash
    db.createPaper({
      id: 'legacy-1',
      title: 'Legacy Transformer Paper',
      sourceType: 'local',
      filePath: legacyFile
    })
    expect(db.listPapersMissingContentHash()).toHaveLength(1)

    // Attempt to re-import identical bytes -> must block and backfill hash
    let caught: unknown = null
    try {
      importer.importLocalPdfBuffer('copy.pdf', new Uint8Array(legacyBytes))
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(DuplicatePaperError)
    expect((caught as DuplicatePaperError).existingPaper.id).toBe('legacy-1')
    expect(db.listPapersMissingContentHash()).toHaveLength(0)
    expect(db.listPapers()).toHaveLength(1)

    db.close()
  })

  it('blocks duplicate arXiv (ignoring version suffix) and DOI (case-insensitive) before fetching network', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    db.createPaper({
      id: 'arxiv-1',
      title: 'Attention Is All You Need',
      sourceType: 'arxiv',
      sourceId: '1706.03762v5',
      filePath: path.join(root, 'library', 'arxiv-1', 'source.pdf')
    })

    db.createPaper({
      id: 'doi-1',
      title: 'Deep Residual Learning',
      sourceType: 'doi',
      sourceId: '10.1109/CVPR.2016.90',
      filePath: path.join(root, 'library', 'doi-1', 'source.pdf')
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await expect(importer.importByIdentifier('1706.03762')).rejects.toBeInstanceOf(
      DuplicatePaperError
    )
    await expect(
      importer.importByIdentifier('https://arxiv.org/abs/1706.03762v7')
    ).rejects.toBeInstanceOf(DuplicatePaperError)
    await expect(importer.importByIdentifier('10.1109/cvpr.2016.90')).rejects.toBeInstanceOf(
      DuplicatePaperError
    )

    // Network must never be hit when duplicate source identifier is already in DB
    expect(fetchSpy).not.toHaveBeenCalled()

    db.close()
  })
})
