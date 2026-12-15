import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AddAttachmentInput,
  AppSettings,
  BabelDocCheckResult,
  BabelDocEnqueueResult,
  BabelDocPluginConfig,
  BabelDocProgressEvent,
  BatchMovePapersResult,
  BreakdownThread,
  BuildChatOutlineInput,
  ChatMessage,
  ChatOutlineEntry,
  CreateThreadInput,
  DiscoveryPaperItem,
  DiscoverySearchInput,
  DiscoverySearchResult,
  DiscoveryTranslateConfig,
  DiscoveryTranslateInputItem,
  DiscoveryTranslationEntry,
  DownloadPdfResult,
  ExportMarkdownInput,
  ExportMarkdownResult,
  ExtensionInfo,
  FolderImportMode,
  ImportIdentifierResult,
  LibrarySearchMatch,
  LocalImportBatchResult,
  LocalPathsInspectResult,
  ModelProfile,
  NotationItem,
  OutlineNode,
  PaperPageBlock,
  PaperPageIndex,
  PaperRecord,
  PaperSourceType,
  ProjectFolderRecord,
  ProjectRecord,
  PythonEnvStatus,
  PythonRunResult,
  PythonVerifyAndHealInput,
  PythonVerifyAndHealResult,
  RelatedPapersResult,
  SaveModelProfileInput,
  SaveProjectFolderInput,
  SaveProjectInput,
  ScholarInboxAlignedInput,
  ScholarInboxCollection,
  ScholarInboxDigestInput,
  ScholarInboxDismissInput,
  ScholarInboxFeedbackSummary,
  ScholarInboxLoginResult,
  ScholarInboxPaperListResult,
  ScholarInboxPluginConfig,
  ScholarInboxSearchInput,
  ScholarInboxStatus,
  ScholarInboxSyncRecentInput,
  ScholarInboxSyncRecentResult,
  ScholarInboxTrendingInput,
  SectionSummary,
  SendFollowUpInput,
  SingleImportResult,
  StartBreakdownInput,
  StorageCleanupExecuteInput,
  StorageCleanupExecuteResult,
  StorageScanReport,
  StreamEvent,
  ThreadAttachment
} from '@shared/types'

