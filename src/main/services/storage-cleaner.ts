import fs from 'fs'
import path from 'path'
import type {
  StorageCleanupCategoryId,
  StorageCleanupCategoryReport,
  StorageCleanupExecuteInput,
  StorageCleanupExecuteResult,
  StorageCleanupItemDetail,
  StorageScanReport
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'

const RUNTIME_CACHE_RELATIVE_DIRS = [
  path.join('session', 'Cache'),
  path.join('session', 'Code Cache'),
  path.join('session', 'GPUCache'),
  path.join('session', 'DawnGraphiteCache'),
  path.join('session', 'DawnWebGPUCache'),
  path.join('session', 'blob_storage'),
  path.join('session', 'Shared Dictionary'),
  'crashes',
  'logs'
] as const

const TEMP_WORKSPACE_RELATIVE_DIRS = ['tmp-babeldoc', 'sandbox'] as const

export interface StorageScanParams {
  db: PaperLensDatabase
  dataRoot: string
  isBabelDocBusy?: () => boolean
  isPythonBusy?: () => boolean
}

export interface StorageCleanupParams extends StorageScanParams {
  input: StorageCleanupExecuteInput
  trashItem: (fullPath: string) => Promise<void>
  clearSessionCache?: () => Promise<void>
}

export function isPathStrictlyInsideRoot(targetPath: string, dataRoot: string): boolean {
  const resolvedRoot = path.resolve(dataRoot)
  const resolvedTarget = path.resolve(targetPath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false
  }
  // Reject symlinks that could escape dataRoot
  try {
    const stat = fs.lstatSync(resolvedTarget)
    if (stat.isSymbolicLink()) return false
  } catch {
    return false
  }
  return true
}

function measurePathSize(targetPath: string): { sizeBytes: number; fileCount: number } {
  if (!fs.existsSync(targetPath)) return { sizeBytes: 0, fileCount: 0 }
  try {
    const stat = fs.lstatSync(targetPath)
    if (stat.isSymbolicLink()) return { sizeBytes: 0, fileCount: 0 }
    if (stat.isFile()) return { sizeBytes: stat.size, fileCount: 1 }
    if (!stat.isDirectory()) return { sizeBytes: 0, fileCount: 0 }

    let total = 0
    let count = 0
    const entries = fs.readdirSync(targetPath, { withFileTypes: true })
    for (const entry of entries) {
      const child = path.join(targetPath, entry.name)
      const sub = measurePathSize(child)
      total += sub.sizeBytes
      count += sub.fileCount
    }
    return { sizeBytes: total, fileCount: count }
  } catch {
    return { sizeBytes: 0, fileCount: 0 }
  }
}

function toRelDisplay(dataRoot: string, fullPath: string): string {
  return path.relative(path.resolve(dataRoot), path.resolve(fullPath)).replace(/\\/g, '/')
}

function collectDirectoryChildrenDetails(
  dirPath: string,
  dataRoot: string
): StorageCleanupItemDetail[] {
  if (!fs.existsSync(dirPath)) return []
  const items: StorageCleanupItemDetail[] = []
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name)
      if (!isPathStrictlyInsideRoot(fullPath, dataRoot)) continue
      const { sizeBytes } = measurePathSize(fullPath)
      items.push({
        path: fullPath,
        relativePath: toRelDisplay(dataRoot, fullPath),
        sizeBytes,
        kind: entry.isDirectory() ? 'dir' : 'file'
      })
    }
  } catch {
    // Ignore unreadable folder
  }
  return items
}

