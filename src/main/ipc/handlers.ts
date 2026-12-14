import fs from 'fs'
import path from 'path'
import {
  dialog,
  ipcMain,
  session,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent
} from 'electron'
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
import { trashFileSafely, trashFilesSafely } from '../services/safe-trash'

export function registerIpcHandlers(params: {
  getWindow: () => BrowserWindow | null
  db: PaperLensDatabase
  importer: PaperImporter
  orchestrator: BreakdownOrchestrator
  dataRoot: string
  extensionsDir: string
}): { cleanup: () => void } {
  const { getWindow, db, importer, orchestrator, dataRoot, extensionsDir } = params

  const assertTrustedSender = (event: IpcMainInvokeEvent): void => {
    const win = getWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) {
      throw new Error('已拒绝来自未授权窗口的 IPC 调用')
    }
    if (event.senderFrame && event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('已拒绝来自非主框架的 IPC 调用')
    }
  }

  const registerIpc = <Args extends unknown[], R>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => R
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedSender(event)
      return listener(event, ...(args as Args))
    })
  }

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

  registerIpc('projects:list', () => db.listProjects())

  registerIpc('projects:save', (_e, input: SaveProjectInput) => db.saveProject(input))

  registerIpc('projects:delete', (_e, projectId: string) => {
    db.deleteProject(projectId)
    return true
  })

  // ---- Project Folders ----

  registerIpc('folders:list', (_e, projectId?: string) => db.listProjectFolders(projectId))

  registerIpc('folders:save', (_e, input: SaveProjectFolderInput) => db.saveProjectFolder(input))

  registerIpc('folders:delete', (_e, folderId: string) => db.deleteProjectFolder(folderId))

  // ---- Papers ----

  registerIpc('papers:list', () => db.listPapers())

  registerIpc('papers:search-library', (_e, query: string) => db.searchLibraryPapers(query))

  registerIpc('papers:get', (_e, paperId: string) => db.getPaper(paperId))

  registerIpc('papers:mark-read', (_e, paperId: string) => db.markPaperRead(paperId))

  registerIpc(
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

  registerIpc('papers:pick-folder-dialog', async () => {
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

  registerIpc('papers:inspect-paths', (_e, paths: string[]) => {
    return inspectLocalPathsForImport(Array.isArray(paths) ? paths : [])
  })

  registerIpc(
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

  registerIpc(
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

  registerIpc(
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

  registerIpc(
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

  registerIpc('papers:read-pdf', (_e, paperId: string) => {
    const paper = db.getPaper(paperId)
    const pdfPath = paper ? importer.resolvePaperPdfPath(paper.id, paper.filePath) : null
    if (!paper || !pdfPath) {
      throw new Error('找不到该文献对应的 PDF 文件')
    }
    const buf = fs.readFileSync(pdfPath)
    return new Uint8Array(buf)
  })

  registerIpc(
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

  registerIpc(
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

  registerIpc('papers:analyze-structure', async (_e, paperId: string) => {
    return analyzePaperStructureLight(db, paperId)
  })

  registerIpc('papers:generate-digest', async (_e, paperId: string) => {
    return generatePaperDigest(db, paperId)
  })

  registerIpc('papers:discover-search', async (_e, input: DiscoverySearchInput) => {
    return searchAcademicPapers(db, input)
  })

  registerIpc(
    'papers:discover-related',
    async (_e, paperId: string, manualQuery?: string, forceRefresh?: boolean) => {
      return findRelatedPapersForLocalPaper(db, paperId, manualQuery, Boolean(forceRefresh))
    }
  )

  registerIpc(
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

  registerIpc('papers:export-markdown', async (_e, input: ExportMarkdownInput) => {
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

  registerIpc('papers:download-pdf', async (_e, paperId: string) => {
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

  registerIpc('papers:batch-download-pdf', async (_e, paperIds: string[]) => {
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

  registerIpc('papers:download-discovered-pdf', async (_e, item: DiscoveryPaperItem) => {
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

  registerIpc('shell:show-in-folder', (_e, filePath: string) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath)
    }
    return true
  })

  registerIpc('shell:open-external', async (_e, url: string) => {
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

    const batchItems = uniqueIds.map((paperId) => {
      const paper = db.getPaper(paperId)
      const paperThreads = db.listThreads(paperId)
      const msgIds = paperThreads.flatMap((t) => db.listThreadMessages(t.id).map((m) => m.id))
      return {
        paperId,
        paperTitle: paper?.title ?? 'paper',
        storedFilePath: paper?.filePath ?? '',
        msgIds
      }
    })

    const trashOutcomes = await importer.trashPapersBatchFiles(
      batchItems.map(({ paperId, paperTitle, storedFilePath }) => ({
        paperId,
        paperTitle,
        storedFilePath
      })),
      (paths) => trashFilesSafely(paths)
    )

    for (const item of batchItems) {
      const res = trashOutcomes.get(item.paperId)
      if (!res?.ok) {
        failed.push({
          id: item.paperId,
          title: item.paperTitle || item.paperId,
          error: res?.error ?? '移入系统回收站失败'
        })
        continue
      }
      deletedIds.push(item.paperId)
      deletedMsgIds.push(...item.msgIds)
    }

    if (deletedIds.length > 0) {
      db.deletePapers(deletedIds)
      cleanupChatOutlineCacheForMessages(db, deletedMsgIds)
    }

    return { deletedIds, failed }
  }

  registerIpc('papers:delete', async (_e, paperId: string) => {
    const result = await deletePapersWithTrash([paperId])
    if (result.failed.length > 0) {
      throw new Error(
        `移入回收站失败，已中止删除以保护本地 PDF（${result.failed[0].error}）`
      )
    }
    return true
  })

  registerIpc('papers:delete-batch', async (_e, paperIds: string[]) => {
    return deletePapersWithTrash(paperIds)
  })

  registerIpc('papers:has-index', (_e, paperId: string) => db.hasPaperIndex(paperId))

  registerIpc('papers:get-pages', (_e, paperId: string) => db.getPaperPages(paperId))

  registerIpc(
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

  registerIpc('threads:list', (_e, paperId: string) => {
    return db.listThreads(paperId).map(hydrateThread)
  })

  registerIpc('threads:create', (_e, input: CreateThreadInput) => {
    let imagePath: string | null = null
    if (input.selectionType === 'region' && input.imageDataUrl) {
      imagePath = importer.saveSnipImage(input.paperId, input.imageDataUrl)
    }
    const created = db.createThread({ ...input, imagePath })
    return hydrateThread(created)
  })

  registerIpc(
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

  registerIpc('threads:delete', (_e, threadId: string) => {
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

  registerIpc('threads:messages', (_e, threadId: string) => {
    return db.listThreadMessages(threadId)
  })

  registerIpc('threads:add-attachment', (_e, input: AddAttachmentInput) => {
    let imagePath: string | null = null
    if (input.selectionType === 'region' && input.imageDataUrl) {
      imagePath = importer.saveSnipImage(input.paperId, input.imageDataUrl)
    }
    const created = db.createThreadAttachment({ ...input, imagePath })
    return hydrateAttachment(created)
  })

  registerIpc('threads:delete-attachment', (_e, attachmentId: string) => {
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

  registerIpc('settings:get', () => db.getAppSettings())

  registerIpc('settings:save', (_e, patch: Partial<AppSettings>) => {
    const saved = db.saveAppSettings(patch)
    if (patch.followUpSuggestionsEnabled === false) {
      orchestrator.abortAllFollowUpTasks()
    }
    return saved
  })

  // ---- Extensions ----

  registerIpc('extensions:list', () => {
    const { enabledExtensions } = db.getAppSettings()
    return scanExtensions(extensionsDir, enabledExtensions)
  })

  registerIpc(
    'extensions:toggle',
    (_e, payload: { id: string; enabled: boolean }) => {
      const current = db.getAppSettings().enabledExtensions
      const next = { ...current, [payload.id]: Boolean(payload.enabled) }
      db.saveAppSettings({ enabledExtensions: next })
      return scanExtensions(extensionsDir, next)
    }
  )

  registerIpc('extensions:open-dir', async () => {
    ensureExtensionsDir(extensionsDir)
    await shell.openPath(extensionsDir)
    return true
  })

  registerIpc('extensions:build-chat-outline', async (_e, input: BuildChatOutlineInput) => {
    return buildChatOutlineForThread({
      db,
      extensionsDir,
      input
    })
  })

  registerIpc('python:check', async (_e, pythonPath?: string) => {
    const target = pythonPath ?? db.getAppSettings().pythonPath
    return checkPythonEnvironment(target)
  })

  registerIpc('python:run', async (_e, code: string) => {
    const { pythonPath } = db.getAppSettings()
    return runLocalPythonCode({
      pythonPath,
      code,
      sandboxRoot: path.join(dataRoot, 'sandbox'),
      mplConfigDir: path.join(dataRoot, 'mpl-cache')
    })
  })

  // ---- AI Breakdown & Follow-Up ----

  registerIpc('ai:start-breakdown', async (_e, input: StartBreakdownInput) => {
    return orchestrator.runBreakdown(input, (event) => {
      getWindow()?.webContents.send('ai:stream', event)
    })
  })

  registerIpc('ai:send-followup', async (_e, input: SendFollowUpInput) => {
    return orchestrator.runFollowUp(input, (event) => {
      getWindow()?.webContents.send('ai:stream', event)
    })
  })

  registerIpc('ai:abort', (_e, requestId: string) => {
    orchestrator.abortRequest(requestId)
    return true
  })

  // ---- Model Profiles ----

  registerIpc('models:list', () => db.listModelProfiles())

  registerIpc('models:save', (_e, input: SaveModelProfileInput) => db.saveModelProfile(input))

  registerIpc('models:delete', (_e, id: string) => {
    db.deleteModelProfile(id)
    return true
  })

  registerIpc('models:reorder', (_e, orderedIds: string[]) => {
    return db.reorderModelProfiles(orderedIds)
  })

  registerIpc(
    'models:test',
    async (_e, profile: { baseUrl: string; apiKey: string; modelId: string }) => {
      return testModelProfileConnection(profile)
    }
  )

  registerIpc(
    'models:fetch-remote',
    async (_e, profile: { baseUrl: string; apiKey: string }) => {
      return fetchAvailableModelIds(profile)
    }
  )

  // ---- BabelDOC Translate Plugin ----

  registerIpc('babeldoc:get-config', () => db.getBabelDocConfig())

  registerIpc('babeldoc:save-config', (_e, patch: Partial<BabelDocPluginConfig>) => {
    return db.saveBabelDocConfig(patch)
  })

  registerIpc('babeldoc:read-local-defaults', () => {
    return readLocalBabelDocDefaults()
  })

  registerIpc('babeldoc:check-runtime', async (_e, customPath?: string) => {
    const target = customPath ?? db.getBabelDocConfig().executablePath
    return checkBabelDocRuntime(target)
  })

  registerIpc(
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

  registerIpc(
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

  registerIpc('babeldoc:cancel', () => {
    babeldocQueue.cancelAll()
    return true
  })

  // ---- Discovery Translate Plugin ----

  registerIpc('discovery-translate:get-config', () => db.getDiscoveryTranslateConfig())

  registerIpc(
    'discovery-translate:save-config',
    (_e, patch: Partial<DiscoveryTranslateConfig>) => {
      return db.saveDiscoveryTranslateConfig(patch)
    }
  )

  registerIpc(
    'discovery-translate:get-cached',
    (_e, keys: string[]) => {
      return getCachedDiscoveryTranslationsForUi(db, Array.isArray(keys) ? keys : [])
    }
  )

  registerIpc(
    'discovery-translate:translate-batch',
    async (_e, items: DiscoveryTranslateInputItem[]) => {
      return translateDiscoveryPapers(db, items)
    }
  )

  // ---- Safe Storage & Cache Cleanup ----

  registerIpc('storage:scan', () => {
    return scanStorageCleanup({
      db,
      dataRoot,
      isBabelDocBusy: () => babeldocQueue.isBusy(),
      isPythonBusy: () => hasActivePythonProcesses()
    })
  })

  registerIpc('storage:cleanup', async (_e, input: StorageCleanupExecuteInput) => {
    return executeStorageCleanup({
      db,
      dataRoot,
      input,
      isBabelDocBusy: () => babeldocQueue.isBusy(),
      isPythonBusy: () => hasActivePythonProcesses(),
      trashItem: (fullPath) => trashFileSafely(fullPath),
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
