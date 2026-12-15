import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { PaperImporter } from '../src/main/services/paper-importer'
import {
  copyLocalPaperPdfToPath,
  copyLocalPapersPdfToDir,
  downloadRemotePdfToPath,
  resolveUniqueTargetPath,
  sanitizePdfFileName
} from '../src/main/services/pdf-export'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakePdfBytes(tag: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% ${tag}\n${'a'.repeat(1300)}\n%%EOF`)
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('pdf-export service', () => {
  it('sanitizes unsafe filenames and guarantees .pdf extension', () => {
    expect(sanitizePdfFileName('Attention: Is All / You * Need?')).toBe(
      'Attention Is All You Need.pdf'
    )
    expect(sanitizePdfFileName('AlreadyNamed.PDF')).toBe('AlreadyNamed.pdf')
    expect(sanitizePdfFileName('   ...   ', 'fallback')).toBe('fallback.pdf')
  })

  it('resolves unique target paths without overwriting existing files', () => {
    const dir = makeTempDir('paperlens-uniq-')
    fs.writeFileSync(path.join(dir, 'Paper.pdf'), 'v0')
    fs.writeFileSync(path.join(dir, 'Paper (1).pdf'), 'v1')

    const next = resolveUniqueTargetPath(dir, 'Paper.pdf')
    expect(path.basename(next)).toBe('Paper (2).pdf')
  })

  it('exports single and batch library papers to user-chosen local paths safely', async () => {
    const dataRoot = makeTempDir('paperlens-exp-data-')
    const outDir = makeTempDir('paperlens-exp-out-')
    const db = new PaperLensDatabase(path.join(dataRoot, 'test.db'))
    await db.init()
    const importer = new PaperImporter(db, dataRoot)

    const projB = db.saveProject({ name: 'Project B', color: '#007AFF' })
    const p1 = importer.importLocalPdfBuffer('Attention.pdf', makeFakePdfBytes('p1'))
    const p2 = importer.importLocalPdfBuffer('Attention.pdf', makeFakePdfBytes('p2'), projB.id, null)

    // Single export
    const singleDest = path.join(outDir, 'custom', 'MyAttention.pdf')
    copyLocalPaperPdfToPath(importer, db, p1.id, singleDest)
    expect(fs.existsSync(singleDest)).toBe(true)

    // Batch export two papers with identical title -> auto-suffixed without overwriting
    const batchDir = path.join(outDir, 'batch')
    const { savedFiles, missingCount } = copyLocalPapersPdfToDir(
      importer,
      db,
      [p1.id, p2.id],
      batchDir
    )
    expect(missingCount).toBe(0)
    expect(savedFiles).toHaveLength(2)
    expect(savedFiles.map((f) => path.basename(f)).sort()).toEqual([
      'Attention (1).pdf',
      'Attention.pdf'
    ])

    db.close()
  })

  it('downloads remote PDF and validates %PDF header before saving', async () => {
    const outDir = makeTempDir('paperlens-remote-pdf-')
    const dest = path.join(outDir, 'remote.pdf')

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(makeFakePdfBytes('remote-ok'), { status: 200 })
    )

    await downloadRemotePdfToPath(
      { title: 'Remote Paper', pdfUrl: 'https://example.org/paper.pdf', arxivId: null },
      dest
    )
    expect(fs.existsSync(dest)).toBe(true)
    expect(fs.readFileSync(dest).subarray(0, 5).toString('ascii')).toBe('%PDF-')
  })
})
