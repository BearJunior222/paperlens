import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperLensDatabase } from '../src/main/db/database'
import {
  executeStorageCleanup,
  scanStorageCleanup
} from '../src/main/services/storage-cleaner'

const tempDirs: string[] = []

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Safe Storage & Cache Cleanup Engine', () => {
  it('enforces strict allowlist, preserves live PDFs/referenced snips/Local Storage/latest backup, and applies tiered defaults', async () => {
    const dataRoot = makeTempRoot('paperlens-storage-')
    const db = new PaperLensDatabase(path.join(dataRoot, 'paperlens.db'))
    await db.init()

    const livePaper = db.createPaper({
      title: 'Attention Is All You Need',
      sourceType: 'local',
      filePath: 'source.pdf'
    })
    const liveThread = db.createThread({
      paperId: livePaper.id,
      pageNumber: 1,
      selectionType: 'region',
      selectedText: '',
      imagePath: 'snips/used.png',
      rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
      contentKind: 'figure',
      depthMode: 'technical'
    })
    db.createThreadAttachment({
      threadId: liveThread.id,
      paperId: livePaper.id,
      pageNumber: 2,
      selectionType: 'region',
      selectedText: '',
      imagePath: 'snips/attached.png',
      rects: [{ x: 0.2, y: 0.2, w: 0.2, h: 0.2 }]
    })

    // Populate live paper folder + referenced snips + 1 unreferenced orphan snip
    const liveSnipsDir = path.join(dataRoot, 'library', livePaper.id, 'snips')
    fs.mkdirSync(liveSnipsDir, { recursive: true })
    const livePdfPath = path.join(dataRoot, 'library', livePaper.id, 'source.pdf')
    const usedSnipPath = path.join(liveSnipsDir, 'used.png')
    const attachedSnipPath = path.join(liveSnipsDir, 'attached.png')
    const orphanSnipPath = path.join(liveSnipsDir, 'orphan.png')
    fs.writeFileSync(livePdfPath, Buffer.alloc(4096, 1))
    fs.writeFileSync(usedSnipPath, Buffer.alloc(512, 2))
    fs.writeFileSync(attachedSnipPath, Buffer.alloc(512, 3))
    fs.writeFileSync(orphanSnipPath, Buffer.alloc(1024, 4))

    // Populate 1 orphaned paper folder (not in DB)
    const orphanDir = path.join(dataRoot, 'library', 'deleted-paper-id')
    fs.mkdirSync(orphanDir, { recursive: true })
    fs.writeFileSync(path.join(orphanDir, 'source.pdf'), Buffer.alloc(2048, 5))

    // Populate runtime cache + protected Local Storage + extensions
    const cacheDir = path.join(dataRoot, 'session', 'Cache')
    const localStorageDir = path.join(dataRoot, 'session', 'Local Storage')
    const extDir = path.join(dataRoot, 'extensions', 'chat-outline')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.mkdirSync(localStorageDir, { recursive: true })
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'entry_01'), Buffer.alloc(3000, 6))
    fs.writeFileSync(path.join(localStorageDir, 'prefs.ldb'), Buffer.alloc(1000, 7))
    fs.writeFileSync(path.join(extDir, 'manifest.json'), '{}')

    // Populate temp workspace
    const tmpBabel = path.join(dataRoot, 'tmp-babeldoc', 'job-1')
    fs.mkdirSync(tmpBabel, { recursive: true })
    fs.writeFileSync(path.join(tmpBabel, 'temp.pdf'), Buffer.alloc(1500, 8))

    // Populate 3 migration backups (oldest, middle, newest -> newest MUST be preserved)
    const backupsDir = path.join(dataRoot, 'backups')
    fs.mkdirSync(backupsDir, { recursive: true })
    const b1 = path.join(backupsDir, 'paperlens-v1.db')
    const b2 = path.join(backupsDir, 'paperlens-v2.db')
    const b3 = path.join(backupsDir, 'paperlens-v3.db')
    fs.writeFileSync(b1, Buffer.alloc(1024, 9))
    fs.writeFileSync(b2, Buffer.alloc(1024, 10))
    fs.writeFileSync(b3, Buffer.alloc(1024, 11))
    fs.utimesSync(b1, new Date(1000), new Date(1000))
    fs.utimesSync(b2, new Date(2000), new Date(2000))
    fs.utimesSync(b3, new Date(3000), new Date(3000))

    const report = scanStorageCleanup({ db, dataRoot })

    const byId = new Map(report.categories.map((c) => [c.id, c]))
    expect(byId.get('runtime-cache')?.defaultSelected).toBe(true)
    expect(byId.get('temp-workspace')?.defaultSelected).toBe(true)
    // Sensitive categories strictly default UNCHECKED and use Recycle Bin
    expect(byId.get('orphaned-library')?.defaultSelected).toBe(false)
    expect(byId.get('orphaned-library')?.deletionMode).toBe('trash')
    expect(byId.get('old-backups')?.defaultSelected).toBe(false)
    expect(byId.get('old-backups')?.deletionMode).toBe('trash')

    // Protected paths must NEVER appear in any category item list
    const allScannedPaths = report.categories.flatMap((c) => c.items.map((it) => it.path))
    expect(allScannedPaths).not.toContain(livePdfPath)
    expect(allScannedPaths).not.toContain(usedSnipPath)
    expect(allScannedPaths).not.toContain(attachedSnipPath)
    expect(allScannedPaths).not.toContain(b3)
    expect(allScannedPaths.some((p) => p.includes('Local Storage'))).toBe(false)
    expect(allScannedPaths.some((p) => p.includes('extensions'))).toBe(false)

    // Expected redundant targets are detected accurately
    const orphanPaths = byId.get('orphaned-library')!.items.map((i) => i.path)
    expect(orphanPaths).toContain(orphanDir)
    expect(orphanPaths).toContain(orphanSnipPath)
    expect(orphanPaths).toHaveLength(2)

    const oldBackupPaths = byId.get('old-backups')!.items.map((i) => i.path)
    expect(oldBackupPaths).toContain(b1)
    expect(oldBackupPaths).toContain(b2)
    expect(oldBackupPaths).not.toContain(b3)

    // Execute cleanup on ALL categories and assert Recycle Bin usage & protected survival
    const trashed: string[] = []
    const trashItem = vi.fn(async (p: string) => {
      trashed.push(p)
      fs.rmSync(p, { recursive: true, force: true })
    })
    const clearSessionCache = vi.fn(async () => {})

    const res = await executeStorageCleanup({
      db,
      dataRoot,
      input: {
        categoryIds: ['runtime-cache', 'temp-workspace', 'orphaned-library', 'old-backups']
      },
      trashItem,
      clearSessionCache
    })

    expect(clearSessionCache).toHaveBeenCalledTimes(1)
    expect(res.trashedCount).toBe(4) // orphanDir + orphanSnip + b1 + b2
    expect(trashed).toContain(orphanDir)
    expect(trashed).toContain(orphanSnipPath)
    expect(trashed).toContain(b1)
    expect(trashed).toContain(b2)
    expect(res.freedBytes).toBeGreaterThan(0)

    // Verify all protected files remain 100% intact
    expect(fs.existsSync(livePdfPath)).toBe(true)
    expect(fs.existsSync(usedSnipPath)).toBe(true)
    expect(fs.existsSync(attachedSnipPath)).toBe(true)
    expect(fs.existsSync(b3)).toBe(true)
    expect(fs.existsSync(path.join(localStorageDir, 'prefs.ldb'))).toBe(true)
    expect(fs.existsSync(path.join(extDir, 'manifest.json'))).toBe(true)

    db.close()
  })

  it('locks temp-workspace when BabelDOC or Python is busy and never falls back to permanent delete when trashItem fails', async () => {
    const dataRoot = makeTempRoot('paperlens-storage-lock-')
    const db = new PaperLensDatabase(path.join(dataRoot, 'paperlens.db'))
    await db.init()

    const tmpFile = path.join(dataRoot, 'tmp-babeldoc', 'active.pdf')
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true })
    fs.writeFileSync(tmpFile, Buffer.alloc(1024, 1))

    const orphanDir = path.join(dataRoot, 'library', 'ghost-id')
    fs.mkdirSync(orphanDir, { recursive: true })
    fs.writeFileSync(path.join(orphanDir, 'source.pdf'), Buffer.alloc(1024, 2))

    const report = scanStorageCleanup({
      db,
      dataRoot,
      isBabelDocBusy: () => true
    })
    const tempCat = report.categories.find((c) => c.id === 'temp-workspace')!
    expect(tempCat.lockedReason).toContain('BabelDOC')
    expect(tempCat.defaultSelected).toBe(false)

    // Failing trashItem must NOT fall back to fs.rmSync
    const failingTrash = vi.fn(async () => {
      throw new Error('Recycle Bin unavailable')
    })

    const res = await executeStorageCleanup({
      db,
      dataRoot,
      input: { categoryIds: ['temp-workspace', 'orphaned-library'] },
      isBabelDocBusy: () => true,
      trashItem: failingTrash
    })

    expect(res.skippedLocked.length).toBe(1)
    expect(res.errors.length).toBe(1)
    expect(fs.existsSync(tmpFile)).toBe(true)
    expect(fs.existsSync(orphanDir)).toBe(true)

    db.close()
  })

  it('compacts SQLite freelist pages via VACUUM without losing any remaining records', async () => {
    const dataRoot = makeTempRoot('paperlens-storage-vac-')
    const db = new PaperLensDatabase(path.join(dataRoot, 'paperlens.db'))
    await db.init()

    const keptPaper = db.createPaper({
      title: 'Kept Paper',
      sourceType: 'local',
      filePath: 'source.pdf'
    })
    const bigPayload = 'x'.repeat(50_000)
    const tempIds: string[] = []
    for (let i = 0; i < 6; i++) {
      const p = db.createPaper({
        title: `Temp Paper ${i}`,
        abstract: bigPayload,
        sourceType: 'local',
        filePath: 'source.pdf'
      })
      tempIds.push(p.id)
    }
    for (const id of tempIds) {
      db.deletePaper(id)
    }

    const reclaimable = db.getDatabaseReclaimableBytes()
    expect(reclaimable).toBeGreaterThan(0)

    const res = await executeStorageCleanup({
      db,
      dataRoot,
      input: { categoryIds: ['sqlite-vacuum'] },
      trashItem: async () => {}
    })
    expect(res.vacuumFreedBytes).toBeGreaterThan(0)
    expect(db.getDatabaseReclaimableBytes()).toBe(0)
    expect(db.getPaper(keptPaper.id)?.title).toBe('Kept Paper')

    // Verify compact discovery-cache reporting and optional cleanup
    db.upsertCachedDiscoveryTranslations([
      { key: 'arxiv:1706.03762', titleZh: '注意力就是你所需要的一切', abstractZh: '测试摘要' }
    ])
    const cacheScan = scanStorageCleanup({ db, dataRoot })
    const cacheCat = cacheScan.categories.find((c) => c.id === 'discovery-cache')!
    expect(cacheCat.defaultSelected).toBe(false)
    expect(cacheCat.totalBytes).toBeGreaterThan(0)
    const cacheClean = await executeStorageCleanup({
      db,
      dataRoot,
      input: { categoryIds: ['discovery-cache'] },
      trashItem: async () => {}
    })
    expect(cacheClean.freedBytes).toBeGreaterThan(0)
    expect(db.getDiscoveryCacheStats().totalBytes).toBe(0)

    db.close()
  })
})
