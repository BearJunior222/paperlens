import { create } from 'zustand'
import {
  CONTENT_KIND_META,
  DEFAULT_FOLLOWUP_RETENTION_COUNT,
  DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
  normalizeFollowUpRetentionCount,
  type AddAttachmentInput,
  type AppSettings,
  type BabelDocProgressEvent,
  BreakdownDepth,
  BreakdownThread,
  ChatMessage,
  ContentKind,
  CreateThreadInput,
  type DiscoveryPaperItem,
  type DiscoverySort,
  type DiscoveryTranslateInputItem,
  type DiscoveryTranslationEntry,
  ExtensionInfo,
  ModelProfile,
  NotationItem,
  PaperRecord,
  ProjectFolderRecord,
  ProjectRecord,
  type PythonVerifyProgressEvent,
  SaveModelProfileInput,
  SaveProjectFolderInput,
  SaveProjectInput,
  type ScholarInboxAnchorSummary,
  type ScholarInboxCollection,
  type ScholarInboxSearchMode,
  type ScholarInboxSortMode,
  type ScholarInboxStatus,
  type ScholarInboxTabId,
  type ScholarInboxTimeWindow,
  SettingsTabId,
  StreamEvent,
  ThreadAttachment
} from '@shared/types'
import {
  DEFAULT_SHORTCUTS,
  resolveShortcuts,
  type ShortcutAction
} from '@shared/shortcuts'
import { sortLibraryPapers } from '@shared/paper-sorting'
import {
  DISCOVERY_TRANSLATE_CONCURRENCY,
  runOrderedTranslationQueue,
  type TranslationQueueSignal
} from '@shared/translation-queue'
import {
  clearThreadFollowUpQueue,
  dequeueNextFollowUp,
  enqueueFollowUp,
  removeQueuedFollowUp as removeQueuedFollowUpFromMap,
  type FollowUpQueueMap,
  type QueuedFollowUpItem
} from '@shared/followup-queue'

let activeDiscoveryQueueSignal: TranslationQueueSignal | null = null
const dispatchingFollowUpThreads = new Set<string>()

export interface DiscoverySessionState {
  activeSource: 'builtin' | 'scholar-inbox'
  query: string
  sort: DiscoverySort
  onlyOpenPdf: boolean
  hasSearched: boolean
  items: DiscoveryPaperItem[]
  warnings: string[]
}

export interface ScholarInboxSessionState {
  status: ScholarInboxStatus | null
  activeTab: ScholarInboxTabId
  digestDate: string // '' = latest, otherwise 'MM-DD-YYYY'
  digestResolvedDate: string | null
  digestSortMode: ScholarInboxSortMode
  digestLoaded: boolean
  digestItems: DiscoveryPaperItem[]
  digestWarnings: string[]
  digestAnchor: ScholarInboxAnchorSummary | null
  alignedLoaded: boolean
  alignedScopeKey: string | null
  alignedTimeWindow: ScholarInboxTimeWindow | null
  alignedItems: DiscoveryPaperItem[]
  alignedWarnings: string[]
  alignedAnchor: ScholarInboxAnchorSummary | null
  excludedSeedIds: string[]
  trendingCategory: string
  trendingDays: number
  trendingSortMode: ScholarInboxSortMode
  trendingLoaded: boolean
  trendingItems: DiscoveryPaperItem[]
  trendingWarnings: string[]
  collectionsLoaded: boolean
  collections: ScholarInboxCollection[]
  selectedCollectionId: string | null
  collectionItems: DiscoveryPaperItem[]
  collectionWarnings: string[]
  searchQuery: string
  searchMode: ScholarInboxSearchMode
  searchHasSearched: boolean
  searchItems: DiscoveryPaperItem[]
  searchWarnings: string[]
}

interface ThreadStreamState {
  requestId: string
  content: string
  modelUsed?: string
  error?: string
}

export const DRAFT_FULL_PAPER_CHAT_ID = '__draft_full_paper_chat__'

const threadMetaUpdateSeq = new Map<string, number>()

export interface FloatingSnip {
  id: string
  pageNumber: number
  imageDataUrl: string
  label?: string
}

interface AppState {
  // Library, Projects, Folders & Active Paper
  projects: ProjectRecord[]
  folders: ProjectFolderRecord[]
  activeProjectFilter: 'all' | 'unassigned' | string
  activeFolderId: string | null
  papers: PaperRecord[]
  activePaperId: string | null
  loadingPapers: boolean

  // Model Profiles & App Settings
  modelProfiles: ModelProfile[]
  appSettings: AppSettings
  extensions: ExtensionInfo[]
  settingsOpen: boolean
  analyzingStructure: boolean

  // Reader State
  threads: BreakdownThread[]
  draftFullPaperChat: BreakdownThread | null
  draftChatAttachmentInputs: Record<string, AddAttachmentInput>
  activeThreadId: string | null
  messagesByThread: Record<string, ChatMessage[]>
  streamsByThread: Record<string, ThreadStreamState | undefined>
  pythonVerifyByMessage: Record<string, PythonVerifyProgressEvent | undefined>
  queuedFollowUpsByThread: FollowUpQueueMap
  queuePausedByThread: Record<string, boolean>
  floatingSnips: FloatingSnip[]
  jumpTarget: { pageNumber: number; threadId?: string; nonce: number } | null
  focusFollowUpNonce: number
  toast: { type: 'info' | 'error' | 'success'; text: string } | null
  babeldocJob: BabelDocProgressEvent | null

  // Background Discovery / Related Translation Queue & In-Memory Discovery Session (0 disk overhead)
  discoveryTranslations: Record<string, DiscoveryTranslationEntry>
  discoveryQueuedKeys: Record<string, true>
  discoveryTranslatingKeys: Record<string, true>
  discoveryQueueProgress: { completed: number; total: number } | null
  discoverySession: DiscoverySessionState
  scholarInboxSession: ScholarInboxSessionState

  // Actions
  init: () => Promise<void>
  refreshPapers: () => Promise<void>
  setActiveProjectFilter: (filter: 'all' | 'unassigned' | string) => void
  setActiveFolderId: (folderId: string | null) => void
  saveProject: (input: SaveProjectInput) => Promise<ProjectRecord>
  deleteProject: (projectId: string) => Promise<void>
  saveFolder: (input: SaveProjectFolderInput) => Promise<ProjectFolderRecord>
  deleteFolder: (folderId: string) => Promise<void>
  assignPaperProject: (paperId: string, projectId: string | null) => Promise<void>
  assignPaperLocation: (
    paperId: string,
    projectId: string | null,
    folderId?: string | null
  ) => Promise<void>
  assignPapersLocation: (
    paperIds: string[],
    projectId: string | null,
    folderId?: string | null
  ) => Promise<void>
  openPaper: (paperId: string) => Promise<void>
  closePaper: () => void
  deletePaper: (paperId: string) => Promise<void>
  deletePapers: (paperIds: string[]) => Promise<string[]>
  updatePaperNotations: (paperId: string, notations: NotationItem[]) => Promise<void>
  updatePaperPersona: (paperId: string, readerPersona: string) => Promise<void>
  updateProjectPersona: (projectId: string, readerPersona: string) => Promise<void>

