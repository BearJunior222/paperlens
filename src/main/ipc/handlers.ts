import fs from 'fs'
import path from 'path'
import { dialog, ipcMain, session, shell, type BrowserWindow } from 'electron'
import type {
  AddAttachmentInput,
  AppSettings,
  BabelDocPluginConfig,
  BreakdownThread,
  BuildChatOutlineInput,
  CreateThreadInput,
  DiscoveryPaperItem,
  DiscoverySearchInput,
  DiscoveryTranslateConfig,
  DiscoveryTranslateInputItem,
  ExportMarkdownInput,
  FolderImportMode,
  NotationItem,
  OutlineNode,
  PaperPageBlock,
  PaperSourceType,
  SaveModelProfileInput,
  SaveProjectFolderInput,
  SaveProjectInput,
  SectionSummary,
  SendFollowUpInput,
  StartBreakdownInput,
  StorageCleanupExecuteInput,
  ThreadAttachment
} from '@shared/types'
import type { PaperLensDatabase } from '../db/database'
import {
  DuplicatePaperError,
  inspectLocalPathsForImport,
  type PaperImporter
} from '../services/paper-importer'
import type { BreakdownOrchestrator } from '../services/breakdown-orchestrator'
import { fetchAvailableModelIds, testModelProfileConnection } from '../services/llm-client'
import { analyzePaperStructureLight, generatePaperDigest } from '../services/structure-analyzer'
import {
  findRelatedPapersForLocalPaper,
  searchAcademicPapers
} from '../services/paper-discovery'
import {
  checkPythonEnvironment,
  hasActivePythonProcesses,
  runLocalPythonCode
} from '../services/python-runner'
import { exportPaperToObsidianMarkdown } from '../services/markdown-exporter'
import {
  copyLocalPaperPdfToPath,
  copyLocalPapersPdfToDir,
  downloadRemotePdfToPath,
  sanitizePdfFileName
} from '../services/pdf-export'
import { ensureExtensionsDir, scanExtensions } from '../services/extension-scanner'
import {
  buildChatOutlineForThread,
  cleanupChatOutlineCacheForMessages
} from '../services/chat-outline-runner'
import {
  BabelDocTranslationQueue,
  checkBabelDocRuntime,
  readLocalBabelDocDefaults
} from '../services/babeldoc-runner'
import {
  getCachedDiscoveryTranslationsForUi,
  translateDiscoveryPapers
} from '../services/discovery-translator'
import { executeStorageCleanup, scanStorageCleanup } from '../services/storage-cleaner'