export function scanStorageCleanup(params: StorageScanParams): StorageScanReport {
  const { db, dataRoot, isBabelDocBusy, isPythonBusy } = params
  const resolvedRoot = path.resolve(dataRoot)

  // 1. Runtime & Chromium cache + crash dumps (strictly allowlisted subdirs)
  const runtimeItems: StorageCleanupItemDetail[] = []
  for (const relDir of RUNTIME_CACHE_RELATIVE_DIRS) {
    const dirPath = path.join(resolvedRoot, relDir)
    if (!fs.existsSync(dirPath)) continue
    const { sizeBytes, fileCount } = measurePathSize(dirPath)
    if (sizeBytes > 0 || fileCount > 0) {
      runtimeItems.push({
        path: dirPath,
        relativePath: toRelDisplay(resolvedRoot, dirPath),
        sizeBytes,
        kind: 'dir'
      })
    }
  }
  const runtimeBytes = runtimeItems.reduce((sum, it) => sum + it.sizeBytes, 0)
  const runtimeCategory: StorageCleanupCategoryReport = {
    id: 'runtime-cache',
    title: '浏览器与渲染缓存',
    description: 'Chromium 网页/着色器/代码缓存与崩溃转储，清理后按需自动重建，不影响登录或设置。',
    riskLevel: 'safe',
    defaultSelected: runtimeBytes > 0,
    deletionMode: 'direct',
    itemCount: runtimeItems.length,
    totalBytes: runtimeBytes,
    items: runtimeItems
  }

  // 2. Temporary workspace (tmp-babeldoc & sandbox) — locked when active jobs are running
  const babelBusy = Boolean(isBabelDocBusy?.())
  const pyBusy = Boolean(isPythonBusy?.())
  const lockedReasons: string[] = []
  if (babelBusy) lockedReasons.push('BabelDOC 正在翻译中')
  if (pyBusy) lockedReasons.push('本地 Python 验算运行中')
  const tempLockedReason =
    lockedReasons.length > 0 ? `${lockedReasons.join('、')}，已自动锁定跳过` : undefined

  const tempItems: StorageCleanupItemDetail[] = []
  for (const relDir of TEMP_WORKSPACE_RELATIVE_DIRS) {
    const dirPath = path.join(resolvedRoot, relDir)
    tempItems.push(...collectDirectoryChildrenDetails(dirPath, resolvedRoot))
  }
  const tempBytes = tempItems.reduce((sum, it) => sum + it.sizeBytes, 0)
  const tempCategory: StorageCleanupCategoryReport = {
    id: 'temp-workspace',
    title: '翻译与沙箱临时残留',
    description: 'BabelDOC 翻译临时工作区（tmp-babeldoc）与本地 Python 沙箱残留（sandbox）。',
    riskLevel: 'safe',
    defaultSelected: !tempLockedReason && tempItems.length > 0,
    deletionMode: 'direct',
    lockedReason: tempLockedReason,
    itemCount: tempItems.length,
    totalBytes: tempBytes,
    items: tempItems
  }

  // 3. SQLite VACUUM (lossless compaction only — never deletes any row)
  const vacuumBytes = db.getDatabaseReclaimableBytes()
  const vacuumItems: StorageCleanupItemDetail[] =
    vacuumBytes > 0
      ? [
          {
            path: path.join(resolvedRoot, 'paperlens.db'),
            relativePath: 'paperlens.db (空闲碎片页)',
            sizeBytes: vacuumBytes,
            kind: 'database'
          }
        ]
      : []
  const vacuumCategory: StorageCleanupCategoryReport = {
    id: 'sqlite-vacuum',
    title: '数据库碎片压缩 (VACUUM)',
    description: '回收删除文献或对话后在 paperlens.db 中留下的内部空闲页，仅压缩体积、不删除任何数据。',
    riskLevel: 'safe',
    defaultSelected: vacuumBytes > 0,
    deletionMode: 'vacuum',
    itemCount: vacuumItems.length,
    totalBytes: vacuumBytes,
    items: vacuumItems
  }

  // 4. Orphaned library folders & unreferenced snips (default UNCHECKED, sent to Recycle Bin)
  const orphanItems: StorageCleanupItemDetail[] = []
  const libraryDir = path.join(resolvedRoot, 'library')
  if (fs.existsSync(libraryDir)) {
    const validPaperIds = db.listAllPaperIds()
    const referencedImages = db.listReferencedImagePaths()
    try {
      const entries = fs.readdirSync(libraryDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const paperDir = path.join(libraryDir, entry.name)
        if (!isPathStrictlyInsideRoot(paperDir, resolvedRoot)) continue

        if (!validPaperIds.has(entry.name)) {
          const { sizeBytes } = measurePathSize(paperDir)
          orphanItems.push({
            path: paperDir,
            relativePath: toRelDisplay(resolvedRoot, paperDir),
            sizeBytes,
            kind: 'dir'
          })
          continue
        }

        // Valid paper: NEVER touch source.pdf; only check unreferenced files inside snips/
        const snipsDir = path.join(paperDir, 'snips')
        if (!fs.existsSync(snipsDir)) continue
        const snipEntries = fs.readdirSync(snipsDir, { withFileTypes: true })
        for (const snip of snipEntries) {
          if (!snip.isFile()) continue
          const snipFullPath = path.join(snipsDir, snip.name)
          if (!isPathStrictlyInsideRoot(snipFullPath, resolvedRoot)) continue
          const normalizedFull = snipFullPath.replace(/\\/g, '/')
          const relFromPaper = `snips/${snip.name}`
          const scopedRel = `${entry.name}/snips/${snip.name}`
          const isReferenced =
            referencedImages.has(scopedRel) ||
            referencedImages.has(relFromPaper) ||
            referencedImages.has(normalizedFull)
          if (!isReferenced) {
            const { sizeBytes } = measurePathSize(snipFullPath)
            orphanItems.push({
              path: snipFullPath,
              relativePath: toRelDisplay(resolvedRoot, snipFullPath),
              sizeBytes,
              kind: 'file'
            })
          }
        }
      }
    } catch {
      // Ignore unreadable library dir
    }
  }
  const orphanBytes = orphanItems.reduce((sum, it) => sum + it.sizeBytes, 0)
  const orphanCategory: StorageCleanupCategoryReport = {
    id: 'orphaned-library',
    title: '孤立文献目录与未引用截图',
    description: '与数据库逐条核对后已无任何记录引用的残留目录或截图；清理时移入系统回收站，可随时还原。',
    riskLevel: 'review',
    defaultSelected: false,
    deletionMode: 'trash',
    itemCount: orphanItems.length,
    totalBytes: orphanBytes,
    items: orphanItems
  }

  // 5. Old migration backups — strictly keep the newest 1 backup forever; default UNCHECKED, Recycle Bin
  const oldBackupItems: StorageCleanupItemDetail[] = []
  const backupsDir = path.join(resolvedRoot, 'backups')
  if (fs.existsSync(backupsDir)) {
    try {
      const backupEntries = fs
        .readdirSync(backupsDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => {
          const fullPath = path.join(backupsDir, e.name)
          const stat = fs.statSync(fullPath)
          return { fullPath, mtimeMs: stat.mtimeMs, sizeBytes: stat.size }
        })
        .filter((b) => isPathStrictlyInsideRoot(b.fullPath, resolvedRoot))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)

      // Strictly preserve backupEntries[0] (latest backup)
      for (const old of backupEntries.slice(1)) {
        oldBackupItems.push({
          path: old.fullPath,
          relativePath: toRelDisplay(resolvedRoot, old.fullPath),
          sizeBytes: old.sizeBytes,
          kind: 'file'
        })
      }
    } catch {
      // Ignore unreadable backups dir
    }
  }
  const oldBackupBytes = oldBackupItems.reduce((sum, it) => sum + it.sizeBytes, 0)
  const oldBackupsCategory: StorageCleanupCategoryReport = {
    id: 'old-backups',
    title: '旧版历史迁移备份',
    description: '自动保留最新 1 份数据库备份，仅清理更早的升级备份；清理时移入系统回收站，可随时还原。',
    riskLevel: 'review',
    defaultSelected: false,
    deletionMode: 'trash',
    itemCount: oldBackupItems.length,
    totalBytes: oldBackupBytes,
    items: oldBackupItems
  }

  // 6. Compact related-papers & shared discovery-translation cache (default UNCHECKED, tiny bounded footprint)
  const cacheStats = db.getDiscoveryCacheStats()
  const discoveryCacheItems: StorageCleanupItemDetail[] = []
  if (cacheStats.relatedCount > 0 || cacheStats.translationCount > 0 || cacheStats.totalBytes > 0) {
    discoveryCacheItems.push({
      path: path.join(resolvedRoot, 'paperlens.db#discovery-cache'),
      relativePath: `相关论文图谱 ${cacheStats.relatedCount} 篇 · 共享译文 ${cacheStats.translationCount} 条`,
      sizeBytes: cacheStats.totalBytes,
      kind: 'database'
    })
  }
  const discoveryCacheCategory: StorageCleanupCategoryReport = {
    id: 'discovery-cache',
    title: '相关论文与译文轻量缓存',
    description:
      '关闭弹窗或重启后保留相关论文与已译中文（LRU 限容上限 < 280 KB）；清空后下次打开将重新联网获取。',
    riskLevel: 'review',
    defaultSelected: false,
    deletionMode: 'cache',
    itemCount: cacheStats.relatedCount + cacheStats.translationCount,
    totalBytes: cacheStats.totalBytes,
    items: discoveryCacheItems
  }

  const categories: StorageCleanupCategoryReport[] = [
    runtimeCategory,
    tempCategory,
    vacuumCategory,
    orphanCategory,
    oldBackupsCategory,
    discoveryCacheCategory
  ]

  const totalReclaimableBytes = categories.reduce((sum, c) => sum + c.totalBytes, 0)

  return {
    scannedAt: Date.now(),
    dataRoot: resolvedRoot,
    totalReclaimableBytes,
    categories
  }
}