  setSettingsOpen: (open: boolean) => void
  saveModelProfile: (input: SaveModelProfileInput, silent?: boolean) => Promise<ModelProfile>
  deleteModelProfile: (id: string) => Promise<void>
  reorderModelProfiles: (orderedIds: string[]) => Promise<void>
  saveAppSettings: (patch: Partial<AppSettings>, silent?: boolean) => Promise<AppSettings>
  updateShortcut: (action: ShortcutAction, combo: string) => Promise<void>
  resetShortcuts: () => Promise<void>
  refreshExtensions: () => Promise<void>
  toggleExtension: (id: string, enabled: boolean) => Promise<void>
  requestFocusFollowUp: () => void
  analyzePaperStructure: (paperId: string) => Promise<void>
  exportPaperMarkdown: (paperId: string, scope: 'all' | 'pinned') => Promise<void>

  selectThread: (threadId: string | null, jumpToPage?: boolean) => Promise<void>
  loadThreadMessages: (threadId: string) => Promise<void>
  createThreadAndBreakdown: (
    input: CreateThreadInput,
    runAi?: boolean
  ) => Promise<BreakdownThread>
  createFullPaperChat: (paperId: string) => Promise<BreakdownThread>
  addAttachmentToThread: (input: AddAttachmentInput) => Promise<void>
  deleteAttachmentFromThread: (threadId: string, attachmentId: string) => Promise<void>
  updateThreadMeta: (
    threadId: string,
    patch: Partial<{
      title: string
      contentKind: ContentKind
      depthMode: BreakdownDepth
      modelProfileId: string | null
      pinned: boolean
    }>
  ) => Promise<void>
  deleteThread: (threadId: string) => Promise<void>
  retryBreakdown: (threadId: string) => Promise<void>
  sendFollowUp: (
    threadId: string,
    question: string,
    quotedExcerpt?: string | null,
    profileId?: string | null
  ) => Promise<void>
  removeQueuedFollowUp: (threadId: string, itemId: string) => void
  clearQueuedFollowUps: (threadId: string) => void
  resumeQueuedFollowUps: (threadId: string) => Promise<void>
  abortThreadStream: (threadId: string) => Promise<void>
  handleStreamEvent: (event: StreamEvent) => void

  requestJumpToPage: (pageNumber: number, threadId?: string) => void
  addFloatingSnip: (snip: Omit<FloatingSnip, 'id'>) => void
  removeFloatingSnip: (id: string) => void
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void
  clearToast: () => void
  handleBabelDocProgress: (event: BabelDocProgressEvent) => void
  cancelBabelDocJobs: () => Promise<void>
  setDiscoverySession: (patch: Partial<DiscoverySessionState>) => void
  setScholarInboxSession: (
    patch:
      | Partial<ScholarInboxSessionState>
      | ((prev: ScholarInboxSessionState) => Partial<ScholarInboxSessionState>)
  ) => void
  hydrateCachedDiscoveryTranslations: (keys: string[]) => Promise<Record<string, DiscoveryTranslationEntry>>
  enqueueDiscoveryTranslations: (
    items: DiscoveryTranslateInputItem[],
    options?: { silentError?: boolean; replaceQueue?: boolean }
  ) => Promise<void>
  translateSingleDiscoveryItem: (item: DiscoveryTranslateInputItem) => Promise<void>
  cancelDiscoveryTranslations: () => void
}

