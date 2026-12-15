import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  PaperImporter,
  collectPdfEntriesFromPaths,
  inspectLocalPathsForImport
} from '../src/main/services/paper-importer'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakePdf(filePath: string, tag: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, Buffer.from(`%PDF-1.4\n% ${tag}\n${'x'.repeat(1200)}\n%%EOF`))
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('folder & mixed-path PDF import', () => {
  it('recursively collects only PDFs, skips hidden/non-PDF files, and reports subfolder metrics', () => {
    const srcRoot = makeTempDir('paperlens-scan-')
    writeFakePdf(path.join(srcRoot, 'root-paper.pdf'), 'root')
    fs.writeFileSync(path.join(srcRoot, 'notes.txt'), 'ignore me')
    fs.writeFileSync(path.join(srcRoot, 'cover.png'), 'ignore me')
    writeFakePdf(path.join(srcRoot, 'Attention', 'flash.PDF'), 'flash')
    writeFakePdf(path.join(srcRoot, 'Attention', 'KV_Cache', 'kivi.pdf'), 'kivi')
    writeFakePdf(path.join(srcRoot, '.git', 'hidden.pdf'), 'hidden')
    writeFakePdf(path.join(srcRoot, '__MACOSX', 'junk.pdf'), 'junk')

    const scan = collectPdfEntriesFromPaths([srcRoot])
    expect(scan.entries).toHaveLength(3)
    expect(scan.skippedNonPdfCount).toBe(2)
    expect(scan.hasSubfolders).toBe(true)
    expect(scan.subfolderKeys).toEqual(['Attention', 'Attention/KV_Cache'])

    const inspected = inspectLocalPathsForImport([srcRoot])
    expect(inspected.pdfCount).toBe(3)
    expect(inspected.subfolderCount).toBe(2)
    expect(inspected.hasSubfolders).toBe(true)
  })

  it('imports a folder in flatten mode without creating project subfolders and deduplicates', async () => {
    const dataRoot = makeTempDir('paperlens-data-flat-')
    const srcRoot = makeTempDir('paperlens-src-flat-')
    writeFakePdf(path.join(srcRoot, 'a.pdf'), 'unique-a')
    writeFakePdf(path.join(srcRoot, 'SubDir', 'b.pdf'), 'unique-b')
    writeFakePdf(path.join(srcRoot, 'SubDir', 'b-copy.pdf'), 'unique-b') // duplicate bytes of b.pdf
    fs.writeFileSync(path.join(srcRoot, 'SubDir', 'readme.md'), 'non pdf')

    const db = new PaperLensDatabase(path.join(dataRoot, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, dataRoot)
    const proj = db.saveProject({ name: 'LLM', color: '#007AFF' })

    const res = importer.importLocalPaths([srcRoot], {
      projectId: proj.id,
      folderId: null,
      mode: 'flatten'
    })

    expect(res.scannedPdfCount).toBe(3)
    expect(res.imported).toHaveLength(2)
    expect(res.duplicates).toHaveLength(1)
    expect(res.createdFoldersCount).toBe(0)
    expect(db.listProjectFolders(proj.id)).toHaveLength(0)
    expect(res.imported.every((p) => p.projectId === proj.id && p.folderId === null)).toBe(true)
    db.close()
  })

  it('imports a folder in preserve-hierarchy mode creating nested project folders and reusing existing ones', async () => {
    const dataRoot = makeTempDir('paperlens-data-hier-')
    const srcRoot = makeTempDir('paperlens-src-hier-')
    writeFakePdf(path.join(srcRoot, 'root.pdf'), 'root-doc')
    writeFakePdf(path.join(srcRoot, 'Attention', 'flash.pdf'), 'flash-doc')
    writeFakePdf(path.join(srcRoot, 'Attention', 'KV_Cache', 'kivi.pdf'), 'kivi-doc')

    const db = new PaperLensDatabase(path.join(dataRoot, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, dataRoot)
    const proj = db.saveProject({ name: 'Long Context', color: '#34C759' })
    const existingAttn = db.saveProjectFolder({ projectId: proj.id, name: 'Attention' })

    const res = importer.importLocalPaths([srcRoot], {
      projectId: proj.id,
      folderId: null,
      mode: 'preserve-hierarchy'
    })

    expect(res.imported).toHaveLength(3)
    expect(res.createdFoldersCount).toBe(1) // Reused existing 'Attention', created only 'KV_Cache'

    const folders = db.listProjectFolders(proj.id)
    expect(folders).toHaveLength(2)
    const kvFolder = folders.find((f) => f.name === 'KV_Cache')!
    expect(kvFolder.parentId).toBe(existingAttn.id)

    const byTitle = new Map(res.imported.map((p) => [p.title, p]))
    expect(byTitle.get('root')?.folderId).toBeNull()
    expect(byTitle.get('flash')?.folderId).toBe(existingAttn.id)
    expect(byTitle.get('kivi')?.folderId).toBe(kvFolder.id)

    db.close()
  })

  it('allows importing identical PDFs into separate subfolders in preserve-hierarchy mode while blocking same-subfolder duplicates', async () => {
    const dataRoot = makeTempDir('paperlens-data-cross-')
    const srcRoot = makeTempDir('paperlens-src-cross-')
    writeFakePdf(path.join(srcRoot, 'DirA', 'shared.pdf'), 'identical-pdf-content')
    writeFakePdf(path.join(srcRoot, 'DirA', 'shared-copy.pdf'), 'identical-pdf-content')
    writeFakePdf(path.join(srcRoot, 'DirB', 'shared.pdf'), 'identical-pdf-content')

    const db = new PaperLensDatabase(path.join(dataRoot, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, dataRoot)
    const proj = db.saveProject({ name: 'Cross Folder', color: '#007AFF' })

    const res = importer.importLocalPaths([srcRoot], {
      projectId: proj.id,
      folderId: null,
      mode: 'preserve-hierarchy'
    })

    expect(res.scannedPdfCount).toBe(3)
    expect(res.imported).toHaveLength(2) // DirA/shared.pdf + DirB/shared.pdf
    expect(res.duplicates).toHaveLength(1) // DirA/shared-copy.pdf blocked in DirA
    db.close()
  })
})