function removeDirectoryContentsSafely(dirPath: string, dataRoot: string): {
  freedBytes: number
  removedCount: number
} {
  if (!fs.existsSync(dirPath) || !isPathStrictlyInsideRoot(dirPath, dataRoot)) {
    return { freedBytes: 0, removedCount: 0 }
  }
  const before = measurePathSize(dirPath).sizeBytes
  let removedCount = 0
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const child = path.join(dirPath, entry.name)
      if (!isPathStrictlyInsideRoot(child, dataRoot)) continue
      try {
        fs.rmSync(child, { recursive: true, force: true })
        removedCount++
      } catch {
        // Gently skip files currently held open by Chromium cache
      }
    }
  } catch {
    // Ignore
  }
  const after = measurePathSize(dirPath).sizeBytes
  return {
    freedBytes: Math.max(0, before - after),
    removedCount
  }
}

export async function executeStorageCleanup(
  params: StorageCleanupParams
): Promise<StorageCleanupExecuteResult> {
  const { db, dataRoot, input, trashItem, clearSessionCache, isBabelDocBusy, isPythonBusy } = params
  const selectedIds = new Set<StorageCleanupCategoryId>(input.categoryIds ?? [])
  if (selectedIds.size === 0) {
    return {
      freedBytes: 0,
      removedCount: 0,
      trashedCount: 0,
      vacuumFreedBytes: 0,
      skippedLocked: [],
      errors: []
    }
  }

  // Always perform a fresh real-time scan immediately before cleanup to prevent stale-state deletion
  const freshReport = scanStorageCleanup({ db, dataRoot, isBabelDocBusy, isPythonBusy })

  let freedBytes = 0
  let removedCount = 0
  let trashedCount = 0
  let vacuumFreedBytes = 0
  const skippedLocked: string[] = []
  const errors: string[] = []

  for (const cat of freshReport.categories) {
    if (!selectedIds.has(cat.id)) continue

    if (cat.lockedReason) {
      skippedLocked.push(`${cat.title}（${cat.lockedReason}）`)
      continue
    }

    if (cat.deletionMode === 'vacuum') {
      try {
        const vac = db.vacuumDatabase()
        vacuumFreedBytes += vac.freedBytes
        freedBytes += vac.freedBytes
      } catch (err) {
        errors.push(
          `数据库压缩失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
      continue
    }

    if (cat.deletionMode === 'cache') {
      try {
        const cleared = db.clearDiscoveryCaches()
        freedBytes += cleared
        if (cleared > 0) removedCount++
      } catch (err) {
        errors.push(
          `清理轻量缓存失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
      continue
    }

    if (cat.deletionMode === 'direct') {
      if (cat.id === 'runtime-cache' && clearSessionCache) {
        try {
          await clearSessionCache()
        } catch {
          // Best-effort clearCache before filesystem cleanup
        }
      }
      for (const item of cat.items) {
        if (!isPathStrictlyInsideRoot(item.path, dataRoot)) continue
        if (cat.id === 'runtime-cache' && item.kind === 'dir') {
          const res = removeDirectoryContentsSafely(item.path, dataRoot)
          freedBytes += res.freedBytes
          removedCount += res.removedCount
        } else {
          const before = measurePathSize(item.path).sizeBytes
          try {
            fs.rmSync(item.path, { recursive: true, force: true })
            freedBytes += before
            removedCount++
          } catch (err) {
            errors.push(
              `跳过占用项 ${item.relativePath}：${err instanceof Error ? err.message : String(err)}`
            )
          }
        }
      }
      continue
    }

    if (cat.deletionMode === 'trash') {
      for (const item of cat.items) {
        if (!isPathStrictlyInsideRoot(item.path, dataRoot)) continue
        if (!fs.existsSync(item.path)) continue
        const before = measurePathSize(item.path).sizeBytes
        try {
          // Strictly use OS Recycle Bin — NEVER fall back to permanent deletion
          await trashItem(item.path)
          freedBytes += before
          trashedCount++
        } catch (err) {
          errors.push(
            `移入回收站失败（已保留原文件）${item.relativePath}：${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }
    }
  }

  return {
    freedBytes,
    removedCount,
    trashedCount,
    vacuumFreedBytes,
    skippedLocked,
    errors
  }
}