export const useAppStore = create<AppState>((set, get) => ({
  projects: [],
  folders: [],
  activeProjectFilter: 'all',
  activeFolderId: null,
  papers: [],
  activePaperId: null,
  loadingPapers: false,

  modelProfiles: [],
  appSettings: {
    readerPersona: '',
    pythonPath: '',
    autoVerifyPythonCode: true,
    shortcuts: { ...DEFAULT_SHORTCUTS },
    defaultSettingsTab: 'models',
    visionHandoffToText: false,
    followUpSuggestionsEnabled: DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
    followUpRetentionCount: DEFAULT_FOLLOWUP_RETENTION_COUNT,
    enabledExtensions: {}
  },
  extensions: [],
  settingsOpen: false,
  analyzingStructure: false,

  threads: [],
  draftFullPaperChat: null,
  draftChatAttachmentInputs: {},
  activeThreadId: null,
  messagesByThread: {},
  streamsByThread: {},
  pythonVerifyByMessage: {},
  queuedFollowUpsByThread: {},
  queuePausedByThread: {},
  floatingSnips: [],
  jumpTarget: null,
  focusFollowUpNonce: 0,
  toast: null,
  babeldocJob: null,
  discoveryTranslations: {},
  discoveryQueuedKeys: {},
  discoveryTranslatingKeys: {},
  discoveryQueueProgress: null,
  discoverySession: {
    activeSource: 'builtin',
    query: '',
    sort: 'relevance',
    onlyOpenPdf: false,
    hasSearched: false,
    items: [],
    warnings: []
  },
  scholarInboxSession: {
    status: null,
    activeTab: 'digest',
    digestDate: '',
    digestResolvedDate: null,
    digestSortMode: 'aligned',
    digestLoaded: false,
    digestItems: [],
    digestWarnings: [],
    digestAnchor: null,
    alignedLoaded: false,
    alignedScopeKey: null,
    alignedTimeWindow: null,
    alignedItems: [],
    alignedWarnings: [],
    alignedAnchor: null,
    excludedSeedIds: [],
    trendingCategory: 'ALL',
    trendingDays: 7,
    trendingSortMode: 'aligned',
    trendingLoaded: false,
    trendingItems: [],
    trendingWarnings: [],
    collectionsLoaded: false,
    collections: [],
    selectedCollectionId: null,
    collectionItems: [],
    collectionWarnings: [],
    searchQuery: '',
    searchMode: 'keyword',
    searchHasSearched: false,
    searchItems: [],
    searchWarnings: []
  },

  init: async () => {
    set({ loadingPapers: true })
    try {
      const hasProjectsApi = typeof window.api.projects?.list === 'function'
      const [papers, modelProfiles, appSettings, projects, folders, extensions] = await Promise.all([
        window.api.papers.list(),
        window.api.models.list(),
        window.api.settings?.get
          ? window.api.settings.get().catch(() => get().appSettings)
          : Promise.resolve(get().appSettings),
        hasProjectsApi ? window.api.projects.list().catch(() => []) : Promise.resolve([]),
        window.api.folders?.list ? window.api.folders.list().catch(() => []) : Promise.resolve([]),
        window.api.extensions?.list ? window.api.extensions.list().catch(() => []) : Promise.resolve([])
      ])
      const normalizedSettings: AppSettings = {
        readerPersona: appSettings.readerPersona ?? '',
        pythonPath: appSettings.pythonPath ?? get().appSettings.pythonPath,
        autoVerifyPythonCode: appSettings.autoVerifyPythonCode ?? true,
        shortcuts: resolveShortcuts(appSettings.shortcuts),
        defaultSettingsTab: (appSettings.defaultSettingsTab as SettingsTabId | undefined) ?? 'models',
        visionHandoffToText: Boolean(appSettings.visionHandoffToText),
        followUpSuggestionsEnabled:
          appSettings.followUpSuggestionsEnabled ?? DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
        followUpRetentionCount: normalizeFollowUpRetentionCount(
          appSettings.followUpRetentionCount ?? DEFAULT_FOLLOWUP_RETENTION_COUNT
        ),
        enabledExtensions: appSettings.enabledExtensions ?? {}
      }
      set({
        projects,
        folders,
        papers,
        modelProfiles,
        appSettings: normalizedSettings,
        extensions,
        loadingPapers: false
      })
      if (!hasProjectsApi) {
        get().showToast('检测到主进程有新功能更新，请重启一次 npm run dev 以启用项目管理（原有数据已保留）', 'info')
      }
    } catch (err) {
      set({ loadingPapers: false })
      get().showToast(err instanceof Error ? err.message : '初始化失败', 'error')
    }
  },

  refreshPapers: async () => {
    const [papers, projects, folders] = await Promise.all([
      window.api.papers.list(),
      window.api.projects?.list ? window.api.projects.list().catch(() => get().projects) : Promise.resolve(get().projects),
      window.api.folders?.list ? window.api.folders.list().catch(() => get().folders) : Promise.resolve(get().folders)
    ])
    set({ projects, folders, papers })
  },

  setActiveProjectFilter: (filter) => set({ activeProjectFilter: filter, activeFolderId: null }),

  setActiveFolderId: (folderId) => set({ activeFolderId: folderId }),

  saveProject: async (input: SaveProjectInput) => {
    const saved = await window.api.projects.save(input)
    const projects = await window.api.projects.list()
    set({ projects })
    get().showToast(input.id ? `已更新项目「${saved.name}」` : `已新建项目「${saved.name}」`, 'success')
    return saved
  },

  deleteProject: async (projectId: string) => {
    await window.api.projects.delete(projectId)
    const [projects, folders, papers] = await Promise.all([
      window.api.projects.list(),
      window.api.folders?.list ? window.api.folders.list().catch(() => []) : Promise.resolve([]),
      window.api.papers.list()
    ])
    set((state) => ({
      projects,
      folders,
      papers,
      activeProjectFilter:
        state.activeProjectFilter === projectId ? 'all' : state.activeProjectFilter,
      activeFolderId: state.activeProjectFilter === projectId ? null : state.activeFolderId
    }))
    get().showToast('已删除项目，原项目内文献已安全保留在「未归类」', 'info')
  },

  saveFolder: async (input: SaveProjectFolderInput) => {
    const saved = await window.api.folders.save(input)
    const folders = await window.api.folders.list()
    set({ folders })
    get().showToast(
      input.id ? `已重命名文件夹为「${saved.name}」` : `已新建文件夹「${saved.name}」`,
      'success'
    )
    return saved
  },

  deleteFolder: async (folderId: string) => {
    const target = get().folders.find((f) => f.id === folderId) ?? null
    await window.api.folders.delete(folderId)
    const [folders, papers] = await Promise.all([
      window.api.folders.list(),
      window.api.papers.list()
    ])
    set((state) => ({
      folders,
      papers,
      activeFolderId:
        state.activeFolderId === folderId ? (target?.parentId ?? null) : state.activeFolderId
    }))
    get().showToast('已删除文件夹，目录内文献与子文件夹已安全保留至上一级', 'info')
  },

  assignPaperProject: async (paperId: string, projectId: string | null) => {
    await get().assignPaperLocation(paperId, projectId, null)
  },

  assignPaperLocation: async (
    paperId: string,
    projectId: string | null,
    folderId: string | null = null
  ) => {
    await get().assignPapersLocation([paperId], projectId, folderId)
  },

  assignPapersLocation: async (
    paperIds: string[],
    projectId: string | null,
    folderId: string | null = null
  ) => {
    const uniqueIds = Array.from(new Set(paperIds.filter(Boolean)))
    if (uniqueIds.length === 0) return

    const res = await window.api.papers.batchMove(uniqueIds, projectId, projectId ? folderId : null)
    const moved = res?.moved ?? []
    const skippedDuplicates = res?.skippedDuplicates ?? []
    const skippedSameLocation = res?.skippedSameLocation ?? 0

    if (moved.length > 0) {
      const updatedMap = new Map(moved.map((p) => [p.id, p]))
      set((state) => ({
        papers: state.papers.map((p) => updatedMap.get(p.id) ?? p)
      }))
    }

    const projectName = projectId
      ? get().projects.find((p) => p.id === projectId)?.name ?? '目标项目'
      : '未归类'
    const resolvedFolderId = moved[0]?.folderId ?? (projectId ? folderId : null)
    const folderName =
      projectId && resolvedFolderId
        ? get().folders.find((f) => f.id === resolvedFolderId)?.name ?? null
        : null
    const targetLabel = folderName ? `${projectName} / ${folderName}` : projectName

    if (skippedDuplicates.length > 0) {
      if (moved.length > 0) {
        get().showToast(
          `熊二大人在目标目录发现相同 PDF，已移动 ${moved.length} 篇至「${targetLabel}」，拒绝移入 ${skippedDuplicates.length} 篇重复文献`,
          'info'
        )
      } else {
        get().showToast(
          `熊二大人在目标目录发现相同 PDF，拒绝移入（${skippedDuplicates.length} 篇重复文献）`,
          'error'
        )
      }
      return
    }

    if (moved.length === 0) {
      if (skippedSameLocation > 0) {
        get().showToast(`所选文献已在「${targetLabel}」中`, 'info')
      }
      return
    }

    get().showToast(
      moved.length === 1
        ? `已将文献移动至「${targetLabel}」`
        : `已将 ${moved.length} 篇文献移动至「${targetLabel}」`,
      'success'
    )
  },

  openPaper: async (paperId: string) => {
    const [paper, threads] = await Promise.all([
      typeof window.api.papers.markRead === 'function'
        ? window.api.papers.markRead(paperId)
        : window.api.papers.get(paperId),
      window.api.threads.list(paperId)
    ])
    if (!paper) return
    set((state) => ({
      activePaperId: paperId,
      papers: sortLibraryPapers(
        state.papers.some((p) => p.id === paper.id)
          ? state.papers.map((p) => (p.id === paper.id ? paper : p))
          : [paper, ...state.papers]
      ),
      threads,
      draftFullPaperChat: null,
      draftChatAttachmentInputs: {},
      activeThreadId: threads[0]?.id ?? null,
      messagesByThread: {},
      floatingSnips: []
    }))
    if (threads[0]) {
      await get().loadThreadMessages(threads[0].id)
    }
  },

  closePaper: () => {
    set({
      activePaperId: null,
      threads: [],
      draftFullPaperChat: null,
      draftChatAttachmentInputs: {},
      activeThreadId: null,
      messagesByThread: {},
      floatingSnips: [],
      jumpTarget: null
    })
    void get().refreshPapers()
  },

  deletePaper: async (paperId: string) => {
    try {
      await window.api.papers.delete(paperId)
      set((state) => ({
        papers: state.papers.filter((p) => p.id !== paperId),
        activePaperId: state.activePaperId === paperId ? null : state.activePaperId
      }))
      get().showToast('已移除文献（本地 PDF 已移入回收站）', 'info')
    } catch (err) {
      get().showToast(
        err instanceof Error ? err.message : '移入回收站失败，已中止删除以保护本地 PDF',
        'error'
      )
    }
  },

  deletePapers: async (paperIds: string[]) => {
    const uniqueIds = Array.from(new Set(paperIds.filter(Boolean)))
    if (uniqueIds.length === 0) return []
    try {
      let deletedIds: string[] = []
      let failed: Array<{ id: string; title: string; error: string }> = []

      if (typeof window.api.papers.deleteBatch === 'function') {
        const res = await window.api.papers.deleteBatch(uniqueIds)
        deletedIds = res.deletedIds ?? []
        failed = res.failed ?? []
      } else {
        for (const id of uniqueIds) {
          try {
            await window.api.papers.delete(id)
            deletedIds.push(id)
          } catch (err) {
            failed.push({
              id,
              title: id,
              error: err instanceof Error ? err.message : '移入回收站失败'
            })
          }
        }
      }

      if (deletedIds.length > 0) {
        const deletedSet = new Set(deletedIds)
        set((state) => ({
          papers: state.papers.filter((p) => !deletedSet.has(p.id)),
          activePaperId:
            state.activePaperId && deletedSet.has(state.activePaperId) ? null : state.activePaperId
        }))
      }

      if (failed.length === 0 && deletedIds.length > 0) {
        get().showToast(`已移除 ${deletedIds.length} 篇文献（本地 PDF 已移入回收站）`, 'info')
      } else if (deletedIds.length > 0 && failed.length > 0) {
        get().showToast(
          `已移除 ${deletedIds.length} 篇文献；另有 ${failed.length} 篇因移入回收站失败已保留`,
          'error'
        )
      } else if (failed.length > 0) {
        get().showToast(
          `移入回收站失败，已中止删除以保护本地 PDF（${failed[0].error}）`,
          'error'
        )
      }

      return deletedIds
    } catch (err) {
      get().showToast(
        err instanceof Error ? err.message : '批量删除文献失败，已中止以保护本地 PDF',
        'error'
      )
      return []
    }
  },

  updatePaperNotations: async (paperId: string, notations: NotationItem[]) => {
    const updated = await window.api.papers.updateMeta(paperId, { notations })
    if (!updated) return
    set((state) => ({
      papers: state.papers.map((p) => (p.id === paperId ? updated : p))
    }))
  },

  updatePaperPersona: async (paperId: string, readerPersona: string) => {
    const updated = await window.api.papers.updateMeta(paperId, { readerPersona })
    if (!updated) return
    set((state) => ({
      papers: state.papers.map((p) => (p.id === paperId ? updated : p))
    }))
    get().showToast('已保存当前文献偏好提示词', 'success')
  },

  updateProjectPersona: async (projectId: string, readerPersona: string) => {
    const existing = get().projects.find((p) => p.id === projectId)
    if (!existing) return
    const saved = await window.api.projects.save({
      id: existing.id,
      name: existing.name,
      description: existing.description,
      color: existing.color,
      readerPersona
    })
    set((state) => ({
      projects: state.projects.map((p) => (p.id === projectId ? saved : p))
    }))
    get().showToast('已保存当前项目偏好提示词', 'success')
  },

  setSettingsOpen: (open: boolean) => set({ settingsOpen: open }),

  saveModelProfile: async (input: SaveModelProfileInput, silent = false) => {
    const saved = await window.api.models.save(input)
    const modelProfiles = await window.api.models.list()
    set({ modelProfiles })
    if (!silent) {
      get().showToast(`已保存模型配置「${saved.name}」`, 'success')
    }
    return saved
  },

  deleteModelProfile: async (id: string) => {
    await window.api.models.delete(id)
    const modelProfiles = await window.api.models.list()
    set({ modelProfiles })
  },

  reorderModelProfiles: async (orderedIds: string[]) => {
    // Optimistically update order immediately for smooth drop without flicker
    set((state) => {
      const byId = new Map(state.modelProfiles.map((p) => [p.id, p]))
      const reordered: ModelProfile[] = []
      for (const id of orderedIds) {
        const found = byId.get(id)
        if (found) {
          reordered.push(found)
          byId.delete(id)
        }
      }
      for (const rest of byId.values()) {
        reordered.push(rest)
      }
      return { modelProfiles: reordered }
    })
    if (typeof window.api.models?.reorder !== 'function') return
    const saved = await window.api.models.reorder(orderedIds)
    set({ modelProfiles: saved })
  },

  saveAppSettings: async (patch: Partial<AppSettings>, silent = false) => {
    const prev = get().appSettings
    const saved = await window.api.settings.save(patch)
    const normalized: AppSettings = {
      ...prev,
      ...saved,
      autoVerifyPythonCode:
        saved.autoVerifyPythonCode ??
        patch.autoVerifyPythonCode ??
        prev.autoVerifyPythonCode ??
        true,
      shortcuts: resolveShortcuts(saved.shortcuts ?? patch.shortcuts ?? prev.shortcuts),
      defaultSettingsTab:
        saved.defaultSettingsTab ??
        patch.defaultSettingsTab ??
        prev.defaultSettingsTab ??
        'models',
      visionHandoffToText:
        saved.visionHandoffToText ??
        patch.visionHandoffToText ??
        prev.visionHandoffToText ??
        false,
      followUpSuggestionsEnabled:
        saved.followUpSuggestionsEnabled ??
        patch.followUpSuggestionsEnabled ??
        prev.followUpSuggestionsEnabled ??
        DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
      followUpRetentionCount: normalizeFollowUpRetentionCount(
        saved.followUpRetentionCount ??
          patch.followUpRetentionCount ??
          prev.followUpRetentionCount ??
          DEFAULT_FOLLOWUP_RETENTION_COUNT
      ),
      enabledExtensions:
        saved.enabledExtensions ??
        patch.enabledExtensions ??
        prev.enabledExtensions ??
        {}
    }
    set({ appSettings: normalized })
    if (patch.followUpRetentionCount !== undefined) {
      const loadedThreadIds = Object.keys(get().messagesByThread)
      for (const tid of loadedThreadIds) {
        void get().loadThreadMessages(tid)
      }
    }
    if (!silent) {
      get().showToast('已保存设置', 'success')
    }
    return normalized
  },

  updateShortcut: async (action: ShortcutAction, combo: string) => {
    const nextShortcuts = { ...get().appSettings.shortcuts, [action]: combo }
    const saved = await window.api.settings.save({ shortcuts: nextShortcuts })
    set({
      appSettings: {
        ...get().appSettings,
        ...saved,
        shortcuts: resolveShortcuts(saved.shortcuts)
      }
    })
  },

  resetShortcuts: async () => {
    const saved = await window.api.settings.save({ shortcuts: { ...DEFAULT_SHORTCUTS } })
    set({
      appSettings: {
        ...get().appSettings,
        ...saved,
        shortcuts: resolveShortcuts(saved.shortcuts)
      }
    })
    get().showToast('已恢复全部默认快捷键', 'success')
  },

  refreshExtensions: async () => {
    if (!window.api.extensions?.list) return
    const extensions = await window.api.extensions.list().catch(() => get().extensions)
    set({ extensions })
  },

  toggleExtension: async (id: string, enabled: boolean) => {
    if (id === 'discovery-translate' && !enabled) {
      get().cancelDiscoveryTranslations()
    }
    // Optimistically update UI immediately
    set((state) => ({
      extensions: state.extensions.map((ext) => (ext.id === id ? { ...ext, enabled } : ext)),
      appSettings: {
        ...state.appSettings,
        enabledExtensions: { ...state.appSettings.enabledExtensions, [id]: enabled }
      }
    }))
    if (!window.api.extensions?.toggle) {
      await window.api.settings.save({
        enabledExtensions: { ...get().appSettings.enabledExtensions, [id]: enabled }
      })
      return
    }
    const extensions = await window.api.extensions.toggle(id, enabled)
    set((state) => ({
      extensions,
      appSettings: {
        ...state.appSettings,
        enabledExtensions: { ...state.appSettings.enabledExtensions, [id]: enabled }
      }
    }))
  },

  requestFocusFollowUp: () => set({ focusFollowUpNonce: Date.now() }),

  analyzePaperStructure: async (paperId: string) => {
    set({ analyzingStructure: true })
    try {
      const updated = await window.api.papers.analyzeStructure(paperId)
      set((state) => ({
        analyzingStructure: false,
        papers: state.papers.map((p) => (p.id === paperId ? updated : p))
      }))
      get().showToast(
        `已完成结构分析：${updated.sectionSummaries.length} 个章节要点、${updated.notations.length} 条符号记录`,
        'success'
      )
    } catch (err) {
      set({ analyzingStructure: false })
      get().showToast(err instanceof Error ? err.message : '文献结构分析失败', 'error')
    }
  },

  exportPaperMarkdown: async (paperId: string, scope: 'all' | 'pinned') => {
    try {
      const res = await window.api.papers.exportMarkdown({ paperId, scope })
      if (res.canceled || !res.filePath) return
      get().showToast(
        `已导出 ${res.exportedThreads ?? 0} 条拆解与 ${res.copiedImages ?? 0} 张截图到 Obsidian Markdown`,
        'success'
      )
      await window.api.papers.showInFolder(res.filePath)
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '导出 Markdown 失败', 'error')
    }
  },

  selectThread: async (threadId: string | null, jumpToPage = false) => {
    const switchingAwayFromDraft = threadId !== DRAFT_FULL_PAPER_CHAT_ID
    set((state) => ({
      activeThreadId: threadId,
      draftFullPaperChat: switchingAwayFromDraft ? null : state.draftFullPaperChat,
      draftChatAttachmentInputs: switchingAwayFromDraft ? {} : state.draftChatAttachmentInputs
    }))
    if (!threadId || threadId === DRAFT_FULL_PAPER_CHAT_ID) return
    const thread = get().threads.find((t) => t.id === threadId)
    if (jumpToPage && thread && thread.pageNumber > 0) {
      get().requestJumpToPage(thread.pageNumber, thread.id)
    }
    await get().loadThreadMessages(threadId)
  },

  loadThreadMessages: async (threadId: string) => {
    const messages = await window.api.threads.messages(threadId)
    set((state) => ({
      messagesByThread: {
        ...state.messagesByThread,
        [threadId]: messages
      }
    }))
  },

  createThreadAndBreakdown: async (input: CreateThreadInput, runAi = true) => {
    const thread = await window.api.threads.create(input)
    set((state) => ({
      threads: [thread, ...state.threads],
      draftFullPaperChat: null,
      draftChatAttachmentInputs: {},
      activeThreadId: thread.id,
      messagesByThread: {
        ...state.messagesByThread,
        [thread.id]: []
      }
    }))

    if (runAi) {
      try {
        await window.api.ai.startBreakdown({
          threadId: thread.id,
          depthMode: thread.depthMode,
          contentKind: thread.contentKind,
          profileId: input.modelProfileId ?? undefined
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        set((state) => ({
          streamsByThread: {
            ...state.streamsByThread,
            [thread.id]: { requestId: '', content: '', error: msg }
          }
        }))
        if (msg.includes('模型设置')) {
          get().showToast(msg, 'error')
        }
      }
    }

    return thread
  },

  createFullPaperChat: async (paperId: string) => {
    const existingDraft = get().draftFullPaperChat
    if (
      existingDraft &&
      existingDraft.paperId === paperId &&
      get().activeThreadId === DRAFT_FULL_PAPER_CHAT_ID
    ) {
      get().requestFocusFollowUp()
      return existingDraft
    }

    const now = Date.now()
    const draft: BreakdownThread = {
      id: DRAFT_FULL_PAPER_CHAT_ID,
      paperId,
      pageNumber: 0,
      selectionType: 'chat',
      selectedText: '',
      imagePath: null,
      imageDataUrl: null,
      rects: [],
      attachments: [],
      contentKind: 'general',
      depthMode: 'technical',
      modelProfileId: null,
      ocrText: null,
      title: '全文对话',
      color: '#0ea5e9',
      pinned: false,
      createdAt: now,
      updatedAt: now
    }
    set({
      draftFullPaperChat: draft,
      draftChatAttachmentInputs: {},
      activeThreadId: DRAFT_FULL_PAPER_CHAT_ID
    })
    get().requestFocusFollowUp()
    return draft
  },

  addAttachmentToThread: async (input: AddAttachmentInput) => {
    if (input.threadId === DRAFT_FULL_PAPER_CHAT_ID) {
      const draft = get().draftFullPaperChat
      if (!draft) return
      const tempId = `__draft_att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      const tempAttachment: ThreadAttachment = {
        id: tempId,
        threadId: DRAFT_FULL_PAPER_CHAT_ID,
        paperId: input.paperId,
        pageNumber: input.pageNumber,
        selectionType: input.selectionType,
        selectedText: input.selectedText,
        imagePath: null,
        imageDataUrl: input.imageDataUrl ?? null,
        rects: input.rects,
        label: input.label ?? `第 ${input.pageNumber} 页引用`,
        createdAt: Date.now()
      }
      set((state) => ({
        draftFullPaperChat: state.draftFullPaperChat
          ? {
              ...state.draftFullPaperChat,
              attachments: [...(state.draftFullPaperChat.attachments ?? []), tempAttachment]
            }
          : null,
        draftChatAttachmentInputs: {
          ...state.draftChatAttachmentInputs,
          [tempId]: input
        }
      }))
      get().showToast(`已将第 ${input.pageNumber} 页引用追加到当前追问线程`, 'success')
      return
    }

    const added = await window.api.threads.addAttachment(input)
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === input.threadId
          ? { ...t, attachments: [...(t.attachments ?? []), added] }
          : t
      )
    }))
    get().showToast(`已将第 ${input.pageNumber} 页引用追加到当前追问线程`, 'success')
  },

  deleteAttachmentFromThread: async (threadId: string, attachmentId: string) => {
    if (threadId === DRAFT_FULL_PAPER_CHAT_ID) {
      set((state) => {
        const nextInputs = { ...state.draftChatAttachmentInputs }
        delete nextInputs[attachmentId]
        return {
          draftFullPaperChat: state.draftFullPaperChat
            ? {
                ...state.draftFullPaperChat,
                attachments: (state.draftFullPaperChat.attachments ?? []).filter(
                  (a) => a.id !== attachmentId
                )
              }
            : null,
          draftChatAttachmentInputs: nextInputs
        }
      })
      return
    }

    await window.api.threads.deleteAttachment(attachmentId)
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId
          ? { ...t, attachments: (t.attachments ?? []).filter((a) => a.id !== attachmentId) }
          : t
      )
    }))
  },

  updateThreadMeta: async (threadId, patch) => {
    if (threadId === DRAFT_FULL_PAPER_CHAT_ID) {
      set((state) => ({
        draftFullPaperChat: state.draftFullPaperChat
          ? { ...state.draftFullPaperChat, ...patch }
          : null
      }))
      return
    }

    const prevThread = get().threads.find((t) => t.id === threadId) ?? null
    const seq = (threadMetaUpdateSeq.get(threadId) ?? 0) + 1
    threadMetaUpdateSeq.set(threadId, seq)

    // Optimistic update so scrolling + switching contentKind stays instant and never lags
    if (prevThread) {
      const nextColor =
        patch.contentKind && patch.contentKind in CONTENT_KIND_META
          ? CONTENT_KIND_META[patch.contentKind].color
          : prevThread.color
      set((state) => ({
        threads: state.threads.map((t) =>
          t.id === threadId ? { ...t, ...patch, color: nextColor } : t
        )
      }))
    }

    try {
      const updated = await window.api.threads.update(threadId, patch)
      if (!updated) return
      // Ignore stale out-of-order responses if user switched again before this IPC resolved
      if (threadMetaUpdateSeq.get(threadId) !== seq) return
      set((state) => ({
        threads: state.threads.map((t) => (t.id === threadId ? updated : t))
      }))
    } catch (err) {
      if (prevThread && threadMetaUpdateSeq.get(threadId) === seq) {
        set((state) => ({
          threads: state.threads.map((t) => (t.id === threadId ? prevThread : t))
        }))
      }
      get().showToast(err instanceof Error ? err.message : '更新对话属性失败', 'error')
    }
  },

  deleteThread: async (threadId: string) => {
    await window.api.threads.delete(threadId)
    dispatchingFollowUpThreads.delete(threadId)
    set((state) => {
      const remaining = state.threads.filter((t) => t.id !== threadId)
      const nextActive =
        state.activeThreadId === threadId ? (remaining[0]?.id ?? null) : state.activeThreadId
      const nextPaused = { ...state.queuePausedByThread }
      delete nextPaused[threadId]
      return {
        threads: remaining,
        activeThreadId: nextActive,
        queuedFollowUpsByThread: clearThreadFollowUpQueue(state.queuedFollowUpsByThread, threadId),
        queuePausedByThread: nextPaused
      }
    })
  },

  retryBreakdown: async (threadId: string) => {
    const thread = get().threads.find((t) => t.id === threadId)
    if (!thread) return
    const existingMessages = get().messagesByThread[threadId] ?? []
    set((state) => ({
      streamsByThread: { ...state.streamsByThread, [threadId]: undefined }
    }))
    try {
      // If retrying an empty/failed breakdown, clear stale pinned model so the latest global default is used
      if (thread.selectionType !== 'chat' && existingMessages.length === 0 && thread.modelProfileId) {
        const cleared = await window.api.threads.update(threadId, { modelProfileId: null })
        if (cleared) {
          set((state) => ({
            threads: state.threads.map((t) => (t.id === threadId ? cleared : t))
          }))
        }
      }
      await window.api.ai.startBreakdown({
        threadId,
        depthMode: thread.depthMode,
        contentKind: thread.contentKind
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [threadId]: { requestId: '', content: '', error: msg }
        }
      }))
    }
  },

  sendFollowUp: async (
    threadId: string,
    question: string,
    quotedExcerpt?: string | null,
    profileId?: string | null
  ) => {
    const trimmed = question.trim()
    if (!trimmed) return

    const activeStream = get().streamsByThread[threadId]
    const isActivelyStreaming = Boolean(activeStream && !activeStream.error)
    const hasExistingQueue = (get().queuedFollowUpsByThread[threadId]?.length ?? 0) > 0
    const isBusy =
      isActivelyStreaming || dispatchingFollowUpThreads.has(threadId) || hasExistingQueue

    // Strictly enqueue if this thread is currently streaming, dispatching, or already has queued questions
    if (isBusy) {
      const queuedItem: QueuedFollowUpItem = {
        id: `qfu-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        threadId,
        question: trimmed,
        quotedExcerpt: quotedExcerpt ?? null,
        profileId: profileId ?? null,
        createdAt: Date.now()
      }
      set((state) => ({
        queuedFollowUpsByThread: enqueueFollowUp(state.queuedFollowUpsByThread, queuedItem)
      }))
      return
    }

    let targetThreadId = threadId
    let currentThread = get().threads.find((t) => t.id === threadId)
    let prevMessages = get().messagesByThread[threadId] ?? []

    dispatchingFollowUpThreads.add(threadId)

    // Materialize an empty draft full-paper chat only when the user actually sends the first message
    if (threadId === DRAFT_FULL_PAPER_CHAT_ID) {
      const draft = get().draftFullPaperChat
      if (!draft) {
        dispatchingFollowUpThreads.delete(threadId)
        return
      }
      const draftAttInputs = get().draftChatAttachmentInputs
      let created: BreakdownThread
      try {
        created = await window.api.threads.create({
          paperId: draft.paperId,
          pageNumber: 0,
          selectionType: 'chat',
          selectedText: '',
          rects: [],
          contentKind: draft.contentKind,
          depthMode: draft.depthMode,
          modelProfileId: profileId ?? draft.modelProfileId ?? null,
          title: draft.title
        })
      } catch (err) {
        dispatchingFollowUpThreads.delete(threadId)
        throw err
      }

      const persistedAttachments: ThreadAttachment[] = []
      for (const att of draft.attachments ?? []) {
        const rawInput = draftAttInputs[att.id]
        if (rawInput) {
          const savedAtt = await window.api.threads.addAttachment({
            ...rawInput,
            threadId: created.id
          })
          persistedAttachments.push(savedAtt)
        }
      }

      const materialized: BreakdownThread = {
        ...created,
        attachments: persistedAttachments
      }
      targetThreadId = materialized.id
      currentThread = materialized
      prevMessages = []

      // Transfer any questions queued on the draft while materializing onto the real thread id
      dispatchingFollowUpThreads.delete(threadId)
      dispatchingFollowUpThreads.add(targetThreadId)

      set((state) => {
        const draftQueued = state.queuedFollowUpsByThread[DRAFT_FULL_PAPER_CHAT_ID] ?? []
        let nextQueues = clearThreadFollowUpQueue(
          state.queuedFollowUpsByThread,
          DRAFT_FULL_PAPER_CHAT_ID
        )
        for (const item of draftQueued) {
          nextQueues = enqueueFollowUp(nextQueues, { ...item, threadId: materialized.id })
        }
        return {
          threads: [materialized, ...state.threads],
          draftFullPaperChat: null,
          draftChatAttachmentInputs: {},
          activeThreadId: materialized.id,
          queuedFollowUpsByThread: nextQueues,
          messagesByThread: {
            ...state.messagesByThread,
            [materialized.id]: []
          }
        }
      })
    }

    // Clear any previous paused flag when a fresh turn is actively dispatched
    set((state) => {
      if (!state.queuePausedByThread[targetThreadId]) return state
      const nextPaused = { ...state.queuePausedByThread }
      delete nextPaused[targetThreadId]
      return { queuePausedByThread: nextPaused }
    })

    try {
      const hadUnboundAttachments = (currentThread?.attachments ?? []).some((a) => !a.messageId)
      // Only pass explicit per-turn profileId override; main process reads thread.modelProfileId
      // when needed and respects visionHandoffToText without being short-circuited by thread binding.
      await window.api.ai.sendFollowUp({
        threadId: targetThreadId,
        question: trimmed,
        quotedExcerpt: quotedExcerpt ?? null,
        profileId: profileId ?? undefined
      })
      await get().loadThreadMessages(targetThreadId)
      if (
        currentThread &&
        (hadUnboundAttachments || (currentThread.selectionType === 'chat' && prevMessages.length === 0))
      ) {
        const refreshed = await window.api.threads.list(currentThread.paperId)
        set({ threads: refreshed })
      }
    } catch (err) {
      dispatchingFollowUpThreads.delete(targetThreadId)
      const msg = err instanceof Error ? err.message : String(err)
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [targetThreadId]: { requestId: '', content: '', error: msg }
        },
        queuePausedByThread:
          (state.queuedFollowUpsByThread[targetThreadId]?.length ?? 0) > 0
            ? { ...state.queuePausedByThread, [targetThreadId]: true }
            : state.queuePausedByThread
      }))
    }
  },

  removeQueuedFollowUp: (threadId: string, itemId: string) => {
    set((state) => {
      const nextQueues = removeQueuedFollowUpFromMap(
        state.queuedFollowUpsByThread,
        threadId,
        itemId
      )
      const nextPaused = { ...state.queuePausedByThread }
      if (!(nextQueues[threadId]?.length)) {
        delete nextPaused[threadId]
      }
      return {
        queuedFollowUpsByThread: nextQueues,
        queuePausedByThread: nextPaused
      }
    })
  },

  clearQueuedFollowUps: (threadId: string) => {
    set((state) => {
      const nextPaused = { ...state.queuePausedByThread }
      delete nextPaused[threadId]
      return {
        queuedFollowUpsByThread: clearThreadFollowUpQueue(state.queuedFollowUpsByThread, threadId),
        queuePausedByThread: nextPaused
      }
    })
  },

  resumeQueuedFollowUps: async (threadId: string) => {
    const activeStream = get().streamsByThread[threadId]
    if ((activeStream && !activeStream.error) || dispatchingFollowUpThreads.has(threadId)) {
      return
    }
    const { next, queues } = dequeueNextFollowUp(get().queuedFollowUpsByThread, threadId)
    set((state) => {
      const nextPaused = { ...state.queuePausedByThread }
      delete nextPaused[threadId]
      return {
        queuedFollowUpsByThread: queues,
        queuePausedByThread: nextPaused,
        streamsByThread: { ...state.streamsByThread, [threadId]: undefined }
      }
    })
    if (!next) return

    dispatchingFollowUpThreads.add(threadId)
    try {
      const targetThread = get().threads.find((t) => t.id === threadId)
      const hadUnboundAttachments = (targetThread?.attachments ?? []).some((a) => !a.messageId)
      await window.api.ai.sendFollowUp({
        threadId,
        question: next.question,
        quotedExcerpt: next.quotedExcerpt ?? null,
        profileId: next.profileId ?? undefined
      })
      await get().loadThreadMessages(threadId)
      if (targetThread && hadUnboundAttachments) {
        const refreshed = await window.api.threads.list(targetThread.paperId)
        set({ threads: refreshed })
      }
    } catch (err) {
      dispatchingFollowUpThreads.delete(threadId)
      const msg = err instanceof Error ? err.message : String(err)
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [threadId]: { requestId: '', content: '', error: msg }
        },
        queuePausedByThread:
          (state.queuedFollowUpsByThread[threadId]?.length ?? 0) > 0
            ? { ...state.queuePausedByThread, [threadId]: true }
            : state.queuePausedByThread
      }))
    }
  },

  abortThreadStream: async (threadId: string) => {
    const current = get().streamsByThread[threadId]
    if ((get().queuedFollowUpsByThread[threadId]?.length ?? 0) > 0) {
      set((state) => ({
        queuePausedByThread: { ...state.queuePausedByThread, [threadId]: true }
      }))
    }
    if (current?.requestId) {
      await window.api.ai.abort(current.requestId)
    }
  },

  handleStreamEvent: (event: StreamEvent) => {
    const { threadId } = event
    if (event.type === 'start') {
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [threadId]: {
            requestId: event.requestId,
            content: '',
            modelUsed: event.modelUsed
          }
        }
      }))
      return
    }

    if (event.type === 'delta') {
      set((state) => {
        const prev = state.streamsByThread[threadId]
        return {
          streamsByThread: {
            ...state.streamsByThread,
            [threadId]: {
              requestId: event.requestId,
              content: (prev?.content ?? '') + (event.delta ?? ''),
              modelUsed: prev?.modelUsed
            }
          }
        }
      })
      return
    }

    if (event.type === 'python_verify') {
      const pv = event.pythonVerify
      const targetMsgId = pv?.messageId ?? event.messageId
      if (!pv || !targetMsgId) return
      set((state) => ({
        pythonVerifyByMessage: {
          ...state.pythonVerifyByMessage,
          [targetMsgId]: pv
        }
      }))
      return
    }

    if (event.type === 'message_updated') {
      if (!event.messageId || typeof event.content !== 'string') return
      set((state) => {
        const existing = state.messagesByThread[threadId]
        if (!existing || !existing.some((m) => m.id === event.messageId)) {
          return state
        }
        return {
          messagesByThread: {
            ...state.messagesByThread,
            [threadId]: existing.map((m) =>
              m.id === event.messageId ? { ...m, content: event.content! } : m
            )
          }
        }
      })
      return
    }

    if (event.type === 'done') {
      dispatchingFollowUpThreads.delete(threadId)
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [threadId]: undefined
        }
      }))
      void get()
        .loadThreadMessages(threadId)
        .then(() => {
          const st = get()
          const hasQueued = (st.queuedFollowUpsByThread[threadId]?.length ?? 0) > 0
          if (hasQueued && !st.queuePausedByThread[threadId]) {
            void st.resumeQueuedFollowUps(threadId)
          }
        })
      return
    }

    if (event.type === 'error') {
      dispatchingFollowUpThreads.delete(threadId)
      set((state) => ({
        streamsByThread: {
          ...state.streamsByThread,
          [threadId]: {
            requestId: event.requestId,
            content: state.streamsByThread[threadId]?.content ?? '',
            error: event.error ?? '生成失败'
          }
        },
        queuePausedByThread:
          (state.queuedFollowUpsByThread[threadId]?.length ?? 0) > 0
            ? { ...state.queuePausedByThread, [threadId]: true }
            : state.queuePausedByThread
      }))
    }
  },

  requestJumpToPage: (pageNumber: number, threadId?: string) => {
    set({
      jumpTarget: {
        pageNumber,
        threadId,
        nonce: Date.now()
      }
    })
  },

  addFloatingSnip: (snip) => {
    const id = `snip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    set((state) => ({
      floatingSnips: [...state.floatingSnips.slice(-3), { ...snip, id }]
    }))
  },

  removeFloatingSnip: (id) => {
    set((state) => ({
      floatingSnips: state.floatingSnips.filter((s) => s.id !== id)
    }))
  },

  showToast: (text: string, type: 'info' | 'error' | 'success' = 'info') => {
    set({ toast: { text, type } })
    setTimeout(() => {
      if (get().toast?.text === text) {
        set({ toast: null })
      }
    }, 4000)
  },

  clearToast: () => set({ toast: null }),

  handleBabelDocProgress: (event: BabelDocProgressEvent) => {
    if (event.stage === 'done') {
      void get().refreshPapers()
      get().showToast(event.message || `已翻译并导入中文版：${event.title}`, 'success')
      set({ babeldocJob: event.queueIndex >= event.queueTotal ? null : event })
      return
    }
    if (event.stage === 'error') {
      get().showToast(event.message || `翻译失败：${event.title}`, 'error')
      set({ babeldocJob: event.queueIndex >= event.queueTotal ? null : event })
      return
    }
    if (event.stage === 'canceled') {
      get().showToast(event.message || '已取消 BabelDOC 翻译任务', 'info')
      set({ babeldocJob: null })
      return
    }
    set({ babeldocJob: event })
  },

  cancelBabelDocJobs: async () => {
    try {
      await window.api.babeldoc?.cancel()
    } catch {
      // Ignore cancel IPC error
    }
    set({ babeldocJob: null })
  },

  setDiscoverySession: (patch) => {
    set((state) => ({
      discoverySession: { ...state.discoverySession, ...patch }
    }))
  },

  setScholarInboxSession: (patch) => {
    set((state) => {
      const resolved = typeof patch === 'function' ? patch(state.scholarInboxSession) : patch
      return {
        scholarInboxSession: { ...state.scholarInboxSession, ...resolved }
      }
    })
  },

  hydrateCachedDiscoveryTranslations: async (keys: string[]) => {
    if (!get().appSettings.enabledExtensions['discovery-translate'] || keys.length === 0) {
      return {}
    }
    try {
      const cached = await window.api.discoveryTranslate?.getCached?.(keys)
      if (cached && Object.keys(cached).length > 0) {
        set((state) => ({
          discoveryTranslations: { ...state.discoveryTranslations, ...cached }
        }))
        return cached
      }
    } catch {
      // Ignore cache read error
    }
    return {}
  },

  enqueueDiscoveryTranslations: async (items, options) => {
    if (!get().appSettings.enabledExtensions['discovery-translate'] || items.length === 0) {
      return
    }
    const silentError = Boolean(options?.silentError)
    const replaceQueue = options?.replaceQueue ?? true

    // 1. Hydrate persisted compact cache first (0 Token instant hit)
    const cached = await get().hydrateCachedDiscoveryTranslations(items.map((it) => it.key))
    const currentMap = { ...get().discoveryTranslations, ...cached }

    // Deduplicate and preserve top-to-bottom display order
    const seen = new Set<string>()
    const pending: DiscoveryTranslateInputItem[] = []
    for (const item of items) {
      if (!item.key || seen.has(item.key) || currentMap[item.key]) continue
      seen.add(item.key)
      pending.push(item)
    }
    if (pending.length === 0) return

    if (replaceQueue && activeDiscoveryQueueSignal) {
      activeDiscoveryQueueSignal.aborted = true
    }

    const signal: TranslationQueueSignal = { aborted: false }
    activeDiscoveryQueueSignal = signal

    const initialQueued: Record<string, true> = {}
    for (const item of pending) {
      initialQueued[item.key] = true
    }

    set((state) => ({
      discoveryQueuedKeys: replaceQueue
        ? initialQueued
        : { ...state.discoveryQueuedKeys, ...initialQueued },
      discoveryTranslatingKeys: replaceQueue ? {} : state.discoveryTranslatingKeys,
      discoveryQueueProgress: { completed: 0, total: pending.length }
    }))

    let firstErrorShown = false
    let succeededCount = 0
    let consecutiveErrors = 0
    let lastErrorMessage = ''

    await runOrderedTranslationQueue<DiscoveryTranslateInputItem, DiscoveryTranslationEntry>({
      items: pending,
      getKey: (it) => it.key,
      concurrency: DISCOVERY_TRANSLATE_CONCURRENCY,
      signal,
      translateOne: async (item) => {
        if (signal.aborted || !get().appSettings.enabledExtensions['discovery-translate']) {
          return null
        }
        const entries = await window.api.discoveryTranslate.translateBatch([item])
        return entries.find((e) => e.key === item.key) ?? entries[0] ?? null
      },
      onItemStart: (key) => {
        if (signal.aborted) return
        set((state) => {
          const nextQueued = { ...state.discoveryQueuedKeys }
          delete nextQueued[key]
          return {
            discoveryQueuedKeys: nextQueued,
            discoveryTranslatingKeys: { ...state.discoveryTranslatingKeys, [key]: true }
          }
        })
      },
      onItemReady: (key, entry, completed, total) => {
        if (signal.aborted) return
        succeededCount++
        consecutiveErrors = 0
        set((state) => {
          const nextQueued = { ...state.discoveryQueuedKeys }
          const nextTranslating = { ...state.discoveryTranslatingKeys }
          delete nextQueued[key]
          delete nextTranslating[key]
          return {
            discoveryTranslations: { ...state.discoveryTranslations, [key]: entry },
            discoveryQueuedKeys: nextQueued,
            discoveryTranslatingKeys: nextTranslating,
            discoveryQueueProgress:
              activeDiscoveryQueueSignal === signal ? { completed, total } : state.discoveryQueueProgress
          }
        })
      },
      onItemError: (key, err, completed, total) => {
        if (signal.aborted) return
        consecutiveErrors++
        lastErrorMessage = err instanceof Error ? err.message : '翻译论文标题与摘要失败'
        set((state) => {
          const nextQueued = { ...state.discoveryQueuedKeys }
          const nextTranslating = { ...state.discoveryTranslatingKeys }
          delete nextQueued[key]
          delete nextTranslating[key]
          return {
            discoveryQueuedKeys: nextQueued,
            discoveryTranslatingKeys: nextTranslating,
            discoveryQueueProgress:
              activeDiscoveryQueueSignal === signal ? { completed, total } : state.discoveryQueueProgress
          }
        })
        if (!silentError && !firstErrorShown && consecutiveErrors >= 3) {
          firstErrorShown = true
          get().showToast(lastErrorMessage, 'error')
        }
      }
    })

    if (!signal.aborted && !silentError && !firstErrorShown && succeededCount === 0 && lastErrorMessage) {
      get().showToast(lastErrorMessage, 'error')
    }

    if (activeDiscoveryQueueSignal === signal) {
      activeDiscoveryQueueSignal = null
      set({
        discoveryQueuedKeys: {},
        discoveryTranslatingKeys: {},
        discoveryQueueProgress: null
      })
    }
  },

  translateSingleDiscoveryItem: async (item) => {
    if (!get().appSettings.enabledExtensions['discovery-translate']) return
    if (get().discoveryTranslations[item.key] || get().discoveryTranslatingKeys[item.key]) return

    const cached = await get().hydrateCachedDiscoveryTranslations([item.key])
    if (cached[item.key]) return

    set((state) => {
      const nextQueued = { ...state.discoveryQueuedKeys }
      delete nextQueued[item.key]
      return {
        discoveryQueuedKeys: nextQueued,
        discoveryTranslatingKeys: { ...state.discoveryTranslatingKeys, [item.key]: true }
      }
    })
    try {
      const entries = await window.api.discoveryTranslate.translateBatch([item])
      const hit = entries.find((e) => e.key === item.key) ?? entries[0]
      if (hit) {
        set((state) => ({
          discoveryTranslations: { ...state.discoveryTranslations, [item.key]: hit }
        }))
      } else {
        get().showToast('未能获取有效译文，请稍后重试', 'error')
      }
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '翻译标题与摘要失败', 'error')
    } finally {
      set((state) => {
        const nextTranslating = { ...state.discoveryTranslatingKeys }
        delete nextTranslating[item.key]
        return { discoveryTranslatingKeys: nextTranslating }
      })
    }
  },

  cancelDiscoveryTranslations: () => {
    if (activeDiscoveryQueueSignal) {
      activeDiscoveryQueueSignal.aborted = true
      activeDiscoveryQueueSignal = null
    }
    set({
      discoveryQueuedKeys: {},
      discoveryTranslatingKeys: {},
      discoveryQueueProgress: null
    })
  }
}))
