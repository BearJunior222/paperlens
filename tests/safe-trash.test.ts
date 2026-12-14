import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import { PaperImporter } from '../src/main/services/paper-importer'
import { trashFilesSafely } from '../src/main/services/safe-trash'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'safe-trash-test-tmp')

afterEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

describe('safe-trash process-isolated Recycle Bin service', () => {
  it('reconciles moved files and retries untouched items when a third-party Shell Hook crashes the child process mid-batch', async () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const f1 = path.join(tmpDir, 'paper-1.pdf')
    const f2 = path.join(tmpDir, 'paper-2.pdf')
    const f3 = path.join(tmpDir, 'paper-3.pdf')
    fs.writeFileSync(f1, 'pdf1')
    fs.writeFileSync(f2, 'pdf2')
    fs.writeFileSync(f3, 'pdf3')

    let invocation = 0
    const results = await trashFilesSafely([f1, f2, f3], {
      platform: 'win32',
      windowsRunner: async (batch) => {
        invocation += 1
        if (invocation === 1) {
          // Simulate winhook64.dll crashing with 0xc0000005 right after f1 was moved to Recycle Bin
          fs.unlinkSync(batch[0])
          return { exitCode: -1073741819, stdout: '', stderr: '', timedOut: false }
        }
        // Second isolated helper cleanly finishes remaining items
        for (const p of batch) {
          if (fs.existsSync(p)) fs.unlinkSync(p)
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify(batch.map((p) => ({ path: p, ok: true, error: '' }))),
          stderr: '',
          timedOut: false
        }
      }
    })

    expect(invocation).toBe(2)
    expect(results.every((r) => r.ok)).toBe(true)
    expect(fs.existsSync(f1)).toBe(false)
    expect(fs.existsSync(f2)).toBe(false)
    expect(fs.existsSync(f3)).toBe(false)
  })

  it('rolls back renamed source.pdf for failed items while deleting succeeded items in batch paper removal', async () => {
    fs.mkdirSync(tmpDir, { recursive: true })
    const db = new PaperLensDatabase(path.join(tmpDir, 'paperlens.db'))
    await db.init()
    const importer = new PaperImporter(db, tmpDir)

    const pOk = db.createPaper({ title: 'Good Paper', sourceType: 'local', filePath: '' })
    const pFail = db.createPaper({ title: 'Locked Paper', sourceType: 'local', filePath: '' })

    const okDir = path.join(tmpDir, 'library', pOk.id)
    const failDir = path.join(tmpDir, 'library', pFail.id)
    fs.mkdirSync(okDir, { recursive: true })
    fs.mkdirSync(failDir, { recursive: true })
    fs.writeFileSync(path.join(okDir, 'source.pdf'), 'ok-bytes')
    fs.writeFileSync(path.join(failDir, 'source.pdf'), 'keep-bytes')

    const outcomes = await importer.trashPapersBatchFiles(
      [
        { paperId: pOk.id, paperTitle: pOk.title, storedFilePath: '' },
        { paperId: pFail.id, paperTitle: pFail.title, storedFilePath: '' }
      ],
      async (paths) =>
        trashFilesSafely(paths, {
          platform: 'win32',
          windowsRunner: async (batch) => {
            // Only remove Good Paper; leave Locked Paper on disk with error
            const res = batch.map((p) => {
              if (p.includes('Good Paper')) {
                fs.unlinkSync(p)
                return { path: p, ok: true, error: '' }
              }
              return { path: p, ok: false, error: 'Simulated Recycle Bin failure' }
            })
            return { exitCode: 0, stdout: JSON.stringify(res), stderr: '', timedOut: false }
          }
        })
    )

    expect(outcomes.get(pOk.id)).toEqual({ ok: true, trashedPdf: true })
    expect(fs.existsSync(okDir)).toBe(false)

    const failOutcome = outcomes.get(pFail.id)
    expect(failOutcome?.ok).toBe(false)
    expect(failOutcome?.error).toContain('Simulated Recycle Bin failure')
    // Rollback restored original source.pdf intact
    expect(fs.existsSync(path.join(failDir, 'source.pdf'))).toBe(true)
    expect(fs.readFileSync(path.join(failDir, 'source.pdf'), 'utf8')).toBe('keep-bytes')

    db.close()
  })
})