export function registerIpcHandlers(params: {
  getWindow: () => BrowserWindow | null
  db: PaperLensDatabase
  importer: PaperImporter
  orchestrator: BreakdownOrchestrator
  dataRoot: string
  extensionsDir: string
}): { cleanup: () => void } {
  const { getWindow, db, importer, orchestrator, dataRoot, extensionsDir } = params

  const babeldocQueue = new BabelDocTranslationQueue({
    db,
    importer,
    dataRoot,
    onProgress: (event) => {
      const win = getWindow()
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        try {
          win.webContents.send('babeldoc:progress', event)
        } catch {
          // Ignore send error if window is closing
        }
      }
    }
  })

  const hydrateAttachment = (att: ThreadAttachment): ThreadAttachment => ({
    ...att,
    imageDataUrl: importer.readImageAsDataUrl(att.imagePath, att.paperId)
  })

  const hydrateThread = (thread: BreakdownThread): BreakdownThread => ({
    ...thread,
    imageDataUrl: importer.readImageAsDataUrl(thread.imagePath, thread.paperId),
    attachments: db.listThreadAttachments(thread.id).map(hydrateAttachment)
  })

  // ---- Projects ----

  ipcMain.handle('projects:list', () => db.listProjects())

  ipcMain.handle('projects:save', (_e, input: SaveProjectInput) => db.saveProject(input))

  ipcMain.handle('projects:delete', (_e, projectId: string) => {
    db.deleteProject(projectId)
    return true
  })

  // ---- Project Folders ----

  ipcMain.handle('folders:list', (_e, projectId?: string) => db.listProjectFolders(projectId))

  ipcMain.handle('folders:save', (_e, input: SaveProjectFolderInput) => db.saveProjectFolder(input))

  ipcMain.handle('folders:delete', (_e, folderId: string) => db.deleteProjectFolder(folderId))

  // ---- Papers ----

  ipcMain.handle('papers:list', () => db.listPapers())

  ipcMain.handle('papers:search-library', (_e, query: string) => db.searchLibraryPapers(query))

  ipcMain.handle('papers:get', (_e, paperId: string) => db.getPaper(paperId))

  ipcMain.handle('papers:mark-read', (_e, paperId: string) => db.markPaperRead(paperId))

  ipcMain.handle(
    'papers:open-local-dialog',
    async (_e, projectId?: string | null, folderId?: string | null) => {
      const win = getWindow()
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择 PDF 文献',
        filters: [{ name: 'PDF 文献', extensions: ['pdf'] }],
        properties: ['openFile', 'multiSelections']
      }
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
      if (result.canceled || result.filePaths.length === 0) {
        return { imported: [], duplicates: [], canceled: true, scannedPdfCount: 0 }
      }
      const imported = []
      const duplicates: Array<{ fileName: string; existingTitle: string; existingPaperId: string }> =
        []
      for (const filePath of result.filePaths) {
        try {
          imported.push(
            importer.importLocalPdf(filePath, {
              projectId: projectId ?? null,
              folderId: folderId ?? null
            })
          )
        } catch (err) {
          if (err instanceof DuplicatePaperError) {
            duplicates.push({
              fileName: path.basename(filePath),
              existingTitle: err.existingPaper.title,
              existingPaperId: err.existingPaper.id
            })
          } else {
            throw err
          }
        }
      }
      return { imported, duplicates, scannedPdfCount: result.filePaths.length }
    }
  )

  ipcMain.handle('papers:pick-folder-dialog', async () => {
    const win = getWindow()
    const dialogOptions: Electron.OpenDialogOptions = {
      title: '选择要导入的文件夹（仅导入其中的 PDF）',
      properties: ['openDirectory', 'multiSelections']
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || result.filePaths.length === 0) {
      return {
        canceled: true,
        paths: [],
        pdfCount: 0,
        subfolderCount: 0,
        hasSubfolders: false
      }
    }
    return inspectLocalPathsForImport(result.filePaths)
  })

  ipcMain.handle('papers:inspect-paths', (_e, paths: string[]) => {
    return inspectLocalPathsForImport(Array.isArray(paths) ? paths : [])
  })

  ipcMain.handle(
    'papers:import-paths',
    (
      _e,
      payload: {
        paths: string[]
        projectId?: string | null
        folderId?: string | null
        mode?: FolderImportMode
      }
    ) => {
      return importer.importLocalPaths(Array.isArray(payload.paths) ? payload.paths : [], {
        projectId: payload.projectId ?? null,
        folderId: payload.folderId ?? null,
        mode: payload.mode ?? 'flatten'
      })
    }
  )

  ipcMain.handle(
    'papers:attach-local-for-meta',
    async (
      _e,
      meta: {
        projectId?: string | null
        folderId?: string | null
        title: string
        authors: string[]
        abstract: string
        sourceType: PaperSourceType
        sourceId: string
      }
    ) => {
      const win = getWindow()
      const dialogOptions: Electron.OpenDialogOptions = {
        title: `为「${meta.title.slice(0, 40)}」选择本地 PDF`,
        filters: [{ name: 'PDF 文献', extensions: ['pdf'] }],
        properties: ['openFile']
      }
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
      if (result.canceled || result.filePaths.length === 0) return null
      try {
        const paper = importer.importLocalPdf(result.filePaths[0], meta)
        return { paper }
      } catch (err) {
        if (err instanceof DuplicatePaperError) {
          return {
            duplicate: true,
            existingPaper: err.existingPaper,
            message: err.message
          }
        }
        throw err
      }
    }
  )

  ipcMain.handle(
    'papers:import-buffer',
    (
      _e,
      payload: {
        fileName: string
        data: Uint8Array
        projectId?: string | null
        folderId?: string | null
      }
    ) => {
      try {
        const paper = importer.importLocalPdfBuffer(
          payload.fileName,
          payload.data,
          payload.projectId,
          payload.folderId
        )
        return { paper }
      } catch (err) {
        if (err instanceof DuplicatePaperError) {
          return {
            duplicate: true,
            existingPaper: err.existingPaper,
            message: err.message
          }
        }
        throw err
      }
    }
  )

  ipcMain.handle(
    'papers:import-identifier',
    async (_e, identifier: string, projectId?: string | null, folderId?: string | null) => {
      try {
        return await importer.importByIdentifier(identifier, projectId, folderId)
      } catch (err) {
        if (err instanceof DuplicatePaperError) {
          return {
            duplicate: true,
            existingPaper: err.existingPaper,
            message: err.message
          }
        }
        throw err
      }
    }
  )

  ipcMain.handle('papers:read-pdf', (_e, paperId: string) => {
    const paper = db.getPaper(paperId)
    const pdfPath = paper ? importer.resolvePaperPdfPath(paper.id, paper.filePath) : null
    if (!paper || !pdfPath) {
      throw new Error('找不到该文献对应的 PDF 文件')
    }
    const buf = fs.readFileSync(pdfPath)
    return new Uint8Array(buf)
  })

  ipcMain.handle(
    'papers:update-meta',
    (
      _e,
      paperId: string,
      patch: Partial<{
        projectId: string | null
        folderId: string | null
        title: string
        authors: string[]
        abstract: string
        pageCount: number
        lastReadPage: number
        tags: string[]
        outline: OutlineNode[]
        sectionSummaries: SectionSummary[]
        notations: NotationItem[]
        readerPersona: string
      }>
    ) => {
      return db.updatePaper(paperId, patch)
    }
  )

  ipcMain.handle(
    'papers:batch-move',
    (
      _e,
      payload: { paperIds: string[]; projectId: string | null; folderId?: string | null }
    ) => {
      return db.movePapersLocation(
        payload.paperIds,
        payload.projectId ?? null,
        payload.folderId ?? null
      )
    }
  )

  ipcMain.handle('papers:analyze-structure', async (_e, paperId: string) => {
    return analyzePaperStructureLight(db, paperId)
  })

  ipcMain.handle('papers:generate-digest', async (_e, paperId: string) => {
    return generatePaperDigest(db, paperId)
  })

  ipcMain.handle('papers:discover-search', async (_e, input: DiscoverySearchInput) => {
    return searchAcademicPapers(db, input)
  })

  ipcMain.handle(
    'papers:discover-related',
    async (_e, paperId: string, manualQuery?: string, forceRefresh?: boolean) => {
      return findRelatedPapersForLocalPaper(db, paperId, manualQuery, Boolean(forceRefresh))
    }
  )

  ipcMain.handle(
    'papers:import-discovered',
    async (
      _e,
      item: DiscoveryPaperItem,
      projectId?: string | null,
      folderId?: string | null
    ) => {
      try {
        return await importer.importFromDiscoveryItem(item, projectId, folderId)
      } catch (err) {
        if (err instanceof DuplicatePaperError) {
          return {
            duplicate: true,
            existingPaper: err.existingPaper,
            message: err.message
          }
        }
        throw err
      }
    }
  )

  ipcMain.handle('papers:export-markdown', async (_e, input: ExportMarkdownInput) => {
    const win = getWindow()
    const opts: Electron.OpenDialogOptions = {
      title: '选择 Obsidian / Markdown 笔记保存目录',
      properties: ['openDirectory', 'createDirectory']
    }
    const chosen = win
      ? await dialog.showOpenDialog(win, opts)
      : await dialog.showOpenDialog(opts)

    if (chosen.canceled || chosen.filePaths.length === 0) {
      return { canceled: true }
    }

    const result = exportPaperToObsidianMarkdown({
      db,
      paperId: input.paperId,
      scope: input.scope,
      targetDirectory: chosen.filePaths[0],
      resolveSnipPath: (imgPath, pId) => importer.resolveSnipImagePath(imgPath, pId)
    })
    return result
  })

  ipcMain.handle('papers:download-pdf', async (_e, paperId: string) => {
    const paper = db.getPaper(paperId)
    if (!paper) {
      throw new Error('找不到对应的文献记录')
    }
    const win = getWindow()
    const fileName = sanitizePdfFileName(paper.title, paper.id)
    const lastDir = db.getLastPdfSaveDir()
    const saveOptions: Electron.SaveDialogOptions = {
      title: '下载 PDF 到本地',
      defaultPath: lastDir ? path.join(lastDir, fileName) : fileName,
      filters: [{ name: 'PDF 文献', extensions: ['pdf'] }]
    }
    const result = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions)
    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }
    const filePath = copyLocalPaperPdfToPath(importer, db, paperId, result.filePath)
    db.setLastPdfSaveDir(path.dirname(filePath))
    return { filePath, savedCount: 1 }
  })

  ipcMain.handle('papers:batch-download-pdf', async (_e, paperIds: string[]) => {
    const uniqueIds = Array.from(new Set((Array.isArray(paperIds) ? paperIds : []).filter(Boolean)))
    if (uniqueIds.length === 0) {
      return { canceled: true, savedCount: 0 }
    }
    const win = getWindow()
    const lastDir = db.getLastPdfSaveDir()
    const dialogOptions: Electron.OpenDialogOptions = {
      title: `选择保存 ${uniqueIds.length} 篇 PDF 的目标目录`,
      defaultPath: lastDir ?? undefined,
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }
    const dirPath = result.filePaths[0]
    const { savedFiles, missingCount } = copyLocalPapersPdfToDir(importer, db, uniqueIds, dirPath)
    db.setLastPdfSaveDir(dirPath)
    return {
      dirPath,
      savedCount: savedFiles.length,
      missingCount
    }
  })

  ipcMain.handle('papers:download-discovered-pdf', async (_e, item: DiscoveryPaperItem) => {
    const win = getWindow()
    const fileName = sanitizePdfFileName(item.title, item.arxivId ?? 'paper')
    const lastDir = db.getLastPdfSaveDir()
    const saveOptions: Electron.SaveDialogOptions = {
      title: '下载 PDF 到本地',
      defaultPath: lastDir ? path.join(lastDir, fileName) : fileName,
      filters: [{ name: 'PDF 文献', extensions: ['pdf'] }]
    }
    const result = win
      ? await dialog.showSaveDialog(win, saveOptions)
      : await dialog.showSaveDialog(saveOptions)
    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }
    const filePath = await downloadRemotePdfToPath(item, result.filePath)
    db.setLastPdfSaveDir(path.dirname(filePath))
    return { filePath, savedCount: 1 }
  })

  ipcMain.handle('shell:show-in-folder', (_e, filePath: string) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath)
    }
    return true
  })

  ipcMain.handle('shell:open-external', async (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
      await shell.openExternal(url.trim())
    }
    return true
  })

  const deletePapersWithTrash = async (
    paperIds: string[]
  ): Promise<{
    deletedIds: string[]
    failed: Array<{ id: string; title: string; error: string }>
  }> => {
    const uniqueIds = Array.from(
      new Set(
        (Array.isArray(paperIds) ? paperIds : []).filter(
          (id) => typeof id === 'string' && id.trim().length > 0
        )
      )
    )
    if (uniqueIds.length === 0) {
      return { deletedIds: [], failed: [] }
    }

    const deletedIds: string[] = []
    const deletedMsgIds: string[] = []
    const failed: Array<{ id: string; title: string; error: string }> = []

    for (const paperId of uniqueIds) {
      const paper = db.getPaper(paperId)
      const paperThreads = db.listThreads(paperId)
      const msgIds = paperThreads.flatMap((t) => db.listThreadMessages(t.id).map((m) => m.id))

      const trashResult = await importer.trashPaperFiles(
        paperId,
        paper?.title ?? 'paper',
        paper?.filePath ?? '',
        (fullPath) => shell.trashItem(fullPath)
      )

      if (!trashResult.ok) {
        failed.push({
          id: paperId,
          title: paper?.title ?? paperId,
          error: trashResult.error ?? '移入系统回收站失败'
        })
        continue
      }

      deletedIds.push(paperId)
      deletedMsgIds.push(...msgIds)
    }

    if (deletedIds.length > 0) {
      db.deletePapers(deletedIds)
      cleanupChatOutlineCacheForMessages(db, deletedMsgIds)
    }

    return { deletedIds, failed }
  }

  ipcMain.handle('papers:delete', async (_e, paperId: string) => {
    const result = await deletePapersWithTrash([paperId])
    if (result.failed.length > 0) {
      throw new Error(
        `移入回收站失败，已中止删除以保护本地 PDF（${result.failed[0].error}）`
      )
    }
    return true
  })

  ipcMain.handle('papers:delete-batch', async (_e, paperIds: string[]) => {
    return deletePapersWithTrash(paperIds)
  })

  ipcMain.handle('papers:has-index', (_e, paperId: string) => db.hasPaperIndex(paperId))

  ipcMain.handle('papers:get-pages', (_e, paperId: string) => db.getPaperPages(paperId))

  ipcMain.handle(
    'papers:save-index',
    (
      _e,
      payload: {
        paperId: string
        pageCount: number
        outline: OutlineNode[]
        pages: Array<{ pageNumber: number; rawText: string; blocks: PaperPageBlock[] }>
      }
    ) => {
      db.savePaperPages(payload.paperId, payload.pages)
      const existing = db.getPaper(payload.paperId)
      const shouldUpdateOutline = existing && existing.outline.length === 0 && payload.outline.length > 0
      return db.updatePaper(payload.paperId, {
        pageCount: payload.pageCount,
        ...(shouldUpdateOutline ? { outline: payload.outline } : {})
      })
    }
  )

  // ---- Threads & Messages ----

  ipcMain.handle('threads:list', (_e, paperId: string) => {
    return db.listThreads(paperId).map(hydrateThread)
  })

  ipcMain.handle('threads:create', (_e, input: CreateThreadInput) => {
    let imagePath: string | null = null
    if (input.selectionType === 'region' && input.imageDataUrl) {
      imagePath = importer.saveSnipImage(input.paperId, input.imageDataUrl)
    }
    const created = db.createThread({ ...input, imagePath })
    return hydrateThread(created)
  })

  ipcMain.handle(
    'threads:update',
    (
      _e,
      threadId: string,
      patch: Partial<{
        title: string
        contentKind: BreakdownThread['contentKind']
        depthMode: BreakdownThread['depthMode']
        modelProfileId: string | null
        pinned: boolean
        color: string
      }>
    ) => {
      const updated = db.updateThread(threadId, patch)
      return updated ? hydrateThread(updated) : null
    }
  )

  ipcMain.handle('threads:delete', (_e, threadId: string) => {
    orchestrator.abortFollowUpTasksForThread(threadId)
    const existing = db.getThread(threadId)
    const attachments = db.listThreadAttachments(threadId)
    const msgIds = db.listThreadMessages(threadId).map((m) => m.id)
    db.deleteThread(threadId)
    cleanupChatOutlineCacheForMessages(db, msgIds)
    const resolvedThreadImg = existing
      ? importer.resolveSnipImagePath(existing.imagePath, existing.paperId)
      : null
    if (resolvedThreadImg && fs.existsSync(resolvedThreadImg)) {
      fs.rmSync(resolvedThreadImg, { force: true })
    }
    for (const att of attachments) {
      const resolvedAttImg = importer.resolveSnipImagePath(att.imagePath, att.paperId)
      if (resolvedAttImg && fs.existsSync(resolvedAttImg)) {
        fs.rmSync(resolvedAttImg, { force: true })
      }
    }
    return true
  })

  ipcMain.handle('threads:messages', (_e, threadId: string) => {
    return db.listThreadMessages(threadId)
  })

  ipcMain.handle('threads:add-attachment', (_e, input: AddAttachmentInput) => {
    let imagePath: string | null = null
    if (input.selectionType === 'region' && input.imageDataUrl) {
      imagePath = importer.saveSnipImage(input.paperId, input.imageDataUrl)
    }
    const created = db.createThreadAttachment({ ...input, imagePath })
    return hydrateAttachment(created)
  })

  ipcMain.handle('threads:delete-attachment', (_e, attachmentId: string) => {
    const existing = db.getAttachment(attachmentId)
    db.deleteThreadAttachment(attachmentId)
    const resolvedAttImg = existing
      ? importer.resolveSnipImagePath(existing.imagePath, existing.paperId)
      : null
    if (resolvedAttImg && fs.existsSync(resolvedAttImg)) {
      fs.rmSync(resolvedAttImg, { force: true })
    }
    return true
  })

  // ---- App Settings & Local Python (PyTorch) Runner ----

  ipcMain.handle('settings:get', () => db.getAppSettings())

  ipcMain.handle('settings:save', (_e, patch: Partial<AppSettings>) => {
    const saved = db.saveAppSettings(patch)
    if (patch.followUpSuggestionsEnabled === false) {
      orchestrator.abortAllFollowUpTasks()
    }
    return saved
  })

  // ---- Extensions ----

  ipcMain.handle('extensions:list', () => {
    const { enabledExtensions } = db.getAppSettings()
    return scanExtensions(extensionsDir, enabledExtensions)
  })

  ipcMain.handle(
    'extensions:toggle',
    (_e, payload: { id: string; enabled: boolean }) => {
      const current = db.getAppSettings().enabledExtensions
      const next = { ...current, [payload.id]: Boolean(payload.enabled) }
      db.saveAppSettings({ enabledExtensions: next })
      return scanExtensions(extensionsDir, next)
    }
  )

  ipcMain.handle('extensions:open-dir', async () => {
    ensureExtensionsDir(extensionsDir)
    await shell.openPath(extensionsDir)
    return true
  })

  ipcMain.handle('extensions:build-chat-outline', async (_e, input: BuildChatOutlineInput) => {
    return buildChatOutlineForThread({
      db,
      extensionsDir,
      input
    })
  })

  ipcMain.handle('python:check', async (_e, pythonPath?: string) => {
    const target = pythonPath ?? db.getAppSettings().pythonPath
    return checkPythonEnvironment(target)
  })

  ipcMain.handle('python:run', async (_e, code: string) => {
    const { pythonPath } = db.getAppSettings()
    return runLocalPythonCode({
      pythonPath,
      code,
      sandboxRoot: path.join(dataRoot, 'sandbox')
    })
  })

  // ---- AI Breakdown & Follow-Up ----

  ipcMain.handle('ai:start-breakdown', async (_e, input: StartBreakdownInput) => {
    return orchestrator.runBreakdown(input, (event) => {
      getWindow()?.webContents.send('ai:stream', event)
    })
  })

  ipcMain.handle('ai:send-followup', async (_e, input: SendFollowUpInput) => {
    return orchestrator.runFollowUp(input, (event) => {
      getWindow()?.webContents.send('ai:stream', event)
    })
  })

  ipcMain.handle('ai:abort', (_e, requestId: string) => {
    orchestrator.abortRequest(requestId)
    return true
  })

  // ---- Model Profiles ----

  ipcMain.handle('models:list', () => db.listModelProfiles())

  ipcMain.handle('models:save', (_e, input: SaveModelProfileInput) => db.saveModelProfile(input))

  ipcMain.handle('models:delete', (_e, id: string) => {
    db.deleteModelProfile(id)
    return true
  })

  ipcMain.handle('models:reorder', (_e, orderedIds: string[]) => {
    return db.reorderModelProfiles(orderedIds)
  })

  ipcMain.handle(
    'models:test',
    async (_e, profile: { baseUrl: string; apiKey: string; modelId: string }) => {
      return testModelProfileConnection(profile)
    }
  )

  ipcMain.handle(
    'models:fetch-remote',
    async (_e, profile: { baseUrl: string; apiKey: string }) => {
      return fetchAvailableModelIds(profile)
    }
  )

  // ---- BabelDOC Translate Plugin ----

  ipcMain.handle('babeldoc:get-config', () => db.getBabelDocConfig())

  ipcMain.handle('babeldoc:save-config', (_e, patch: Partial<BabelDocPluginConfig>) => {
    return db.saveBabelDocConfig(patch)
  })

  ipcMain.handle('babeldoc:read-local-defaults', () => {
    return readLocalBabelDocDefaults()
  })

  ipcMain.handle('babeldoc:check-runtime', async (_e, customPath?: string) => {
    const target = customPath ?? db.getBabelDocConfig().executablePath
    return checkBabelDocRuntime(target)
  })

  ipcMain.handle(
    'babeldoc:pick-and-translate-local',
    async (_e, projectId?: string | null, folderId?: string | null) => {
      const win = getWindow()
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择要翻译并导入的英文 PDF 文献',
        filters: [{ name: 'PDF 文献', extensions: ['pdf'] }],
        properties: ['openFile', 'multiSelections']
      }
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
      if (result.canceled || result.filePaths.length === 0) {
        return { queuedCount: 0, skippedDuplicates: [], canceled: true }
      }
      return babeldocQueue.enqueueLocalFiles(
        result.filePaths,
        projectId ?? null,
        folderId ?? null
      )
    }
  )

  ipcMain.handle(
    'babeldoc:translate-discovered',
    async (
      _e,
      item: DiscoveryPaperItem,
      projectId?: string | null,
      folderId?: string | null
    ) => {
      return babeldocQueue.enqueueDiscoveryItem(item, projectId ?? null, folderId ?? null)
    }
  )

  ipcMain.handle('babeldoc:cancel', () => {
    babeldocQueue.cancelAll()
    return true
  })

  // ---- Discovery Translate Plugin ----

  ipcMain.handle('discovery-translate:get-config', () => db.getDiscoveryTranslateConfig())

  ipcMain.handle(
    'discovery-translate:save-config',
    (_e, patch: Partial<DiscoveryTranslateConfig>) => {
      return db.saveDiscoveryTranslateConfig(patch)
    }
  )

  ipcMain.handle(
    'discovery-translate:get-cached',
    (_e, keys: string[]) => {
      return getCachedDiscoveryTranslationsForUi(db, Array.isArray(keys) ? keys : [])
    }
  )

  ipcMain.handle(
    'discovery-translate:translate-batch',
    async (_e, items: DiscoveryTranslateInputItem[]) => {
      return translateDiscoveryPapers(db, items)
    }
  )

  // ---- Safe Storage & Cache Cleanup ----

  ipcMain.handle('storage:scan', () => {
    return scanStorageCleanup({
      db,
      dataRoot,
      isBabelDocBusy: () => babeldocQueue.isBusy(),
      isPythonBusy: () => hasActivePythonProcesses()
    })
  })

  ipcMain.handle('storage:cleanup', async (_e, input: StorageCleanupExecuteInput) => {
    return executeStorageCleanup({
      db,
      dataRoot,
      input,
      isBabelDocBusy: () => babeldocQueue.isBusy(),
      isPythonBusy: () => hasActivePythonProcesses(),
      trashItem: (fullPath) => shell.trashItem(fullPath),
      clearSessionCache: async () => {
        try {
          await session.defaultSession.clearCache()
        } catch {
          // Ignore if session cache clear is unavailable
        }
      }
    })
  })

  return {
    cleanup: () => {
      babeldocQueue.cancelAll()
      orchestrator.abortAllFollowUpTasks()
    }
  }
}
