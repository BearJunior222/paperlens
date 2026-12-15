import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { v4 as uuidv4 } from 'uuid'
import type {
  DiscoveryPaperItem,
  FolderImportMode,
  ImportIdentifierResult,
  LocalImportBatchResult,
  LocalPathsInspectResult,
  PaperLocationScope,
  PaperRecord,
  PaperSourceType
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import { fetchArxivWithRetry } from './arxiv-http'
import { parsePaperIdentifier } from './identifier-parser'
import { resolveOpenPdfFallback } from './paper-discovery'
import { trashFileSafely, trashFilesSafely, type SafeTrashItemResult } from './safe-trash'

export class DuplicatePaperError extends Error {
  readonly existingPaper: PaperRecord

  constructor(existingPaper: PaperRecord) {
    super(`文献「${existingPaper.title}」已在当前文件夹中，不允许重复导入`)
    this.name = 'DuplicatePaperError'
    this.existingPaper = existingPaper
  }
}

export function computePdfHash(bytes: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

export function computeFileSha256Async(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export function normalizeSourceId(sourceType: PaperSourceType, sourceId: string): string {
  const trimmed = sourceId.trim().toLowerCase()
  if (sourceType === 'arxiv') {
    return trimmed.replace(/v\d+$/i, '')
  }
  return trimmed
}

export interface CollectedPdfEntry {
  filePath: string
  relativeFolders: string[]
}

export interface CollectedPdfScan {
  entries: CollectedPdfEntry[]
  skippedNonPdfCount: number
  subfolderKeys: string[]
  hasSubfolders: boolean
}

function isIgnoredDirName(name: string): boolean {
  return name.startsWith('.') || name === '__MACOSX' || name === 'node_modules'
}

/**
 * Recursively collects only `.pdf` files from a mix of local file paths and directory paths.
 * Tracks relative subfolder segments so callers can either flatten or preserve hierarchy.
 */
export function collectPdfEntriesFromPaths(inputPaths: string[]): CollectedPdfScan {
  const entries: CollectedPdfEntry[] = []
  let skippedNonPdfCount = 0
  const subfolderKeySet = new Set<string>()
  const visitedDirs = new Set<string>()

  const validInputs: Array<{ targetPath: string; isDir: boolean }> = []
  for (const rawPath of inputPaths) {
    const targetPath = rawPath?.trim()
    if (!targetPath || !fs.existsSync(targetPath)) continue
    try {
      const stat = fs.statSync(targetPath)
      validInputs.push({ targetPath, isDir: stat.isDirectory() })
    } catch {
      // Ignore unreadable path
    }
  }

  const dirCount = validInputs.filter((v) => v.isDir).length

  const recordSubfolderKeys = (segments: string[]) => {
    for (let i = 1; i <= segments.length; i++) {
      subfolderKeySet.add(segments.slice(0, i).join('/'))
    }
  }

  const walkDir = (dirPath: string, currentSegments: string[]) => {
    let realPath = dirPath
    try {
      realPath = fs.realpathSync(dirPath)
    } catch {
      // Fall back to raw path
    }
    if (visitedDirs.has(realPath)) return
    visitedDirs.add(realPath)

    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

    for (const dirent of dirents) {
      const fullPath = path.join(dirPath, dirent.name)
      if (dirent.isDirectory()) {
        if (isIgnoredDirName(dirent.name)) continue
        walkDir(fullPath, [...currentSegments, dirent.name])
      } else if (dirent.isFile()) {
        if (dirent.name.toLowerCase().endsWith('.pdf')) {
          entries.push({ filePath: fullPath, relativeFolders: currentSegments })
          if (currentSegments.length > 0) {
            recordSubfolderKeys(currentSegments)
          }
        } else {
          skippedNonPdfCount++
        }
      } else if (dirent.isSymbolicLink()) {
        try {
          const stat = fs.statSync(fullPath)
          if (stat.isDirectory()) {
            if (!isIgnoredDirName(dirent.name)) {
              walkDir(fullPath, [...currentSegments, dirent.name])
            }
          } else if (stat.isFile()) {
            if (dirent.name.toLowerCase().endsWith('.pdf')) {
              entries.push({ filePath: fullPath, relativeFolders: currentSegments })
              if (currentSegments.length > 0) {
                recordSubfolderKeys(currentSegments)
              }
            } else {
              skippedNonPdfCount++
            }
          }
        } catch {
          // Broken symlink; ignore safely
        }
      }
    }
  }

  for (const item of validInputs) {
    if (item.isDir) {
      const baseSegments = dirCount > 1 ? [path.basename(item.targetPath)] : []
      walkDir(item.targetPath, baseSegments)
    } else if (item.targetPath.toLowerCase().endsWith('.pdf')) {
      entries.push({ filePath: item.targetPath, relativeFolders: [] })
    } else {
      skippedNonPdfCount++
    }
  }

  const subfolderKeys = Array.from(subfolderKeySet)
  return {
    entries,
    skippedNonPdfCount,
    subfolderKeys,
    hasSubfolders: subfolderKeys.length > 0
  }
}

export function inspectLocalPathsForImport(inputPaths: string[]): LocalPathsInspectResult {
  const scan = collectPdfEntriesFromPaths(inputPaths)
  return {
    paths: inputPaths,
    pdfCount: scan.entries.length,
    subfolderCount: scan.subfolderKeys.length,
    hasSubfolders: scan.hasSubfolders
  }
}

export class PaperImporter {
  private readonly db: PaperLensDatabase
  private readonly libraryRoot: string

  constructor(db: PaperLensDatabase, dataRoot: string) {
    this.db = db
    this.libraryRoot = path.join(dataRoot, 'library')
    fs.mkdirSync(this.libraryRoot, { recursive: true })
  }

  private resolveTargetLocation(
    projectId?: string | null,
    folderId?: string | null
  ): PaperLocationScope {
    return this.db.normalizePaperLocation(projectId, folderId)
  }

  /**
   * Location-scoped deduplication: allows importing the same PDF into different projects/folders,
   * while strictly blocking duplicates (by source ID, content hash, or normalized title) within the same folder.
   */
  private findDuplicatePaperInLocation(params: {
    location: PaperLocationScope
    contentHash?: string
    sourceType?: PaperSourceType
    sourceId?: string | null
    title?: string | null
  }): PaperRecord | null {
    const { location } = params

    if (params.sourceType && params.sourceType !== 'local' && params.sourceId) {
      const normalized = normalizeSourceId(params.sourceType, params.sourceId)
      const bySource = this.db.findPaperBySource(params.sourceType, normalized, location)
      if (bySource) return bySource
    }

    if (params.contentHash) {
      const byHash = this.db.findPaperByContentHash(params.contentHash, location)
      if (byHash) return byHash

      // Lazily backfill content_hash for legacy papers in the same target location
      const missing = this.db.listPapersMissingContentHash(location)
      for (const row of missing) {
        const resolvedPath = this.resolvePaperPdfPath(row.id, row.filePath)
        if (!resolvedPath) continue
        try {
          const existingHash = computePdfHash(fs.readFileSync(resolvedPath))
          this.db.setPaperContentHash(row.id, existingHash)
          if (existingHash === params.contentHash) {
            return this.db.getPaper(row.id)
          }
        } catch {
          // Ignore unreadable legacy file
        }
      }
    }

    if (params.title?.trim()) {
      const byTitle = this.db.findPaperByTitle(params.title, location)
      if (byTitle) return byTitle
    }

    return null
  }

  private persistPdfBytesAndCreatePaper(params: {
    pdfBytes: Buffer
    contentHash: string
    location: PaperLocationScope
    title: string
    authors?: string[]
    abstract?: string
    sourceType?: PaperSourceType
    sourceId?: string | null
    tags?: string[]
  }): PaperRecord {
    const id = uuidv4()
    const paperDir = path.join(this.libraryRoot, id)
    fs.mkdirSync(paperDir, { recursive: true })
    const destPath = path.join(paperDir, 'source.pdf')
    fs.writeFileSync(destPath, params.pdfBytes)

    return this.db.createPaper({
      id,
      projectId: params.location.projectId,
      folderId: params.location.folderId,
      title: params.title,
      authors: params.authors ?? [],
      abstract: params.abstract ?? '',
      sourceType: params.sourceType ?? 'local',
      sourceId: params.sourceId ?? null,
      contentHash: params.contentHash,
      filePath: destPath,
      tags: params.tags ?? []
    })
  }

  importLocalPdf(
    sourceFilePath: string,
    overrideMeta?: {
      projectId?: string | null
      folderId?: string | null
      title?: string
      authors?: string[]
      abstract?: string
      sourceType?: PaperSourceType
      sourceId?: string | null
      tags?: string[]
    }
  ): PaperRecord {
    if (!fs.existsSync(sourceFilePath)) {
      throw new Error(`找不到本地 PDF 文件：${sourceFilePath}`)
    }
    const location = this.resolveTargetLocation(overrideMeta?.projectId, overrideMeta?.folderId)
    const fallbackTitle = path.basename(sourceFilePath, path.extname(sourceFilePath))
    const resolvedTitle = overrideMeta?.title?.trim() || fallbackTitle
    const pdfBytes = fs.readFileSync(sourceFilePath)
    const contentHash = computePdfHash(pdfBytes)
    const duplicate = this.findDuplicatePaperInLocation({
      location,
      contentHash,
      sourceType: overrideMeta?.sourceType,
      sourceId: overrideMeta?.sourceId,
      title: resolvedTitle
    })
    if (duplicate) {
      throw new DuplicatePaperError(duplicate)
    }

    return this.persistPdfBytesAndCreatePaper({
      pdfBytes,
      contentHash,
      location,
      title: resolvedTitle,
      authors: overrideMeta?.authors,
      abstract: overrideMeta?.abstract,
      sourceType: overrideMeta?.sourceType,
      sourceId: overrideMeta?.sourceId,
      tags: overrideMeta?.tags
    })
  }

  /**
   * Non-blocking async variant of importLocalPdf for background translation queues,
   * using streaming SHA-256 and async copyFile so large PDFs never hitch the main thread.
   */
  async importLocalPdfAsync(
    sourceFilePath: string,
    overrideMeta?: {
      projectId?: string | null
      folderId?: string | null
      title?: string
      authors?: string[]
      abstract?: string
      sourceType?: PaperSourceType
      sourceId?: string | null
      tags?: string[]
    }
  ): Promise<PaperRecord> {
    const location = this.resolveTargetLocation(overrideMeta?.projectId, overrideMeta?.folderId)
    const fallbackTitle = path.basename(sourceFilePath, path.extname(sourceFilePath))
    const resolvedTitle = overrideMeta?.title?.trim() || fallbackTitle
    const contentHash = await computeFileSha256Async(sourceFilePath)
    const duplicate = this.findDuplicatePaperInLocation({
      location,
      contentHash,
      sourceType: overrideMeta?.sourceType,
      sourceId: overrideMeta?.sourceId,
      title: resolvedTitle
    })
    if (duplicate) {
      throw new DuplicatePaperError(duplicate)
    }

    const id = uuidv4()
    const paperDir = path.join(this.libraryRoot, id)
    await fs.promises.mkdir(paperDir, { recursive: true })
    const destPath = path.join(paperDir, 'source.pdf')
    await fs.promises.copyFile(sourceFilePath, destPath)

    return this.db.createPaper({
      id,
      projectId: location.projectId,
      folderId: location.folderId,
      title: resolvedTitle,
      authors: overrideMeta?.authors ?? [],
      abstract: overrideMeta?.abstract ?? '',
      sourceType: overrideMeta?.sourceType ?? 'local',
      sourceId: overrideMeta?.sourceId ?? null,
      contentHash,
      filePath: destPath,
      tags: overrideMeta?.tags ?? []
    })
  }

  importLocalPdfBuffer(
    fileName: string,
    buffer: Uint8Array,
    projectId?: string | null,
    folderId?: string | null
  ): PaperRecord {
    const location = this.resolveTargetLocation(projectId, folderId)
    const fallbackTitle = path.basename(fileName, path.extname(fileName))
    const pdfBytes = Buffer.from(buffer)
    const contentHash = computePdfHash(pdfBytes)
    const duplicate = this.findDuplicatePaperInLocation({
      location,
      contentHash,
      title: fallbackTitle
    })
    if (duplicate) {
      throw new DuplicatePaperError(duplicate)
    }

    return this.persistPdfBytesAndCreatePaper({
      pdfBytes,
      contentHash,
      location,
      title: fallbackTitle,
      sourceType: 'local'
    })
  }

  importLocalPaths(
    inputPaths: string[],
    options?: {
      projectId?: string | null
      folderId?: string | null
      mode?: FolderImportMode
    }
  ): LocalImportBatchResult {
    const projectId = options?.projectId ?? null
    const baseFolderId = projectId ? (options?.folderId ?? null) : null
    const mode: FolderImportMode =
      projectId && options?.mode === 'preserve-hierarchy' ? 'preserve-hierarchy' : 'flatten'

    const scan = collectPdfEntriesFromPaths(inputPaths)
    const imported: PaperRecord[] = []
    const duplicates: LocalImportBatchResult['duplicates'] = []
    let createdFoldersCount = 0

    // Cache existing project folders by (parentId + lowercase name) to avoid duplicate folder creation
    const folderLookup = new Map<string, string>()
    if (mode === 'preserve-hierarchy' && projectId) {
      for (const f of this.db.listProjectFolders(projectId)) {
        folderLookup.set(`${f.parentId ?? '__root__'}::${f.name.trim().toLowerCase()}`, f.id)
      }
    }

    const ensureFolderPath = (segments: string[]): string | null => {
      if (!projectId) return null
      let currentParentId = baseFolderId
      for (const rawSeg of segments) {
        const seg = rawSeg.trim()
        if (!seg) continue
        const key = `${currentParentId ?? '__root__'}::${seg.toLowerCase()}`
        const existingId = folderLookup.get(key)
        if (existingId) {
          currentParentId = existingId
        } else {
          const created = this.db.saveProjectFolder({
            projectId,
            parentId: currentParentId,
            name: seg
          })
          folderLookup.set(key, created.id)
          currentParentId = created.id
          createdFoldersCount++
        }
      }
      return currentParentId
    }

    for (const entry of scan.entries) {
      try {
        const targetFolderId =
          mode === 'preserve-hierarchy' && entry.relativeFolders.length > 0
            ? ensureFolderPath(entry.relativeFolders)
            : baseFolderId
        const paper = this.importLocalPdf(entry.filePath, {
          projectId,
          folderId: targetFolderId
        })
        imported.push(paper)
      } catch (err) {
        if (err instanceof DuplicatePaperError) {
          duplicates.push({
            fileName: path.basename(entry.filePath),
            existingTitle: err.existingPaper.title,
            existingPaperId: err.existingPaper.id
          })
        } else {
          throw err
        }
      }
    }

    return {
      imported,
      duplicates,
      scannedPdfCount: scan.entries.length,
      createdFoldersCount
    }
  }

  async importByIdentifier(
    rawInput: string,
    projectId?: string | null,
    folderId?: string | null
  ): Promise<ImportIdentifierResult> {
    const parsed = parsePaperIdentifier(rawInput)
    if (!parsed) {
      throw new Error('无法识别该输入，请粘贴有效的 arXiv 链接/ID（如 1706.03762）或 DOI（如 10.1038/...）')
    }

    if (parsed.kind === 'arxiv') {
      const paper = await this.importArxiv(parsed.id, projectId, folderId)
      return { paper }
    }

    return this.importDoi(parsed.doi, projectId, folderId)
  }

  async importFromDiscoveryItem(
    item: DiscoveryPaperItem,
    projectId?: string | null,
    folderId?: string | null
  ): Promise<ImportIdentifierResult> {
    if (item.arxivId) {
      const paper = await this.importArxiv(item.arxivId, projectId, folderId)
      return { paper }
    }

    const location = this.resolveTargetLocation(projectId, folderId)
    const existingPreCheck = this.findDuplicatePaperInLocation({
      location,
      sourceType: item.doi ? 'doi' : undefined,
      sourceId: item.doi ?? null,
      title: item.title
    })
    if (existingPreCheck) {
      throw new DuplicatePaperError(existingPreCheck)
    }

    const tryDownloadDirectPdf = async (
      pdfUrl: string,
      doiOverride: string | null
    ): Promise<PaperRecord | null> => {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 20000)
        let pdfRes: Response
        try {
          pdfRes = await fetch(pdfUrl, {
            headers: { 'User-Agent': 'PaperLens/0.2 (Academic Companion)' },
            signal: controller.signal
          })
        } finally {
          clearTimeout(timer)
        }

        if (pdfRes.ok) {
          const pdfBytes = Buffer.from(await pdfRes.arrayBuffer())
          if (
            pdfBytes.length > 1024 &&
            pdfBytes.subarray(0, 5).toString('ascii').startsWith('%PDF')
          ) {
            const contentHash = computePdfHash(pdfBytes)
            const existingByHash = this.findDuplicatePaperInLocation({
              location,
              contentHash,
              title: item.title
            })
            if (existingByHash) {
              throw new DuplicatePaperError(existingByHash)
            }

            return this.persistPdfBytesAndCreatePaper({
              pdfBytes,
              contentHash,
              location,
              title: item.title,
              authors: item.authors,
              abstract: item.abstract,
              sourceType: doiOverride ? 'doi' : 'local',
              sourceId: doiOverride,
              tags: item.venue ? [item.venue] : []
            })
          }
        }
      } catch (err) {
        if (err instanceof DuplicatePaperError) throw err
      }
      return null
    }

    if (item.pdfUrl) {
      const paper = await tryDownloadDirectPdf(item.pdfUrl, item.doi ?? null)
      if (paper) return { paper }
    }

    if (item.doi) {
      const doiRes = await this.importDoi(item.doi, projectId, folderId)
      if (doiRes.paper || doiRes.duplicate) return doiRes
    }

    // Silent OpenAlex + arXiv fallback when direct PDF/arXiv link is absent (e.g., Scholar Inbox items)
    const openAlexApiKey = this.db.getAppSettings().openAlexApiKey?.trim() || ''
    const fallback = await resolveOpenPdfFallback(item, openAlexApiKey).catch(() => null)
    if (fallback?.arxivId) {
      const paper = await this.importArxiv(fallback.arxivId, projectId, folderId)
      return { paper }
    }
    if (fallback?.pdfUrl) {
      const paper = await tryDownloadDirectPdf(fallback.pdfUrl, fallback.doi ?? item.doi ?? null)
      if (paper) return { paper }
    }

    return {
      requiresLocalPdf: true,
      message: '该文献暂无开放获取 PDF 直链，请点击「原文」下载后手动导入'
    }
  }

  private async importArxiv(
    arxivId: string,
    projectId?: string | null,
    folderId?: string | null
  ): Promise<PaperRecord> {
    const location = this.resolveTargetLocation(projectId, folderId)
    const existingBySource = this.findDuplicatePaperInLocation({
      location,
      sourceType: 'arxiv',
      sourceId: arxivId
    })
    if (existingBySource) {
      throw new DuplicatePaperError(existingBySource)
    }

    const apiUrl = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`
    const metaRes = await fetchArxivWithRetry(apiUrl)
    const xml = await metaRes.text()
    const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/)
    if (!entryMatch) {
      throw new Error(`未在 arXiv 找到编号为 ${arxivId} 的文献`)
    }
    const entry = entryMatch[1]
    const title = decodeXmlText(extractTag(entry, 'title') ?? `arXiv:${arxivId}`).replace(/\s+/g, ' ').trim()
    const abstract = decodeXmlText(extractTag(entry, 'summary') ?? '').replace(/\s+/g, ' ').trim()
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)].map(
      (m) => decodeXmlText(m[1]).trim()
    )

    const existingByTitle = this.findDuplicatePaperInLocation({ location, title })
    if (existingByTitle) {
      throw new DuplicatePaperError(existingByTitle)
    }

    const pdfUrl = `https://arxiv.org/pdf/${encodeURIComponent(arxivId)}.pdf`
    const pdfRes = await fetch(pdfUrl, {
      headers: { 'User-Agent': 'PaperLens/0.1 (Academic Companion)' }
    })
    if (!pdfRes.ok) {
      throw new Error(`arXiv PDF 下载失败 (${pdfRes.status})`)
    }
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer())
    if (pdfBytes.length < 1024 || !pdfBytes.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
      throw new Error('下载的内容不是有效的 PDF 文件，请检查网络或 arXiv 编号')
    }

    const contentHash = computePdfHash(pdfBytes)
    const existingByHash = this.findDuplicatePaperInLocation({ location, contentHash, title })
    if (existingByHash) {
      throw new DuplicatePaperError(existingByHash)
    }

    return this.persistPdfBytesAndCreatePaper({
      pdfBytes,
      contentHash,
      location,
      title,
      authors,
      abstract,
      sourceType: 'arxiv',
      sourceId: arxivId,
      tags: ['arXiv']
    })
  }

  private async importDoi(
    doi: string,
    projectId?: string | null,
    folderId?: string | null
  ): Promise<ImportIdentifierResult> {
    const location = this.resolveTargetLocation(projectId, folderId)
    const existingBySource = this.findDuplicatePaperInLocation({
      location,
      sourceType: 'doi',
      sourceId: doi
    })
    if (existingBySource) {
      throw new DuplicatePaperError(existingBySource)
    }

    const crossrefRes = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
      headers: { 'User-Agent': 'PaperLens/0.1 (mailto:paperlens@local.app)' }
    })
    if (!crossrefRes.ok) {
      throw new Error(`Crossref DOI 查询失败 (${crossrefRes.status})，请检查 DOI 是否正确`)
    }

    const crossrefJson = (await crossrefRes.json()) as {
      message?: {
        title?: string[]
        abstract?: string
        author?: Array<{ given?: string; family?: string }>
      }
    }
    const msg = crossrefJson.message ?? {}
    const title = (msg.title?.[0] ?? doi).replace(/\s+/g, ' ').trim()
    const abstract = (msg.abstract ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const authors = (msg.author ?? [])
      .map((a) => [a.given, a.family].filter(Boolean).join(' ').trim())
      .filter(Boolean)

    const existingByTitle = this.findDuplicatePaperInLocation({ location, title })
    if (existingByTitle) {
      throw new DuplicatePaperError(existingByTitle)
    }

    // Try Semantic Scholar open access PDF
    const openAccessPdfUrl = await this.findOpenAccessPdfByDoi(doi)
    if (openAccessPdfUrl) {
      try {
        const pdfRes = await fetch(openAccessPdfUrl, {
          headers: { 'User-Agent': 'PaperLens/0.1 (Academic Companion)' }
        })
        if (pdfRes.ok) {
          const pdfBytes = Buffer.from(await pdfRes.arrayBuffer())
          if (pdfBytes.length > 1024 && pdfBytes.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
            const contentHash = computePdfHash(pdfBytes)
            const existingByHash = this.findDuplicatePaperInLocation({ location, contentHash, title })
            if (existingByHash) {
              throw new DuplicatePaperError(existingByHash)
            }

            const paper = this.persistPdfBytesAndCreatePaper({
              pdfBytes,
              contentHash,
              location,
              title,
              authors,
              abstract,
              sourceType: 'doi',
              sourceId: doi,
              tags: ['DOI']
            })
            return { paper }
          }
        }
      } catch (err) {
        if (err instanceof DuplicatePaperError) throw err
        // Fall through to local PDF attachment prompt
      }
    }

    return {
      requiresLocalPdf: true,
      pendingMetadata: {
        title,
        authors,
        abstract,
        sourceType: 'doi',
        sourceId: doi
      },
      message: '已成功获取该 DOI 的论文元数据，但该文献暂无可直接下载的开放获取 PDF，请选择本地 PDF 文件完成关联。'
    }
  }

  private async findOpenAccessPdfByDoi(doi: string): Promise<string | null> {
    try {
      const s2Res = await fetch(
        `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=openAccessPdf`,
        { headers: { 'User-Agent': 'PaperLens/0.1' } }
      )
      if (s2Res.ok) {
        const s2Json = (await s2Res.json()) as { openAccessPdf?: { url?: string } }
        if (s2Json.openAccessPdf?.url) {
          return s2Json.openAccessPdf.url
        }
      }
    } catch {
      // Ignore and try Unpaywall
    }

    try {
      const upwRes = await fetch(
        `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=paperlens@example.com`
      )
      if (upwRes.ok) {
        const upwJson = (await upwRes.json()) as {
          best_oa_location?: { url_for_pdf?: string }
        }
        if (upwJson.best_oa_location?.url_for_pdf) {
          return upwJson.best_oa_location.url_for_pdf
        }
      }
    } catch {
      // Ignore
    }

    return null
  }

  saveSnipImage(paperId: string, dataUrl: string): string {
    const snipsDir = path.join(this.libraryRoot, paperId, 'snips')
    fs.mkdirSync(snipsDir, { recursive: true })
    const mimeMatch = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,/)
    const mimeSubtype = mimeMatch?.[1]?.toLowerCase() ?? 'png'
    const ext =
      mimeSubtype === 'jpeg' || mimeSubtype === 'jpg'
        ? '.jpg'
        : mimeSubtype === 'webp'
          ? '.webp'
          : '.png'
    const base64 = dataUrl.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '')
    const fileName = `${uuidv4()}${ext}`
    const filePath = path.join(snipsDir, fileName)
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'))
    // Store portable relative path so moving the entire install directory never breaks snips
    return `snips/${fileName}`
  }

  resolveSnipImagePath(imagePath: string | null, paperId?: string): string | null {
    if (!imagePath) return null
    if (path.isAbsolute(imagePath) && fs.existsSync(imagePath)) {
      return imagePath
    }
    if (paperId) {
      const normalizedRel = imagePath.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!path.isAbsolute(imagePath)) {
        const directRel = path.join(this.libraryRoot, paperId, normalizedRel)
        if (fs.existsSync(directRel)) return directRel
      }
      const byBaseName = path.join(this.libraryRoot, paperId, 'snips', path.posix.basename(normalizedRel))
      if (fs.existsSync(byBaseName)) return byBaseName
    }
    return fs.existsSync(imagePath) ? imagePath : null
  }

  resolvePaperPdfPath(paperId: string, storedPath: string): string | null {
    if (storedPath && fs.existsSync(storedPath)) return storedPath
    const fallback = path.join(this.libraryRoot, paperId, 'source.pdf')
    return fs.existsSync(fallback) ? fallback : null
  }

  readImageAsDataUrl(imagePath: string | null, paperId?: string): string | null {
    const resolved = this.resolveSnipImagePath(imagePath, paperId)
    if (!resolved) return null
    const ext = path.extname(resolved).toLowerCase()
    // Normalize legacy .jpg/.webp snips to PNG when Electron's nativeImage is available,
    // because some OpenAI-compatible vision gateways fail with HTTP 500 on non-PNG data URLs.
    if (ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const electron = require('electron') as typeof import('electron')
        const img = electron?.nativeImage?.createFromPath(resolved)
        if (img && !img.isEmpty()) {
          return `data:image/png;base64,${img.toPNG().toString('base64')}`
        }
      } catch {
        // Outside Electron runtime (e.g. Vitest), fall back to reading raw bytes
      }
    }
    const buf = fs.readFileSync(resolved)
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/png'
    return `data:${mime};base64,${buf.toString('base64')}`
  }

  deletePaperFiles(paperId: string): void {
    const paperDir = path.join(this.libraryRoot, paperId)
    if (fs.existsSync(paperDir)) {
      fs.rmSync(paperDir, { recursive: true, force: true })
    }
  }

  async trashPaperFiles(
    paperId: string,
    paperTitle: string,
    storedFilePath: string,
    trashFn?: (fullPath: string) => Promise<void>
  ): Promise<{ ok: boolean; trashedPdf: boolean; error?: string }> {
    const paperDir = path.resolve(this.libraryRoot, paperId)
    const resolvedPdf = this.resolvePaperPdfPath(paperId, storedFilePath)
    let trashedPdf = false

    if (resolvedPdf && fs.existsSync(resolvedPdf)) {
      const absPdf = path.resolve(resolvedPdf)
      const rel = path.relative(paperDir, absPdf)
      const isInsidePaperDir = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))

      if (isInsidePaperDir) {
        const cleanedTitle = (paperTitle || '')
          .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
          .replace(/\.+$/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 100)
        const baseName = cleanedTitle || 'paper'
        const targetFileName = baseName.toLowerCase().endsWith('.pdf')
          ? baseName
          : `${baseName}.pdf`
        const targetPdfPath = path.join(paperDir, targetFileName)

        let pathToTrash = absPdf
        let didRename = false
        if (
          absPdf.toLowerCase() !== path.resolve(targetPdfPath).toLowerCase() &&
          !fs.existsSync(targetPdfPath)
        ) {
          try {
            fs.renameSync(absPdf, targetPdfPath)
            pathToTrash = targetPdfPath
            didRename = true
          } catch {
            // If rename fails (e.g. long path), trash the original path directly
            pathToTrash = absPdf
            didRename = false
          }
        }

        const doTrash = trashFn ?? ((fullPath: string) => trashFileSafely(fullPath))

        try {
          await doTrash(pathToTrash)
          trashedPdf = true
        } catch (err) {
          if (didRename && fs.existsSync(pathToTrash) && !fs.existsSync(absPdf)) {
            try {
              fs.renameSync(pathToTrash, absPdf)
            } catch {
              // ignore rollback rename error
            }
          }
          return {
            ok: false,
            trashedPdf: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      }
    }

    this.deletePaperFiles(paperId)
    return { ok: true, trashedPdf }
  }

  async trashPapersBatchFiles(
    items: Array<{ paperId: string; paperTitle: string; storedFilePath: string }>,
    batchTrashFn?: (paths: string[]) => Promise<SafeTrashItemResult[]>
  ): Promise<Map<string, { ok: boolean; trashedPdf: boolean; error?: string }>> {
    const outcomes = new Map<string, { ok: boolean; trashedPdf: boolean; error?: string }>()
    interface PreparedTrashItem {
      paperId: string
      absPdf: string
      pathToTrash: string
      didRename: boolean
    }
    const prepared: PreparedTrashItem[] = []
    const noPdfIds: string[] = []

    for (const item of items) {
      const paperDir = path.resolve(this.libraryRoot, item.paperId)
      const resolvedPdf = this.resolvePaperPdfPath(item.paperId, item.storedFilePath)
      if (!resolvedPdf || !fs.existsSync(resolvedPdf)) {
        noPdfIds.push(item.paperId)
        continue
      }
      const absPdf = path.resolve(resolvedPdf)
      const rel = path.relative(paperDir, absPdf)
      const isInsidePaperDir = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
      if (!isInsidePaperDir) {
        noPdfIds.push(item.paperId)
        continue
      }

      const cleanedTitle = (item.paperTitle || '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
        .replace(/\.+$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100)
      const baseName = cleanedTitle || 'paper'
      const targetFileName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`
      const targetPdfPath = path.join(paperDir, targetFileName)

      let pathToTrash = absPdf
      let didRename = false
      if (
        absPdf.toLowerCase() !== path.resolve(targetPdfPath).toLowerCase() &&
        !fs.existsSync(targetPdfPath)
      ) {
        try {
          fs.renameSync(absPdf, targetPdfPath)
          pathToTrash = targetPdfPath
          didRename = true
        } catch {
          pathToTrash = absPdf
          didRename = false
        }
      }

      prepared.push({ paperId: item.paperId, absPdf, pathToTrash, didRename })
    }

    for (const id of noPdfIds) {
      this.deletePaperFiles(id)
      outcomes.set(id, { ok: true, trashedPdf: false })
    }

    if (prepared.length > 0) {
      const doBatchTrash = batchTrashFn ?? ((paths: string[]) => trashFilesSafely(paths))
      let trashResults: SafeTrashItemResult[] = []
      try {
        trashResults = await doBatchTrash(prepared.map((p) => p.pathToTrash))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        trashResults = prepared.map((p) => ({ path: p.pathToTrash, ok: false, error: msg }))
      }
      const resultByPath = new Map(trashResults.map((r) => [r.path, r]))

      for (const entry of prepared) {
        const res = resultByPath.get(entry.pathToTrash)
        if (res?.ok) {
          this.deletePaperFiles(entry.paperId)
          outcomes.set(entry.paperId, { ok: true, trashedPdf: true })
        } else {
          if (entry.didRename && fs.existsSync(entry.pathToTrash) && !fs.existsSync(entry.absPdf)) {
            try {
              fs.renameSync(entry.pathToTrash, entry.absPdf)
            } catch {
              // ignore rollback rename error
            }
          }
          outcomes.set(entry.paperId, {
            ok: false,
            trashedPdf: false,
            error: res?.error ?? '移入系统回收站失败'
          })
        }
      }
    }

    return outcomes
  }
}

function extractTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return m ? m[1] : null
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}