export const api = {
  projects: {
    list: (): Promise<ProjectRecord[]> => ipcRenderer.invoke('projects:list'),
    save: (input: SaveProjectInput): Promise<ProjectRecord> =>
      ipcRenderer.invoke('projects:save', input),
    delete: (projectId: string): Promise<boolean> =>
      ipcRenderer.invoke('projects:delete', projectId)
  },
  folders: {
    list: (projectId?: string): Promise<ProjectFolderRecord[]> =>
      ipcRenderer.invoke('folders:list', projectId),
    save: (input: SaveProjectFolderInput): Promise<ProjectFolderRecord> =>
      ipcRenderer.invoke('folders:save', input),
    delete: (folderId: string): Promise<boolean> =>
      ipcRenderer.invoke('folders:delete', folderId)
  },
  papers: {
    list: (): Promise<PaperRecord[]> => ipcRenderer.invoke('papers:list'),
    searchLibrary: (query: string): Promise<LibrarySearchMatch[]> =>
      ipcRenderer.invoke('papers:search-library', query),
    get: (paperId: string): Promise<PaperRecord | null> => ipcRenderer.invoke('papers:get', paperId),
    markRead: (paperId: string): Promise<PaperRecord | null> =>
      ipcRenderer.invoke('papers:mark-read', paperId),
    openLocalDialog: (
      projectId?: string | null,
      folderId?: string | null
    ): Promise<LocalImportBatchResult> =>
      ipcRenderer.invoke('papers:open-local-dialog', projectId ?? null, folderId ?? null),
    pickFolderDialog: (): Promise<LocalPathsInspectResult> =>
      ipcRenderer.invoke('papers:pick-folder-dialog'),
    inspectPaths: (paths: string[]): Promise<LocalPathsInspectResult> =>
      ipcRenderer.invoke('papers:inspect-paths', paths),
    importPaths: (
      paths: string[],
      projectId?: string | null,
      folderId?: string | null,
      mode: FolderImportMode = 'flatten'
    ): Promise<LocalImportBatchResult> =>
      ipcRenderer.invoke('papers:import-paths', {
        paths,
        projectId: projectId ?? null,
        folderId: folderId ?? null,
        mode
      }),
    getPathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file) || ''
      } catch {
        return ''
      }
    },
    attachLocalForMeta: (meta: {
      projectId?: string | null
      folderId?: string | null
      title: string
      authors: string[]
      abstract: string
      sourceType: PaperSourceType
      sourceId: string
    }): Promise<SingleImportResult | null> =>
      ipcRenderer.invoke('papers:attach-local-for-meta', meta),
    importBuffer: (
      fileName: string,
      data: Uint8Array,
      projectId?: string | null,
      folderId?: string | null
    ): Promise<SingleImportResult> =>
      ipcRenderer.invoke('papers:import-buffer', {
        fileName,
        data,
        projectId: projectId ?? null,
        folderId: folderId ?? null
      }),
    importIdentifier: (
      identifier: string,
      projectId?: string | null,
      folderId?: string | null
    ): Promise<ImportIdentifierResult> =>
      ipcRenderer.invoke(
        'papers:import-identifier',
        identifier,
        projectId ?? null,
        folderId ?? null
      ),
    readPdf: (paperId: string): Promise<Uint8Array> => ipcRenderer.invoke('papers:read-pdf', paperId),
    updateMeta: (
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
    ): Promise<PaperRecord | null> => ipcRenderer.invoke('papers:update-meta', paperId, patch),
    batchMove: (
      paperIds: string[],
      projectId: string | null,
      folderId?: string | null
    ): Promise<BatchMovePapersResult> =>
      ipcRenderer.invoke('papers:batch-move', {
        paperIds,
        projectId: projectId ?? null,
        folderId: folderId ?? null
      }),
    analyzeStructure: (paperId: string): Promise<PaperRecord> =>
      ipcRenderer.invoke('papers:analyze-structure', paperId),
    generateDigest: (paperId: string): Promise<PaperRecord> =>
      ipcRenderer.invoke('papers:generate-digest', paperId),
    discoverSearch: (input: DiscoverySearchInput): Promise<DiscoverySearchResult> =>
      ipcRenderer.invoke('papers:discover-search', input),
    discoverRelated: (
      paperId: string,
      manualQuery?: string,
      forceRefresh?: boolean
    ): Promise<RelatedPapersResult> =>
      ipcRenderer.invoke('papers:discover-related', paperId, manualQuery, Boolean(forceRefresh)),
    importDiscovered: (
      item: DiscoveryPaperItem,
      projectId?: string | null,
      folderId?: string | null
    ): Promise<ImportIdentifierResult> =>
      ipcRenderer.invoke(
        'papers:import-discovered',
        item,
        projectId ?? null,
        folderId ?? null
      ),
    exportMarkdown: (input: ExportMarkdownInput): Promise<ExportMarkdownResult> =>
      ipcRenderer.invoke('papers:export-markdown', input),
    downloadPdf: (paperId: string): Promise<DownloadPdfResult> =>
      ipcRenderer.invoke('papers:download-pdf', paperId),
    batchDownloadPdf: (paperIds: string[]): Promise<DownloadPdfResult> =>
      ipcRenderer.invoke('papers:batch-download-pdf', paperIds),
    downloadDiscoveredPdf: (item: DiscoveryPaperItem): Promise<DownloadPdfResult> =>
      ipcRenderer.invoke('papers:download-discovered-pdf', item),
    showInFolder: (filePath: string): Promise<boolean> =>
      ipcRenderer.invoke('shell:show-in-folder', filePath),
    openExternal: (url: string): Promise<boolean> =>
      ipcRenderer.invoke('shell:open-external', url),
    delete: (paperId: string): Promise<boolean> => ipcRenderer.invoke('papers:delete', paperId),
    deleteBatch: (
      paperIds: string[]
    ): Promise<{
      deletedIds: string[]
      failed: Array<{ id: string; title: string; error: string }>
    }> => ipcRenderer.invoke('papers:delete-batch', paperIds),
    hasIndex: (paperId: string): Promise<boolean> => ipcRenderer.invoke('papers:has-index', paperId),
    getPages: (paperId: string): Promise<PaperPageIndex[]> =>
      ipcRenderer.invoke('papers:get-pages', paperId),
    saveIndex: (payload: {
      paperId: string
      pageCount: number
      outline: OutlineNode[]
      pages: Array<{ pageNumber: number; rawText: string; blocks: PaperPageBlock[] }>
    }): Promise<PaperRecord | null> => ipcRenderer.invoke('papers:save-index', payload)
  },
  threads: {
    list: (paperId: string): Promise<BreakdownThread[]> =>
      ipcRenderer.invoke('threads:list', paperId),
    create: (input: CreateThreadInput): Promise<BreakdownThread> =>
      ipcRenderer.invoke('threads:create', input),
    update: (
      threadId: string,
      patch: Partial<{
        title: string
        contentKind: BreakdownThread['contentKind']
        depthMode: BreakdownThread['depthMode']
        modelProfileId: string | null
        pinned: boolean
        color: string
      }>
    ): Promise<BreakdownThread | null> => ipcRenderer.invoke('threads:update', threadId, patch),
    delete: (threadId: string): Promise<boolean> => ipcRenderer.invoke('threads:delete', threadId),
    messages: (threadId: string): Promise<ChatMessage[]> =>
      ipcRenderer.invoke('threads:messages', threadId),
    addAttachment: (input: AddAttachmentInput): Promise<ThreadAttachment> =>
      ipcRenderer.invoke('threads:add-attachment', input),
    deleteAttachment: (attachmentId: string): Promise<boolean> =>
      ipcRenderer.invoke('threads:delete-attachment', attachmentId)
  },
  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    save: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke('settings:save', patch)
  },
  extensions: {
    list: (): Promise<ExtensionInfo[]> => ipcRenderer.invoke('extensions:list'),
    toggle: (id: string, enabled: boolean): Promise<ExtensionInfo[]> =>
      ipcRenderer.invoke('extensions:toggle', { id, enabled }),
    openDir: (): Promise<boolean> => ipcRenderer.invoke('extensions:open-dir'),
    buildChatOutline: (input: BuildChatOutlineInput): Promise<ChatOutlineEntry[]> =>
      ipcRenderer.invoke('extensions:build-chat-outline', input)
  },
  python: {
    check: (pythonPath?: string): Promise<PythonEnvStatus> =>
      ipcRenderer.invoke('python:check', pythonPath),
    run: (code: string): Promise<PythonRunResult> => ipcRenderer.invoke('python:run', code),
    verifyAndHeal: (input: PythonVerifyAndHealInput): Promise<PythonVerifyAndHealResult> =>
      ipcRenderer.invoke('python:verify-and-heal', input)
  },
  ai: {
    startBreakdown: (input: StartBreakdownInput): Promise<{ requestId: string }> =>
      ipcRenderer.invoke('ai:start-breakdown', input),
    sendFollowUp: (input: SendFollowUpInput): Promise<{ requestId: string }> =>
      ipcRenderer.invoke('ai:send-followup', input),
    abort: (requestId: string): Promise<boolean> => ipcRenderer.invoke('ai:abort', requestId),
    onStream: (callback: (event: StreamEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: StreamEvent) => callback(data)
      ipcRenderer.on('ai:stream', listener)
      return () => {
        ipcRenderer.removeListener('ai:stream', listener)
      }
    }
  },
  models: {
    list: (): Promise<ModelProfile[]> => ipcRenderer.invoke('models:list'),
    save: (input: SaveModelProfileInput): Promise<ModelProfile> =>
      ipcRenderer.invoke('models:save', input),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke('models:delete', id),
    reorder: (orderedIds: string[]): Promise<ModelProfile[]> =>
      ipcRenderer.invoke('models:reorder', orderedIds),
    test: (profile: {
      baseUrl: string
      apiKey: string
      modelId: string
    }): Promise<{ ok: boolean; latencyMs: number; message: string; visionOnly?: boolean }> =>
      ipcRenderer.invoke('models:test', profile),
    fetchRemote: (profile: {
      baseUrl: string
      apiKey: string
    }): Promise<{ ok: boolean; models: string[]; message: string }> =>
      ipcRenderer.invoke('models:fetch-remote', profile)
  },
  babeldoc: {
    getConfig: (): Promise<BabelDocPluginConfig> => ipcRenderer.invoke('babeldoc:get-config'),
    saveConfig: (patch: Partial<BabelDocPluginConfig>): Promise<BabelDocPluginConfig> =>
      ipcRenderer.invoke('babeldoc:save-config', patch),
    readLocalDefaults: (): Promise<Partial<BabelDocPluginConfig> | null> =>
      ipcRenderer.invoke('babeldoc:read-local-defaults'),
    checkRuntime: (customPath?: string): Promise<BabelDocCheckResult> =>
      ipcRenderer.invoke('babeldoc:check-runtime', customPath),
    pickAndTranslateLocal: (
      projectId?: string | null,
      folderId?: string | null
    ): Promise<BabelDocEnqueueResult> =>
      ipcRenderer.invoke('babeldoc:pick-and-translate-local', projectId ?? null, folderId ?? null),
    translateDiscovered: (
      item: DiscoveryPaperItem,
      projectId?: string | null,
      folderId?: string | null
    ): Promise<BabelDocEnqueueResult> =>
      ipcRenderer.invoke(
        'babeldoc:translate-discovered',
        item,
        projectId ?? null,
        folderId ?? null
      ),
    cancel: (): Promise<boolean> => ipcRenderer.invoke('babeldoc:cancel'),
    onProgress: (callback: (event: BabelDocProgressEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: BabelDocProgressEvent) =>
        callback(data)
      ipcRenderer.on('babeldoc:progress', listener)
      return () => {
        ipcRenderer.removeListener('babeldoc:progress', listener)
      }
    }
  },
  discoveryTranslate: {
    getConfig: (): Promise<DiscoveryTranslateConfig> =>
      ipcRenderer.invoke('discovery-translate:get-config'),
    saveConfig: (patch: Partial<DiscoveryTranslateConfig>): Promise<DiscoveryTranslateConfig> =>
      ipcRenderer.invoke('discovery-translate:save-config', patch),
    getCached: (keys: string[]): Promise<Record<string, DiscoveryTranslationEntry>> =>
      ipcRenderer.invoke('discovery-translate:get-cached', keys),
    translateBatch: (
      items: DiscoveryTranslateInputItem[]
    ): Promise<DiscoveryTranslationEntry[]> =>
      ipcRenderer.invoke('discovery-translate:translate-batch', items)
  },
  scholarInbox: {
    getConfig: (): Promise<ScholarInboxPluginConfig> =>
      ipcRenderer.invoke('scholar-inbox:get-config'),
    saveConfig: (patch: Partial<ScholarInboxPluginConfig>): Promise<ScholarInboxPluginConfig> =>
      ipcRenderer.invoke('scholar-inbox:save-config', patch),
    getStatus: (verifyRemote?: boolean): Promise<ScholarInboxStatus> =>
      ipcRenderer.invoke('scholar-inbox:status', Boolean(verifyRemote)),
    loginWithMagicLink: (rawInput: string): Promise<ScholarInboxLoginResult> =>
      ipcRenderer.invoke('scholar-inbox:login-magic-link', rawInput),
    openLoginWindow: (): Promise<ScholarInboxLoginResult> =>
      ipcRenderer.invoke('scholar-inbox:login-window'),
    logout: (): Promise<ScholarInboxStatus> => ipcRenderer.invoke('scholar-inbox:logout'),
    getDigest: (input?: ScholarInboxDigestInput): Promise<ScholarInboxPaperListResult> =>
      ipcRenderer.invoke('scholar-inbox:digest', input ?? {}),
    getAligned: (input?: ScholarInboxAlignedInput): Promise<ScholarInboxPaperListResult> =>
      ipcRenderer.invoke('scholar-inbox:aligned', input ?? {}),
    syncRecentCollection: (
      input?: ScholarInboxSyncRecentInput
    ): Promise<ScholarInboxSyncRecentResult> =>
      ipcRenderer.invoke('scholar-inbox:sync-recent', input ?? {}),
    getTrending: (input?: ScholarInboxTrendingInput): Promise<ScholarInboxPaperListResult> =>
      ipcRenderer.invoke('scholar-inbox:trending', input ?? {}),
    search: (input: ScholarInboxSearchInput): Promise<ScholarInboxPaperListResult> =>
      ipcRenderer.invoke('scholar-inbox:search', input),
    listCollections: (): Promise<ScholarInboxCollection[]> =>
      ipcRenderer.invoke('scholar-inbox:collections'),
    getCollectionPapers: (collectionId: string): Promise<ScholarInboxPaperListResult> =>
      ipcRenderer.invoke('scholar-inbox:collection-papers', collectionId),
    toggleBookmark: (paperId: string, bookmarked: boolean): Promise<boolean> =>
      ipcRenderer.invoke('scholar-inbox:toggle-bookmark', paperId, bookmarked),
    dismissPaper: (input: ScholarInboxDismissInput): Promise<ScholarInboxFeedbackSummary> =>
      ipcRenderer.invoke('scholar-inbox:dismiss-paper', input),
    getFeedback: (): Promise<ScholarInboxFeedbackSummary> =>
      ipcRenderer.invoke('scholar-inbox:get-feedback'),
    restoreDismissed: (key: string): Promise<ScholarInboxFeedbackSummary> =>
      ipcRenderer.invoke('scholar-inbox:restore-dismissed', key),
    clearFeedback: (scopeKey?: string | null): Promise<ScholarInboxFeedbackSummary> =>
      ipcRenderer.invoke('scholar-inbox:clear-feedback', scopeKey ?? null)
  },
  storage: {
    scan: (): Promise<StorageScanReport> => ipcRenderer.invoke('storage:scan'),
    cleanup: (input: StorageCleanupExecuteInput): Promise<StorageCleanupExecuteResult> =>
      ipcRenderer.invoke('storage:cleanup', input)
  }
}

contextBridge.exposeInMainWorld('api', api)
