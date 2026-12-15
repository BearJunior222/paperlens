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

describe('PaperImporter location-scoped deduplication & move/folder rules', () => {
  it('blocks same-folder duplicates by content hash or title, while allowing cross-project & cross-folder imports', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    const projA = db.saveProject({ name: 'Project A', color: '#007AFF' })
    const projB = db.saveProject({ name: 'Project B', color: '#34C759' })
    const folderA1 = db.saveProjectFolder({ projectId: projA.id, name: 'Sub1' })
    const folderA2 = db.saveProjectFolder({ projectId: projA.id, name: 'Sub2' })

    const pdfA1 = path.join(root, 'attention.pdf')
    const pdfA2 = path.join(root, 'renamed-copy.pdf')
    const pdfSameNameDiffBytes = path.join(root, 'sub', 'attention.pdf')
    const pdfOther = path.join(root, 'resnet.pdf')
    fs.mkdirSync(path.dirname(pdfSameNameDiffBytes), { recursive: true })

    const bytesA = Buffer.from('%PDF-1.4\nAttention Is All You Need\n' + 'A'.repeat(2048))
    const bytesB = Buffer.from('%PDF-1.4\nDifferent Paper Content\n' + 'B'.repeat(2048))
    fs.writeFileSync(pdfA1, bytesA)
    fs.writeFileSync(pdfA2, bytesA)
    fs.writeFileSync(pdfSameNameDiffBytes, bytesB)
    fs.writeFileSync(pdfOther, bytesB)

    // 1. Import into Unassigned (null, null)
    const first = importer.importLocalPdf(pdfA1)
    expect(db.listPapers()).toHaveLength(1)

    // Same folder + same bytes (different filename) -> blocked
    expect(() => importer.importLocalPdf(pdfA2)).toThrowError(DuplicatePaperError)
    // Same folder + same bytes via drag-and-drop buffer -> blocked
    expect(() => importer.importLocalPdfBuffer('dragged.pdf', new Uint8Array(bytesA))).toThrowError(
      DuplicatePaperError
    )
    // Same folder + same title (different bytes) -> blocked (重名也算相同)
    expect(() => importer.importLocalPdf(pdfSameNameDiffBytes)).toThrowError(DuplicatePaperError)
    expect(db.listPapers()).toHaveLength(1)

    // Same folder + distinct bytes & distinct title -> allowed
    const other = importer.importLocalPdf(pdfOther)
    expect(other.id).not.toBe(first.id)
    expect(db.listPapers()).toHaveLength(2)

    // 2. Same PDF imported into Project A root, Project A / Sub1, Project A / Sub2, Project B root -> ALL allowed!
    const inProjA = importer.importLocalPdf(pdfA1, { projectId: projA.id, folderId: null })
    const inA1 = importer.importLocalPdf(pdfA1, { projectId: projA.id, folderId: folderA1.id })
    const inA2 = importer.importLocalPdf(pdfA1, { projectId: projA.id, folderId: folderA2.id })
    const inProjB = importer.importLocalPdf(pdfA1, { projectId: projB.id, folderId: null })

    expect(new Set([first.id, inProjA.id, inA1.id, inA2.id, inProjB.id]).size).toBe(5)
    expect(fs.existsSync(inProjA.filePath)).toBe(true)
    expect(fs.existsSync(inA1.filePath)).toBe(true)
    expect(inProjA.filePath).not.toBe(inA1.filePath)

    // Re-importing into Project A / Sub1 -> blocked!
    expect(() =>
      importer.importLocalPdf(pdfA2, { projectId: projA.id, folderId: folderA1.id })
    ).toThrowError(DuplicatePaperError)

    // 3. Moving papers into a folder that already has same hash or title skips duplicates & moves non-conflicts
    const moveRes = db.movePapersLocation([inA1.id, other.id], projA.id, folderA2.id)
    expect(moveRes.moved.map((p) => p.id)).toEqual([other.id])
    expect(moveRes.skippedDuplicates).toHaveLength(1)
    expect(moveRes.skippedDuplicates[0].id).toBe(inA1.id)
    expect(db.getPaper(inA1.id)?.folderId).toBe(folderA1.id)
    expect(db.getPaper(other.id)?.folderId).toBe(folderA2.id)

    // Moving already-in-target paper counts as skippedSameLocation without error
    const sameLocRes = db.movePapersLocation([other.id], projA.id, folderA2.id)
    expect(sameLocRes.moved).toHaveLength(0)
    expect(sameLocRes.skippedSameLocation).toBe(1)
    expect(sameLocRes.skippedDuplicates).toHaveLength(0)

    // 4. Deleting Sub1 promotes inA1 to Project A root (which already has 'attention') -> preserves notes & renames to 'attention (1)'
    db.deleteProjectFolder(folderA1.id)
    const promoted = db.getPaper(inA1.id)!
    expect(promoted.projectId).toBe(projA.id)
    expect(promoted.folderId).toBeNull()
    expect(promoted.title).toBe('attention (1)')

    // Deleting Sub2 promotes inA2 to Project A root (now has 'attention' & 'attention (1)') -> renames to 'attention (2)'
    db.deleteProjectFolder(folderA2.id)
    const promoted2 = db.getPaper(inA2.id)!
    expect(promoted2.folderId).toBeNull()
    expect(promoted2.title).toBe('attention (2)')

    db.close()
  })

  it('lazily backfills content_hash for legacy papers within the same folder and blocks re-importing them there', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    const legacyBytes = Buffer.from('%PDF-1.4\nLegacy Paper\n' + 'L'.repeat(2048))
    const legacyDir = path.join(root, 'library', 'legacy-1')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyFile = path.join(legacyDir, 'source.pdf')
    fs.writeFileSync(legacyFile, legacyBytes)

    // Simulate a legacy DB record with NULL content_hash in Unassigned
    db.createPaper({
      id: 'legacy-1',
      title: 'Legacy Transformer Paper',
      sourceType: 'local',
      filePath: legacyFile
    })
    expect(db.listPapersMissingContentHash()).toHaveLength(1)

    // Attempt to re-import identical bytes into Unassigned -> must block and backfill hash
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

    // Same bytes into a different project -> allowed!
    const proj = db.saveProject({ name: 'New Project', color: '#FF9500' })
    const importedInProj = importer.importLocalPdfBuffer(
      'copy.pdf',
      new Uint8Array(legacyBytes),
      proj.id,
      null
    )
    expect(importedInProj.projectId).toBe(proj.id)
    expect(db.listPapers()).toHaveLength(2)

    db.close()
  })

  it('blocks duplicate arXiv/DOI in the same folder before network fetch, while allowing other folders', async () => {
    const root = makeTempDir()
    const db = new PaperLensDatabase(path.join(root, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, root)

    const projA = db.saveProject({ name: 'Proj A', color: '#007AFF' })

    db.createPaper({
      id: 'arxiv-1',
      projectId: projA.id,
      folderId: null,
      title: 'Attention Is All You Need',
      sourceType: 'arxiv',
      sourceId: '1706.03762v5',
      filePath: path.join(root, 'library', 'arxiv-1', 'source.pdf')
    })

    db.createPaper({
      id: 'doi-1',
      projectId: projA.id,
      folderId: null,
      title: 'Deep Residual Learning',
      sourceType: 'doi',
      sourceId: '10.1109/CVPR.2016.90',
      filePath: path.join(root, 'library', 'doi-1', 'source.pdf')
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    await expect(
      importer.importByIdentifier('1706.03762', projA.id, null)
    ).rejects.toBeInstanceOf(DuplicatePaperError)
    await expect(
      importer.importByIdentifier('https://arxiv.org/abs/1706.03762v7', projA.id, null)
    ).rejects.toBeInstanceOf(DuplicatePaperError)
    await expect(
      importer.importByIdentifier('10.1109/cvpr.2016.90', projA.id, null)
    ).rejects.toBeInstanceOf(DuplicatePaperError)

    // Network must never be hit when duplicate source identifier is already in the target folder
    expect(fetchSpy).not.toHaveBeenCalled()

    db.close()
  })
})
