import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  Download,
  ExternalLink,
  EyeOff,
  Flame,
  FolderHeart,
  Globe,
  KeyRound,
  Languages,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  X
} from 'lucide-react'
import type {
  DiscoveryPaperItem,
  PaperRecord,
  ProjectRecord,
  ScholarInboxDismissMode,
  ScholarInboxPluginConfig,
  ScholarInboxSearchMode,
  ScholarInboxSortMode,
  ScholarInboxTabId,
  ScholarInboxTimeWindow
} from '@shared/types'
import {
  createTabRequestGuard,
  resolvePaperLibraryStatus
} from '@shared/scholar-inbox-guard'
export { resolvePaperLibraryStatus }
import { useAppStore } from '../../store/useAppStore'

const TRENDING_CATEGORIES = [
  { value: 'ALL', label: '全部分类' },
  { value: 'CS', label: '计算机 CS' },
  { value: 'cs.LG', label: '机器学习 LG' },
  { value: 'cs.CV', label: '计算机视觉 CV' },
  { value: 'cs.CL', label: '自然语言 CL' },
  { value: 'cs.AI', label: '人工智能 AI' },
  { value: 'cs.RO', label: '机器人 RO' }
] as const

const TRENDING_DAYS = [
  { value: 7, label: '近 7 天' },
  { value: 14, label: '近 14 天' },
  { value: 30, label: '近 30 天' }
] as const

const ALIGNED_WINDOWS: Array<{ id: ScholarInboxTimeWindow; label: string }> = [
  { id: '6m', label: '近半年' },
  { id: '1y', label: '近一年' },
  { id: 'all', label: '不限' }
]

const SUB_TABS: Array<{ id: ScholarInboxTabId; label: string }> = [
  { id: 'digest', label: '每日推荐' },
  { id: 'aligned', label: '贴合近读' },
  { id: 'trending', label: '热门' },
  { id: 'collections', label: '书签合集' },
  { id: 'search', label: '站内搜索' }
]

const ALL_TAB_IDS: readonly ScholarInboxTabId[] = [
  'digest',
  'aligned',
  'trending',
  'collections',
  'search'
]

function makeInitialTabMap<T>(value: T): Record<ScholarInboxTabId, T> {
  return {
    digest: value,
    aligned: value,
    trending: value,
    collections: value,
    search: value
  }
}

function isSessionExpiredErrorMessage(msg: string): boolean {
  return /未登录|会话已过期|会话已失效|401/.test(msg)
}

/** Converts MM-DD-YYYY (Scholar Inbox API) <-> YYYY-MM-DD (HTML date input) */
function mmddyyyyToIso(mmddyyyy: string): string {
  const m = mmddyyyy.match(/^(\d{2})-(\d{2})-(\d{4})$/)
  if (!m) return ''
  return `${m[3]}-${m[1]}-${m[2]}`
}

function isoToMmddyyyy(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return ''
  return `${m[2]}-${m[3]}-${m[1]}`
}

function shiftMmddyyyy(baseMmddyyyy: string | null, deltaDays: number): string {
  let baseDate: Date
  if (baseMmddyyyy && /^\d{2}-\d{2}-\d{4}$/.test(baseMmddyyyy)) {
    const [mm, dd, yyyy] = baseMmddyyyy.split('-').map((n) => Number.parseInt(n, 10))
    baseDate = new Date(yyyy, mm - 1, dd)
  } else {
    baseDate = new Date()
  }
  baseDate.setDate(baseDate.getDate() + deltaDays)
  const mm = String(baseDate.getMonth() + 1).padStart(2, '0')
  const dd = String(baseDate.getDate()).padStart(2, '0')
  const yyyy = baseDate.getFullYear()
  return `${mm}-${dd}-${yyyy}`
}

function formatRelevanceBadge(item: DiscoveryPaperItem, tab: ScholarInboxTabId): string | null {
  if (tab === 'trending' && typeof item.hypeScore === 'number' && Number.isFinite(item.hypeScore)) {
    return `热度 ${item.hypeScore >= 10 ? Math.round(item.hypeScore) : item.hypeScore.toFixed(1)}`
  }
  if (typeof item.relevanceScore === 'number' && Number.isFinite(item.relevanceScore)) {
    if (item.relevanceScore > 0 && item.relevanceScore <= 1) {
      return `匹配 ${Math.round(item.relevanceScore * 100)}%`
    }
    if (item.relevanceScore > 1 && item.relevanceScore <= 100) {
      return `匹配 ${Math.round(item.relevanceScore)}%`
    }
    return `评分 ${item.relevanceScore.toFixed(1)}`
  }
  if (typeof item.recentMatchScore === 'number' && item.recentMatchScore >= 0.12) {
    return `近读 ${Math.round(Math.min(0.99, item.recentMatchScore) * 100)}%`
  }
  return null
}

interface ScholarInboxPanelProps {
  open: boolean
  activeProject: ProjectRecord | null
  activeFolderId: string | null
  onCloseModal: () => void
  onRequestBabelDocImport: (item: DiscoveryPaperItem) => void
  onSubPopoverChange?: (hasOpenPopover: boolean) => void
}

export const ScholarInboxPanel: React.FC<ScholarInboxPanelProps> = ({
  open,
  activeProject,
  activeFolderId,
  onCloseModal,
  onRequestBabelDocImport,
  onSubPopoverChange
}) => {
  const {
    papers,
    appSettings,
    refreshPapers,
    openPaper,
    showToast,
    scholarInboxSession,
    setScholarInboxSession,
    discoveryTranslations,
    discoveryQueuedKeys,
    discoveryTranslatingKeys,
    discoveryQueueProgress,
    hydrateCachedDiscoveryTranslations,
    enqueueDiscoveryTranslations,
    translateSingleDiscoveryItem,
    cancelDiscoveryTranslations
  } = useAppStore()

  const discoveryTranslateEnabled = Boolean(
    appSettings.enabledExtensions['discovery-translate']
  )
  const babeldocEnabled = Boolean(appSettings.enabledExtensions['babeldoc-translate'])

  const {
    status,
    activeTab,
    digestDate,
    digestResolvedDate,
    digestSortMode,
    digestLoaded,
    digestItems,
    digestWarnings,
    alignedLoaded,
    alignedScopeKey,
    alignedTimeWindow,
    alignedItems,
    alignedWarnings,
    alignedAnchor,
    excludedSeedIds,
    trendingCategory,
    trendingDays,
    trendingSortMode,
    trendingLoaded,
    trendingItems,
    trendingWarnings,
    collectionsLoaded,
    collections,
    selectedCollectionId,
    collectionItems,
    collectionWarnings,
    searchQuery,
    searchMode,
    searchHasSearched,
    searchItems,
    searchWarnings
  } = scholarInboxSession

  const [pluginConfig, setPluginConfig] = useState<ScholarInboxPluginConfig>({
    autoBookmarkOnImport: true,
    alignedRankingMode: 'freshness-boost'
  })
  const [checkingStatus, setCheckingStatus] = useState(false)
  const [loggingInWindow, setLoggingInWindow] = useState(false)
  const [showMagicInput, setShowMagicInput] = useState(false)
  const [magicLinkDraft, setMagicLinkDraft] = useState('')
  const [bindingMagicLink, setBindingMagicLink] = useState(false)
  const [loadingByTab, setLoadingByTab] = useState<Record<ScholarInboxTabId, boolean>>(() =>
    makeInitialTabMap(false)
  )
  const [errorByTab, setErrorByTab] = useState<Record<ScholarInboxTabId, string | null>>(() =>
    makeInitialTabMap(null)
  )
  const [syncingCloud, setSyncingCloud] = useState(false)
  const [importingKey, setImportingKey] = useState<string | null>(null)
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const [bookmarkBusyKey, setBookmarkBusyKey] = useState<string | null>(null)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [showOriginalKeys, setShowOriginalKeys] = useState<Set<string>>(() => new Set())

  // Lightweight Popovers: Anchor seed adjustment & 2-option Dismiss menu
  const [anchorPopoverOpen, setAnchorPopoverOpen] = useState(false)
  const [draftExcludedSeeds, setDraftExcludedSeeds] = useState<string[]>([])
  const [dismissMenuKey, setDismissMenuKey] = useState<string | null>(null)

  const anchorPopoverRef = useRef<HTMLDivElement | null>(null)
  const dismissMenuRef = useRef<HTMLDivElement | null>(null)
  const dateInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const currentProjectId = activeProject?.id ?? null
  const currentFolderId = activeProject ? activeFolderId : null
  const currentScopeKey = currentProjectId ?? '__root__'

  // Per-tab request sequence guard + live view ref to prevent stale overwrites & queue hijacking
  const guardRef = useRef(createTabRequestGuard<ScholarInboxTabId>(ALL_TAB_IDS))
  const mountedRef = useRef(true)
  const activeViewRef = useRef({
    open,
    activeTab,
    scopeKey: currentScopeKey
  })
  activeViewRef.current = {
    open,
    activeTab,
    scopeKey: currentScopeKey
  }

  useEffect(() => {
    mountedRef.current = true
    const guard = guardRef.current
    return () => {
      mountedRef.current = false
      guard.invalidateAll()
      cancelDiscoveryTranslations()
    }
  }, [cancelDiscoveryTranslations])

  useEffect(() => {
    if (!open) {
      guardRef.current.invalidateAll()
      setLoadingByTab(makeInitialTabMap(false))
    }
  }, [open])

  const loading = loadingByTab[activeTab]
  const error = errorByTab[activeTab]

  const setTabLoading = useCallback((tab: ScholarInboxTabId, value: boolean) => {
    if (!mountedRef.current) return
    setLoadingByTab((prev) => (prev[tab] === value ? prev : { ...prev, [tab]: value }))
  }, [])

  const setTabError = useCallback((tab: ScholarInboxTabId, value: string | null) => {
    if (!mountedRef.current) return
    setErrorByTab((prev) => (prev[tab] === value ? prev : { ...prev, [tab]: value }))
  }, [])

  useEffect(() => {
    onSubPopoverChange?.(anchorPopoverOpen || dismissMenuKey !== null)
  }, [anchorPopoverOpen, dismissMenuKey, onSubPopoverChange])

  // Close popovers on Esc (without closing parent Discovery modal) or outside click
  useEffect(() => {
    if (!anchorPopoverOpen && !dismissMenuKey) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setAnchorPopoverOpen(false)
        setDismissMenuKey(null)
      }
    }
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (anchorPopoverOpen && anchorPopoverRef.current && !anchorPopoverRef.current.contains(target)) {
        setAnchorPopoverOpen(false)
      }
      if (dismissMenuKey && dismissMenuRef.current && !dismissMenuRef.current.contains(target)) {
        setDismissMenuKey(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousedown', onMouseDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousedown', onMouseDown, true)
    }
  }, [anchorPopoverOpen, dismissMenuKey])

  const activeItems = useMemo(() => {
    switch (activeTab) {
      case 'digest':
        return digestItems
      case 'aligned':
        return alignedItems
      case 'trending':
        return trendingItems
      case 'collections':
        return collectionItems
      case 'search':
        return searchItems
    }
  }, [activeTab, digestItems, alignedItems, trendingItems, collectionItems, searchItems])

  const activeWarnings = useMemo(() => {
    switch (activeTab) {
      case 'digest':
        return digestWarnings
      case 'aligned':
        return alignedWarnings
      case 'trending':
        return trendingWarnings
      case 'collections':
        return collectionWarnings
      case 'search':
        return searchWarnings
    }
  }, [activeTab, digestWarnings, alignedWarnings, trendingWarnings, collectionWarnings, searchWarnings])

  const effectiveAlignedWindow: ScholarInboxTimeWindow =
    alignedTimeWindow ?? (pluginConfig.alignedRankingMode === 'semantic-equal' ? 'all' : '1y')

  const triggerAutoTranslateIfEnabled = useCallback(
    async (items: DiscoveryPaperItem[], tab: ScholarInboxTabId, seq: number) => {
      if (!discoveryTranslateEnabled || items.length === 0) return
      const isStillVisible = () =>
        mountedRef.current &&
        activeViewRef.current.open &&
        activeViewRef.current.activeTab === tab &&
        guardRef.current.isCurrent(tab, seq)

      if (!isStillVisible()) return
      void hydrateCachedDiscoveryTranslations(items.map((it) => it.key))
      try {
        const cfg = await window.api.discoveryTranslate?.getConfig?.()
        if (!isStillVisible()) return
        if (cfg?.autoTranslate) {
          setShowOriginalKeys((prev) => {
            const next = new Set(prev)
            items.forEach((it) => next.delete(it.key))
            return next
          })
          void enqueueDiscoveryTranslations(
            items.map((it) => ({ key: it.key, title: it.title, abstract: it.abstract })),
            { silentError: true, replaceQueue: true }
          )
        }
      } catch {
        // Ignore config check error
      }
    },
    [discoveryTranslateEnabled, enqueueDiscoveryTranslations, hydrateCachedDiscoveryTranslations]
  )

  const handleSessionExpired = useCallback(
    (message?: string) => {
      guardRef.current.invalidateAll()
      setLoadingByTab(makeInitialTabMap(false))
      setErrorByTab(makeInitialTabMap(null))
      setScholarInboxSession((prev) => ({
        status: {
          connected: false,
          accountLabel: prev.status?.accountLabel ?? null,
          updatedAt: prev.status?.updatedAt ?? null,
          lastError: message || '会话已过期，请重新登录'
        }
      }))
    },
    [setScholarInboxSession]
  )

  const loadDigest = useCallback(
    async (opts?: { date?: string; sortMode?: ScholarInboxSortMode; force?: boolean }) => {
      const targetDate = opts?.date !== undefined ? opts.date : digestDate
      const targetSort = opts?.sortMode ?? digestSortMode
      const seq = guardRef.current.next('digest')
      if (activeViewRef.current.activeTab === 'digest') {
        cancelDiscoveryTranslations()
      }
      // Update selected filter immediately so controls stay responsive during fetch
      setScholarInboxSession({ digestDate: targetDate, digestSortMode: targetSort })
      setTabLoading('digest', true)
      setTabError('digest', null)
      try {
        const res = await window.api.scholarInbox.getDigest({
          date: targetDate || null,
          sortMode: targetSort,
          projectId: currentProjectId,
          folderId: currentFolderId,
          excludedSeedIds
        })
        if (!mountedRef.current || !guardRef.current.isCurrent('digest', seq)) return
        if (res.sessionExpired) {
          handleSessionExpired(res.warnings[0])
          return
        }
        setScholarInboxSession({
          digestDate: targetDate,
          digestResolvedDate: res.date ?? (targetDate || null),
          digestSortMode: targetSort,
          digestLoaded: true,
          digestItems: res.items,
          digestWarnings: res.warnings,
          digestAnchor: res.anchorSummary ?? null
        })
        void triggerAutoTranslateIfEnabled(res.items, 'digest', seq)
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('digest', seq)) return
        const msg = err instanceof Error ? err.message : '拉取每日推荐失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('digest', msg)
        }
      } finally {
        if (mountedRef.current && guardRef.current.isCurrent('digest', seq)) {
          setTabLoading('digest', false)
        }
      }
    },
    [
      cancelDiscoveryTranslations,
      currentFolderId,
      currentProjectId,
      digestDate,
      digestSortMode,
      excludedSeedIds,
      handleSessionExpired,
      setScholarInboxSession,
      setTabError,
      setTabLoading,
      triggerAutoTranslateIfEnabled
    ]
  )

  const loadAligned = useCallback(
    async (opts?: { timeWindow?: ScholarInboxTimeWindow; nextExcludedIds?: string[] }) => {
      const targetWindow = opts?.timeWindow ?? effectiveAlignedWindow
      const targetExcluded = opts?.nextExcludedIds ?? excludedSeedIds
      const seq = guardRef.current.next('aligned')
      if (activeViewRef.current.activeTab === 'aligned') {
        cancelDiscoveryTranslations()
      }
      setScholarInboxSession({
        alignedTimeWindow: targetWindow,
        excludedSeedIds: targetExcluded
      })
      setTabLoading('aligned', true)
      setTabError('aligned', null)
      try {
        const res = await window.api.scholarInbox.getAligned({
          projectId: currentProjectId,
          folderId: currentFolderId,
          timeWindow: targetWindow,
          excludedSeedIds: targetExcluded
        })
        if (!mountedRef.current || !guardRef.current.isCurrent('aligned', seq)) return
        if (res.sessionExpired) {
          handleSessionExpired(res.warnings[0])
          return
        }
        setScholarInboxSession({
          alignedLoaded: true,
          alignedScopeKey: currentScopeKey,
          alignedTimeWindow: targetWindow,
          alignedItems: res.items,
          alignedWarnings: res.warnings,
          alignedAnchor: res.anchorSummary ?? null,
          excludedSeedIds: targetExcluded
        })
        void triggerAutoTranslateIfEnabled(res.items, 'aligned', seq)
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('aligned', seq)) return
        const msg = err instanceof Error ? err.message : '拉取近读对齐推荐失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('aligned', msg)
        }
      } finally {
        if (mountedRef.current && guardRef.current.isCurrent('aligned', seq)) {
          setTabLoading('aligned', false)
        }
      }
    },
    [
      cancelDiscoveryTranslations,
      currentFolderId,
      currentProjectId,
      currentScopeKey,
      effectiveAlignedWindow,
      excludedSeedIds,
      handleSessionExpired,
      setScholarInboxSession,
      setTabError,
      setTabLoading,
      triggerAutoTranslateIfEnabled
    ]
  )

  const loadTrending = useCallback(
    async (opts?: { category?: string; days?: number; sortMode?: ScholarInboxSortMode }) => {
      const targetCat = opts?.category ?? trendingCategory
      const targetDays = opts?.days ?? trendingDays
      const targetSort = opts?.sortMode ?? trendingSortMode
      const seq = guardRef.current.next('trending')
      if (activeViewRef.current.activeTab === 'trending') {
        cancelDiscoveryTranslations()
      }
      setScholarInboxSession({
        trendingCategory: targetCat,
        trendingDays: targetDays,
        trendingSortMode: targetSort
      })
      setTabLoading('trending', true)
      setTabError('trending', null)
      try {
        const res = await window.api.scholarInbox.getTrending({
          category: targetCat,
          days: targetDays,
          sortMode: targetSort,
          projectId: currentProjectId,
          folderId: currentFolderId,
          excludedSeedIds
        })
        if (!mountedRef.current || !guardRef.current.isCurrent('trending', seq)) return
        if (res.sessionExpired) {
          handleSessionExpired(res.warnings[0])
          return
        }
        setScholarInboxSession({
          trendingCategory: targetCat,
          trendingDays: targetDays,
          trendingSortMode: targetSort,
          trendingLoaded: true,
          trendingItems: res.items,
          trendingWarnings: res.warnings
        })
        void triggerAutoTranslateIfEnabled(res.items, 'trending', seq)
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('trending', seq)) return
        const msg = err instanceof Error ? err.message : '拉取热门趋势失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('trending', msg)
        }
      } finally {
        if (mountedRef.current && guardRef.current.isCurrent('trending', seq)) {
          setTabLoading('trending', false)
        }
      }
    },
    [
      cancelDiscoveryTranslations,
      currentFolderId,
      currentProjectId,
      excludedSeedIds,
      handleSessionExpired,
      setScholarInboxSession,
      setTabError,
      setTabLoading,
      trendingCategory,
      trendingDays,
      trendingSortMode,
      triggerAutoTranslateIfEnabled
    ]
  )

  const loadCollectionPapers = useCallback(
    async (collectionId: string, existingSeq?: number) => {
      const seq = existingSeq ?? guardRef.current.next('collections')
      if (activeViewRef.current.activeTab === 'collections') {
        cancelDiscoveryTranslations()
      }
      setTabLoading('collections', true)
      setTabError('collections', null)
      setScholarInboxSession({ selectedCollectionId: collectionId })
      try {
        const res = await window.api.scholarInbox.getCollectionPapers(collectionId)
        if (!mountedRef.current || !guardRef.current.isCurrent('collections', seq)) return
        if (res.sessionExpired) {
          handleSessionExpired(res.warnings[0])
          return
        }
        setScholarInboxSession({
          selectedCollectionId: collectionId,
          collectionItems: res.items,
          collectionWarnings: res.warnings
        })
        void triggerAutoTranslateIfEnabled(res.items, 'collections', seq)
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('collections', seq)) return
        const msg = err instanceof Error ? err.message : '拉取合集论文失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('collections', msg)
        }
      } finally {
        if (mountedRef.current && guardRef.current.isCurrent('collections', seq)) {
          setTabLoading('collections', false)
        }
      }
    },
    [
      cancelDiscoveryTranslations,
      handleSessionExpired,
      setScholarInboxSession,
      setTabError,
      setTabLoading,
      triggerAutoTranslateIfEnabled
    ]
  )

  const loadCollections = useCallback(
    async (autoLoadFirst = true) => {
      const seq = guardRef.current.next('collections')
      setTabLoading('collections', true)
      setTabError('collections', null)
      try {
        const cols = await window.api.scholarInbox.listCollections()
        if (!mountedRef.current || !guardRef.current.isCurrent('collections', seq)) return
        const targetId =
          selectedCollectionId && cols.some((c) => c.id === selectedCollectionId)
            ? selectedCollectionId
            : (cols[0]?.id ?? null)
        setScholarInboxSession({
          collectionsLoaded: true,
          collections: cols,
          selectedCollectionId: targetId
        })
        if (autoLoadFirst && targetId) {
          await loadCollectionPapers(targetId, seq)
        } else if (mountedRef.current && guardRef.current.isCurrent('collections', seq)) {
          setTabLoading('collections', false)
        }
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('collections', seq)) return
        const msg = err instanceof Error ? err.message : '加载书签与合集失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('collections', msg)
          setTabLoading('collections', false)
        }
      }
    },
    [
      handleSessionExpired,
      loadCollectionPapers,
      selectedCollectionId,
      setScholarInboxSession,
      setTabError,
      setTabLoading
    ]
  )

  const runSearch = useCallback(
    async (nextQuery = searchQuery, nextMode: ScholarInboxSearchMode = searchMode) => {
      const trimmed = nextQuery.trim()
      if (!trimmed) return
      const seq = guardRef.current.next('search')
      if (activeViewRef.current.activeTab === 'search') {
        cancelDiscoveryTranslations()
      }
      setTabLoading('search', true)
      setTabError('search', null)
      setScholarInboxSession({
        searchQuery: nextQuery,
        searchMode: nextMode,
        searchHasSearched: true
      })
      try {
        const res = await window.api.scholarInbox.search({
          query: trimmed,
          mode: nextMode,
          limit: 24,
          projectId: currentProjectId,
          folderId: currentFolderId,
          excludedSeedIds
        })
        if (!mountedRef.current || !guardRef.current.isCurrent('search', seq)) return
        if (res.sessionExpired) {
          handleSessionExpired(res.warnings[0])
          return
        }
        setScholarInboxSession({
          searchItems: res.items,
          searchWarnings: res.warnings
        })
        void triggerAutoTranslateIfEnabled(res.items, 'search', seq)
      } catch (err) {
        if (!mountedRef.current || !guardRef.current.isCurrent('search', seq)) return
        const msg = err instanceof Error ? err.message : 'Scholar Inbox 检索失败'
        if (isSessionExpiredErrorMessage(msg)) {
          handleSessionExpired(msg)
        } else {
          setTabError('search', msg)
        }
      } finally {
        if (mountedRef.current && guardRef.current.isCurrent('search', seq)) {
          setTabLoading('search', false)
        }
      }
    },
    [
      cancelDiscoveryTranslations,
      currentFolderId,
      currentProjectId,
      excludedSeedIds,
      handleSessionExpired,
      searchMode,
      searchQuery,
      setScholarInboxSession,
      setTabError,
      setTabLoading,
      triggerAutoTranslateIfEnabled
    ]
  )

  // Load config & status when panel opens
  useEffect(() => {
    if (!open) return
    let alive = true
    const init = async () => {
      try {
        const cfg = await window.api.scholarInbox?.getConfig?.()
        if (alive && cfg) setPluginConfig(cfg)
      } catch {
        // Use defaults
      }
      if (!status) {
        setCheckingStatus(true)
        try {
          const st = await window.api.scholarInbox.getStatus(false)
          if (alive) {
            setScholarInboxSession({ status: st })
          }
        } catch {
          // Ignore
        } finally {
          if (alive) setCheckingStatus(false)
        }
      }
    }
    void init()
    return () => {
      alive = false
    }
  }, [open, status, setScholarInboxSession])

  // Auto-load initial tab data once connected (per-tab isolated, never loops on error!)
  useEffect(() => {
    if (!open || !status?.connected) return
    if (loadingByTab[activeTab] || errorByTab[activeTab]) return

    if (activeTab === 'digest' && !digestLoaded) {
      void loadDigest()
    } else if (
      activeTab === 'aligned' &&
      (!alignedLoaded || alignedScopeKey !== currentScopeKey)
    ) {
      void loadAligned()
    } else if (activeTab === 'trending' && !trendingLoaded) {
      void loadTrending()
    } else if (activeTab === 'collections' && !collectionsLoaded) {
      void loadCollections(true)
    }
  }, [
    open,
    status?.connected,
    activeTab,
    digestLoaded,
    alignedLoaded,
    alignedScopeKey,
    currentScopeKey,
    trendingLoaded,
    collectionsLoaded,
    loadingByTab,
    errorByTab,
    loadDigest,
    loadAligned,
    loadTrending,
    loadCollections
  ])

  // Hydrate cached translations for currently visible list
  useEffect(() => {
    if (!open || !discoveryTranslateEnabled || activeItems.length === 0) return
    void hydrateCachedDiscoveryTranslations(activeItems.map((it) => it.key))
  }, [open, discoveryTranslateEnabled, activeItems, hydrateCachedDiscoveryTranslations])

  const handleOpenLoginWindow = async () => {
    setLoggingInWindow(true)
    setErrorByTab(makeInitialTabMap(null))
    try {
      const res = await window.api.scholarInbox.openLoginWindow()
      if (res.ok) {
        guardRef.current.invalidateAll()
        setLoadingByTab(makeInitialTabMap(false))
        setScholarInboxSession({
          status: res.status,
          digestLoaded: false,
          alignedLoaded: false,
          trendingLoaded: false,
          collectionsLoaded: false
        })
        showToast(res.message || '已连接 Scholar Inbox', 'success')
      } else if (!res.canceled) {
        showToast(res.message || '登录未完成，请重试', 'error')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打开登录窗口失败', 'error')
    } finally {
      setLoggingInWindow(false)
    }
  }

  const handleBindMagicLink = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!magicLinkDraft.trim() || bindingMagicLink) return
    setBindingMagicLink(true)
    setErrorByTab(makeInitialTabMap(null))
    try {
      const res = await window.api.scholarInbox.loginWithMagicLink(magicLinkDraft.trim())
      setMagicLinkDraft('')
      setShowMagicInput(false)
      guardRef.current.invalidateAll()
      setLoadingByTab(makeInitialTabMap(false))
      setScholarInboxSession({
        status: res.status,
        digestLoaded: false,
        alignedLoaded: false,
        trendingLoaded: false,
        collectionsLoaded: false
      })
      showToast(res.message || 'Scholar Inbox 绑定成功', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Magic Link 登录失败', 'error')
    } finally {
      setBindingMagicLink(false)
    }
  }

  const handleLogout = async () => {
    guardRef.current.invalidateAll()
    cancelDiscoveryTranslations()
    setLoadingByTab(makeInitialTabMap(false))
    setErrorByTab(makeInitialTabMap(null))
    const st = await window.api.scholarInbox.logout()
    setScholarInboxSession({
      status: st,
      digestLoaded: false,
      digestItems: [],
      alignedLoaded: false,
      alignedItems: [],
      trendingLoaded: false,
      trendingItems: [],
      collectionsLoaded: false,
      collections: [],
      collectionItems: [],
      searchItems: []
    })
    showToast('已退出 Scholar Inbox 登录', 'info')
  }

  const handleSwitchSubTab = (tab: ScholarInboxTabId) => {
    if (tab === activeTab) return
    cancelDiscoveryTranslations()
    setDismissMenuKey(null)
    setAnchorPopoverOpen(false)
    setScholarInboxSession({ activeTab: tab })
    if (tab === 'search') {
      setTimeout(() => searchInputRef.current?.focus(), 30)
    }
  }

  const handleSyncRecentCollection = async () => {
    if (syncingCloud) return
    const seq = guardRef.current.next('aligned')
    const syncScope = currentScopeKey
    setSyncingCloud(true)
    setTabError('aligned', null)
    try {
      const res = await window.api.scholarInbox.syncRecentCollection({
        projectId: currentProjectId,
        folderId: currentFolderId,
        timeWindow: effectiveAlignedWindow,
        excludedSeedIds
      })
      showToast(
        `已同步至云端合集「${res.collectionName}」（匹配 ${res.matchedCount}/${res.totalSeeds} 篇，新增 ${res.addedCount} 篇，云端推荐 ${res.items.length} 篇）`,
        'success'
      )
      setScholarInboxSession({ collectionsLoaded: false })
      if (
        !mountedRef.current ||
        !guardRef.current.isCurrent('aligned', seq) ||
        activeViewRef.current.scopeKey !== syncScope
      ) {
        return
      }
      // Functional store update avoids clobbering concurrent state
      let mergedResult: DiscoveryPaperItem[] = []
      setScholarInboxSession((prev) => {
        const mergedMap = new Map<string, DiscoveryPaperItem>()
        for (const it of res.items) mergedMap.set(it.key, it)
        for (const it of prev.alignedItems) {
          if (!mergedMap.has(it.key)) mergedMap.set(it.key, it)
        }
        mergedResult = Array.from(mergedMap.values())
        return {
          alignedLoaded: true,
          alignedItems: mergedResult,
          alignedWarnings: res.warnings,
          alignedAnchor: res.anchorSummary ?? prev.alignedAnchor
        }
      })
      void triggerAutoTranslateIfEnabled(mergedResult, 'aligned', seq)
    } catch (err) {
      const msg = err instanceof Error ? err.message : '同步云端合集失败'
      if (isSessionExpiredErrorMessage(msg)) {
        handleSessionExpired(msg)
      } else {
        showToast(msg, 'error')
      }
    } finally {
      if (mountedRef.current) {
        setSyncingCloud(false)
      }
    }
  }

  const updateItemAcrossLists = useCallback(
    (key: string, updater: (it: DiscoveryPaperItem) => DiscoveryPaperItem | null) => {
      const mapList = (list: DiscoveryPaperItem[]) => {
        const next: DiscoveryPaperItem[] = []
        for (const it of list) {
          if (it.key !== key) {
            next.push(it)
          } else {
            const updated = updater(it)
            if (updated) next.push(updated)
          }
        }
        return next
      }
      setScholarInboxSession((prev) => ({
        digestItems: mapList(prev.digestItems),
        alignedItems: mapList(prev.alignedItems),
        trendingItems: mapList(prev.trendingItems),
        collectionItems: mapList(prev.collectionItems),
        searchItems: mapList(prev.searchItems)
      }))
    },
    [setScholarInboxSession]
  )

  const handleToggleBookmark = async (item: DiscoveryPaperItem) => {
    if (!item.scholarInboxId || bookmarkBusyKey === item.key) return
    const nextBookmarked = !item.bookmarked
    setBookmarkBusyKey(item.key)
    updateItemAcrossLists(item.key, (it) => ({ ...it, bookmarked: nextBookmarked }))
    try {
      await window.api.scholarInbox.toggleBookmark(item.scholarInboxId, nextBookmarked)
      setScholarInboxSession({ collectionsLoaded: false })
      showToast(nextBookmarked ? '已收藏到 Scholar Inbox 书签' : '已取消云端书签', 'success')
    } catch (err) {
      // Roll back optimistic update
      updateItemAcrossLists(item.key, (it) => ({ ...it, bookmarked: !nextBookmarked }))
      showToast(err instanceof Error ? err.message : '同步书签失败', 'error')
    } finally {
      setBookmarkBusyKey(null)
    }
  }

  const maybeAutoBookmarkAfterImport = async (item: DiscoveryPaperItem) => {
    if (!pluginConfig.autoBookmarkOnImport || !item.scholarInboxId || item.bookmarked) return
    try {
      await window.api.scholarInbox.toggleBookmark(item.scholarInboxId, true)
      updateItemAcrossLists(item.key, (it) => ({ ...it, bookmarked: true }))
      setScholarInboxSession({ collectionsLoaded: false })
    } catch {
      // Non-blocking: never fail import because of optional cloud bookmark sync
    }
  }

  const handleImportItem = async (item: DiscoveryPaperItem) => {
    setImportingKey(item.key)
    try {
      const res = await window.api.papers.importDiscovered(
        item,
        currentProjectId,
        currentFolderId
      )
      if (res.duplicate && res.existingPaper) {
        showToast(res.message ?? `文献「${res.existingPaper.title}」已在当前文件夹中`, 'info')
        return
      }
      if (res.paper) {
        await refreshPapers()
        showToast(
          activeProject
            ? `已导入「${res.paper.title.slice(0, 32)}」到「${activeProject.name}」`
            : `已导入「${res.paper.title.slice(0, 36)}」`,
          'success'
        )
        void maybeAutoBookmarkAfterImport(item)
      } else if (res.requiresLocalPdf) {
        showToast(
          res.message ?? '该文献暂无开放 PDF 直链，可点击右侧原文链接下载后手动导入',
          'info'
        )
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入文献失败', 'error')
    } finally {
      setImportingKey(null)
    }
  }

  const handleDownloadPdf = async (item: DiscoveryPaperItem) => {
    setDownloadingKey(item.key)
    try {
      const res = await window.api.papers.downloadDiscoveredPdf(item)
      if (!res.canceled && res.filePath) {
        showToast(`已下载 PDF 至 ${res.filePath}`, 'success')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '下载 PDF 失败', 'error')
    } finally {
      setDownloadingKey(null)
    }
  }

  const handleDismissPaper = async (item: DiscoveryPaperItem, mode: ScholarInboxDismissMode) => {
    setDismissMenuKey(null)
    updateItemAcrossLists(item.key, () => null)
    try {
      await window.api.scholarInbox.dismissPaper({
        item,
        mode,
        projectId: currentProjectId,
        folderId: currentFolderId,
        excludedSeedIds
      })
      showToast(
        mode === 'hide-and-downrank'
          ? '已隐藏此篇并在当前项目减少同类推荐（可在插件设置中管理）'
          : '已隐藏此篇论文',
        'info'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '记录隐藏失败', 'error')
    }
  }

  const handleToggleItemTranslation = async (item: DiscoveryPaperItem) => {
    if (!discoveryTranslateEnabled) return
    if (discoveryTranslations[item.key]) {
      setShowOriginalKeys((prev) => {
        const next = new Set(prev)
        if (next.has(item.key)) next.delete(item.key)
        else next.add(item.key)
        return next
      })
      return
    }
    setShowOriginalKeys((prev) => {
      const next = new Set(prev)
      next.delete(item.key)
      return next
    })
    void translateSingleDiscoveryItem({
      key: item.key,
      title: item.title,
      abstract: item.abstract
    })
  }

  const queueCurrentBatchTranslation = () => {
    if (!discoveryTranslateEnabled || activeItems.length === 0) return
    setShowOriginalKeys((prev) => {
      const next = new Set(prev)
      activeItems.forEach((it) => next.delete(it.key))
      return next
    })
    void enqueueDiscoveryTranslations(
      activeItems.map((it) => ({ key: it.key, title: it.title, abstract: it.abstract })),
      { silentError: false, replaceQueue: true }
    )
  }

  const handleRefreshCurrentTab = () => {
    if (activeTab === 'digest') void loadDigest({ force: true })
    else if (activeTab === 'aligned') void loadAligned()
    else if (activeTab === 'trending') void loadTrending()
    else if (activeTab === 'collections') void loadCollections(true)
    else if (activeTab === 'search' && searchQuery.trim()) void runSearch()
  }

  const isQueueRunningForThisList = Boolean(
    discoveryQueueProgress &&
      activeItems.some(
        (it) => Boolean(discoveryQueuedKeys[it.key]) || Boolean(discoveryTranslatingKeys[it.key])
      )
  )

  // ---- Unauthenticated onboarding state (Decision #4) ----
  if (checkingStatus) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-apple-window text-[13px] text-apple-label-secondary">
        <Loader2 className="mb-2 h-5 w-5 animate-spin" />
        正在检查 Scholar Inbox 连接状态...
      </div>
    )
  }

  if (!status?.connected) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-apple-window px-6 py-10 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-apple-accent-soft text-apple-accent-text">
          <Sparkles className="h-6 w-6" />
        </div>
        <h3 className="text-[15.5px] font-semibold tracking-[-0.015em] text-apple-primary">
          连接 Scholar Inbox
        </h3>
        <p className="mt-1.5 max-w-md text-[12.5px] leading-relaxed text-apple-label-secondary">
          浏览每日个性化论文推荐、自动对齐近期精读方向、同步书签与合集并一键导入本地文献库。会话凭证仅经本机加密保存在 <span className="font-mono">data/</span> 中。
        </p>

        {status?.lastError && (
          <div className="mt-3 rounded-full bg-apple-warning-soft px-3.5 py-1 text-[11.5px] text-apple-primary">
            {status.lastError}
          </div>
        )}

        <div className="mt-5 flex flex-col items-center gap-2.5">
          <button
            type="button"
            disabled={loggingInWindow}
            onClick={() => void handleOpenLoginWindow()}
            className="apple-btn-primary flex h-9 items-center gap-2 rounded-full px-5 text-[13px] font-medium disabled:opacity-50"
          >
            {loggingInWindow ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Globe className="h-4 w-4" />
            )}
            {loggingInWindow ? '等待完成登录...' : '打开官方登录窗口'}
          </button>

          <button
            type="button"
            onClick={() => setShowMagicInput((v) => !v)}
            className="flex items-center gap-1 text-[12px] text-apple-label-secondary transition hover:text-apple-accent-text"
          >
            <KeyRound className="h-3.5 w-3.5" />
            {showMagicInput ? '收起 Magic Link 登录' : '或粘贴 Magic Login Link 登录'}
          </button>
        </div>

        {showMagicInput && (
          <form
            onSubmit={(e) => void handleBindMagicLink(e)}
            className="mt-3.5 flex w-full max-w-md items-center gap-2"
          >
            <input
              type="password"
              value={magicLinkDraft}
              onChange={(e) => setMagicLinkDraft(e.target.value)}
              placeholder="粘贴含 sha_key= 的 Scholar Inbox 登录链接..."
              className="apple-input h-8 min-w-0 flex-1 rounded-full px-3.5 font-mono text-[12px]"
            />
            <button
              type="submit"
              disabled={!magicLinkDraft.trim() || bindingMagicLink}
              className="apple-btn-primary flex h-8 shrink-0 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
            >
              {bindingMagicLink && <Loader2 className="h-3 w-3 animate-spin" />}
              绑定
            </button>
          </form>
        )}
      </div>
    )
  }

  // ---- Connected Workspace ----
  const activeSeedsCount = alignedAnchor
    ? alignedAnchor.seeds.filter((s) => !s.excluded).length
    : 0
  const dateDisplayLabel = digestDate
    ? mmddyyyyToIso(digestDate) || digestDate
    : digestResolvedDate
      ? `最新 (${mmddyyyyToIso(digestResolvedDate) || digestResolvedDate})`
      : '最新'

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-apple-window">
      {/* Single-row lightweight secondary navigation + contextual inline controls (Decision #5) */}
      <div className="shrink-0 border-b border-apple-separator bg-apple-window px-5">
        <div className="flex flex-wrap items-center justify-between gap-2 py-2">
          {/* Left: Minimal underline text tabs */}
          <div className="flex items-center gap-4">
            {SUB_TABS.map((tab) => {
              const active = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleSwitchSubTab(tab.id)}
                  className={`relative py-1 text-[12.5px] font-medium transition ${
                    active
                      ? 'text-apple-primary'
                      : 'text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  {tab.label}
                  {active && (
                    <span className="absolute inset-x-0 -bottom-[9px] h-[2px] rounded-full bg-apple-accent" />
                  )}
                </button>
              )
            })}
          </div>

          {/* Right: 1-2 contextual compact controls + Translate + Refresh + Account */}
          <div className="flex flex-wrap items-center gap-1.5">
            {activeTab === 'digest' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const next: ScholarInboxSortMode =
                      digestSortMode === 'aligned' ? 'cloud' : 'aligned'
                    void loadDigest({ sortMode: next })
                  }}
                  title="切换「近读融合排序」与「Scholar Inbox 云端原序」"
                  className={`flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition ${
                    digestSortMode === 'aligned'
                      ? 'bg-apple-accent-soft text-apple-accent-text'
                      : 'bg-apple-fill-tertiary text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  <Sparkles className="h-3 w-3" />
                  {digestSortMode === 'aligned' ? '近读优先' : '云端原序'}
                </button>

                <div className="flex h-7 items-center rounded-full bg-apple-fill-tertiary px-1 text-[11.5px] text-apple-primary">
                  <button
                    type="button"
                    onClick={() => {
                      const prevDate = shiftMmddyyyy(digestDate || digestResolvedDate, -1)
                      void loadDigest({ date: prevDate })
                    }}
                    title="前一天"
                    aria-label="前一天"
                    className="flex h-5 w-5 items-center justify-center rounded-full text-apple-label-secondary hover:bg-apple-hover hover:text-apple-primary"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (dateInputRef.current?.showPicker) {
                        dateInputRef.current.showPicker()
                      } else {
                        dateInputRef.current?.focus()
                      }
                    }}
                    title="选择日期（清空恢复最新）"
                    className="relative px-1.5 font-mono text-[11px] tabular-nums text-apple-primary hover:text-apple-accent-text"
                  >
                    {dateDisplayLabel}
                    <input
                      ref={dateInputRef}
                      type="date"
                      value={digestDate ? mmddyyyyToIso(digestDate) : ''}
                      onChange={(e) => {
                        const iso = e.target.value
                        void loadDigest({ date: iso ? isoToMmddyyyy(iso) : '' })
                      }}
                      className="pointer-events-none absolute inset-0 opacity-0"
                    />
                  </button>
                  {digestDate && (
                    <button
                      type="button"
                      onClick={() => void loadDigest({ date: '' })}
                      title="回到最新一期"
                      aria-label="回到最新一期"
                      className="flex h-4 w-4 items-center justify-center rounded-full text-apple-label-tertiary hover:text-apple-primary"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const nextDate = shiftMmddyyyy(digestDate || digestResolvedDate, 1)
                      void loadDigest({ date: nextDate })
                    }}
                    title="后一天"
                    aria-label="后一天"
                    className="flex h-5 w-5 items-center justify-center rounded-full text-apple-label-secondary hover:bg-apple-hover hover:text-apple-primary"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </>
            )}

            {activeTab === 'aligned' && (
              <>
                <div className="apple-segmented flex items-center text-[11px] font-medium">
                  {ALIGNED_WINDOWS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => void loadAligned({ timeWindow: opt.id })}
                      className={`h-6 rounded-full px-2.5 transition ${
                        effectiveAlignedWindow === opt.id
                          ? 'apple-segmented-active'
                          : 'text-apple-label-secondary hover:text-apple-primary'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  disabled={syncingCloud || loading}
                  onClick={() => void handleSyncRecentCollection()}
                  title="将近读种子增量同步到 Scholar Inbox 云端合集，并立刻拉取云端神经向量相似推荐"
                  className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium disabled:opacity-50"
                >
                  {syncingCloud ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <CloudUpload className="h-3 w-3 text-apple-accent-text" />
                  )}
                  同步云端合集
                </button>
              </>
            )}

            {activeTab === 'trending' && (
              <>
                <select
                  aria-label="热门分类"
                  value={trendingCategory}
                  onChange={(e) => void loadTrending({ category: e.target.value })}
                  className="apple-input h-7 rounded-full px-2.5 text-[11.5px]"
                >
                  {TRENDING_CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="热门时间窗口"
                  value={trendingDays}
                  onChange={(e) =>
                    void loadTrending({ days: Number.parseInt(e.target.value, 10) || 7 })
                  }
                  className="apple-input h-7 rounded-full px-2.5 text-[11.5px]"
                >
                  {TRENDING_DAYS.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    const next: ScholarInboxSortMode =
                      trendingSortMode === 'aligned' ? 'cloud' : 'aligned'
                    void loadTrending({ sortMode: next })
                  }}
                  title="切换「近读融合排序」与「云端热度原序」"
                  className={`flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition ${
                    trendingSortMode === 'aligned'
                      ? 'bg-apple-accent-soft text-apple-accent-text'
                      : 'bg-apple-fill-tertiary text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  <Sparkles className="h-3 w-3" />
                  {trendingSortMode === 'aligned' ? '近读优先' : '热度原序'}
                </button>
              </>
            )}

            {/* Translate Page / Stop Queue button (Decision #11) */}
            {discoveryTranslateEnabled &&
              activeItems.length > 0 &&
              (() => {
                const allTranslated = activeItems.every((it) =>
                  Boolean(discoveryTranslations[it.key])
                )
                const allShowingOriginal =
                  allTranslated && activeItems.every((it) => showOriginalKeys.has(it.key))

                if (isQueueRunningForThisList && discoveryQueueProgress) {
                  return (
                    <button
                      type="button"
                      onClick={cancelDiscoveryTranslations}
                      title="停止剩余排队翻译（已译内容会保留）"
                      className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium text-apple-primary"
                    >
                      <Loader2 className="h-3 w-3 animate-spin text-apple-accent-text" />
                      <span className="font-mono tabular-nums">
                        {discoveryQueueProgress.completed}/{discoveryQueueProgress.total}
                      </span>
                      <Square className="h-2.5 w-2.5 fill-current text-apple-danger" />
                    </button>
                  )
                }
                return (
                  <button
                    type="button"
                    onClick={() => {
                      if (allTranslated && !allShowingOriginal) {
                        setShowOriginalKeys(new Set(activeItems.map((it) => it.key)))
                      } else if (allTranslated && allShowingOriginal) {
                        setShowOriginalKeys(new Set())
                      } else {
                        queueCurrentBatchTranslation()
                      }
                    }}
                    title={allTranslated && !allShowingOriginal ? '显示英文原文' : '翻译本页'}
                    className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium"
                  >
                    <Languages className="h-3.5 w-3.5 text-apple-accent-text" />
                    {allTranslated && !allShowingOriginal ? '原文' : '译本页'}
                  </button>
                )
              })()}

            <button
              type="button"
              disabled={loading}
              onClick={handleRefreshCurrentTab}
              title="刷新当前列表"
              aria-label="刷新当前列表"
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-45"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              title={`已连接：${status.accountLabel || 'Scholar Inbox'}（点击退出登录）`}
              aria-label="退出 Scholar Inbox 登录"
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full text-apple-label-tertiary hover:text-apple-danger"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Contextual slim bar ONLY for Search tab */}
        {activeTab === 'search' && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void runSearch()
            }}
            className="flex items-center gap-2 pb-2.5"
          >
            <div className="apple-search-pill flex h-9 flex-1 items-center gap-2 rounded-full pl-3.5 pr-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
              <input
                ref={searchInputRef}
                value={searchQuery}
                onChange={(e) => setScholarInboxSession({ searchQuery: e.target.value })}
                placeholder={
                  searchMode === 'semantic'
                    ? '输入英文研究问题或方法描述，进行 Scholar Inbox 语义检索...'
                    : '输入论文标题、作者或关键词检索 Scholar Inbox...'
                }
                className="min-w-0 flex-1 bg-transparent text-[12.5px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
              />
              <div className="apple-segmented flex shrink-0 items-center text-[11px] font-medium">
                <button
                  type="button"
                  onClick={() => setScholarInboxSession({ searchMode: 'keyword' })}
                  className={`h-6 rounded-full px-2.5 transition ${
                    searchMode === 'keyword'
                      ? 'apple-segmented-active'
                      : 'text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  关键词
                </button>
                <button
                  type="button"
                  onClick={() => setScholarInboxSession({ searchMode: 'semantic' })}
                  className={`h-6 rounded-full px-2.5 transition ${
                    searchMode === 'semantic'
                      ? 'apple-segmented-active'
                      : 'text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  语义
                </button>
              </div>
              <button
                type="submit"
                disabled={loading || !searchQuery.trim()}
                className="apple-btn-primary flex h-7 shrink-0 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-45"
              >
                {loading && <Loader2 className="h-3 w-3 animate-spin" />}
                检索
              </button>
            </div>
          </form>
        )}

        {/* Contextual slim pill strip ONLY for Collections tab (Decision #8) */}
        {activeTab === 'collections' && collections.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto pb-2.5">
            {collections.map((col) => {
              const selected = col.id === selectedCollectionId
              return (
                <button
                  key={col.id}
                  type="button"
                  onClick={() => void loadCollectionPapers(col.id)}
                  className={`flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium transition ${
                    selected
                      ? 'bg-apple-accent-soft text-apple-accent-text'
                      : 'bg-apple-fill-tertiary text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  {col.isBookmarks ? (
                    <Star className="h-3 w-3 fill-current" />
                  ) : (
                    <FolderHeart className="h-3 w-3" />
                  )}
                  <span className="max-w-[180px] truncate">
                    {col.isBookmarks ? '书签' : col.name}
                  </span>
                  {typeof col.paperCount === 'number' && (
                    <span className="font-mono text-[10.5px] opacity-75">{col.paperCount}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Results Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3.5">
        {/* Ultra-minimal Anchor Bar for Aligned tab (Decision B10) */}
        {activeTab === 'aligned' && alignedAnchor && alignedAnchor.seeds.length > 0 && (
          <div className="relative mb-3 flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-apple-label-secondary">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-apple-accent-text" />
              <span className="truncate">
                对齐 · {alignedAnchor.scopeLabel} {activeSeedsCount} 篇
              </span>
              {alignedAnchor.topKeywords.slice(0, 3).map((kw) => (
                <span
                  key={kw}
                  className="hidden rounded-full bg-apple-fill-tertiary px-2 py-0.5 font-mono text-[10.5px] text-apple-label-secondary sm:inline-block"
                >
                  {kw}
                </span>
              ))}
            </div>

            <div className="relative" ref={anchorPopoverRef}>
              <button
                type="button"
                onClick={() => {
                  if (!anchorPopoverOpen) {
                    setDraftExcludedSeeds(excludedSeedIds)
                  }
                  setAnchorPopoverOpen((v) => !v)
                }}
                className="flex h-6 items-center gap-1 rounded-full bg-apple-fill-tertiary px-2.5 text-[11px] font-medium text-apple-label-secondary transition hover:text-apple-primary"
              >
                <SlidersHorizontal className="h-3 w-3" />
                调整
              </button>

              {anchorPopoverOpen && (
                <div className="apple-sheet absolute right-0 top-8 z-30 w-[340px] rounded-2xl border border-apple-separator p-3 shadow-apple-lg">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[12px] font-semibold text-apple-primary">
                      近读锚点（{alignedAnchor.scopeLabel}）
                    </span>
                    <button
                      type="button"
                      onClick={() => setAnchorPopoverOpen(false)}
                      aria-label="关闭锚点微调"
                      className="apple-btn-ghost flex h-5 w-5 items-center justify-center rounded-full"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>

                  <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                    {alignedAnchor.seeds.map((seed) => {
                      const included = !draftExcludedSeeds.includes(seed.paperId)
                      return (
                        <label
                          key={seed.paperId}
                          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-[11.5px] hover:bg-apple-hover"
                        >
                          <input
                            type="checkbox"
                            checked={included}
                            onChange={() =>
                              setDraftExcludedSeeds((prev) =>
                                prev.includes(seed.paperId)
                                  ? prev.filter((id) => id !== seed.paperId)
                                  : [...prev, seed.paperId]
                              )
                            }
                            className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
                          />
                          <span className="min-w-0 flex-1 truncate text-apple-primary" title={seed.title}>
                            {seed.title}
                          </span>
                          {seed.threadCount > 0 && (
                            <span className="shrink-0 font-mono text-[10px] text-apple-accent-text">
                              {seed.threadCount}拆解
                            </span>
                          )}
                        </label>
                      )
                    })}
                  </div>

                  {alignedAnchor.topKeywords.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1 border-t border-apple-separator pt-2">
                      {alignedAnchor.topKeywords.slice(0, 5).map((kw) => (
                        <span
                          key={kw}
                          className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 font-mono text-[10.5px] text-apple-label-secondary"
                        >
                          {kw}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-2.5 flex items-center justify-end gap-1.5">
                    {draftExcludedSeeds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setDraftExcludedSeeds([])}
                        className="apple-btn-ghost h-7 rounded-full px-2.5 text-[11px]"
                      >
                        全选
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setAnchorPopoverOpen(false)
                        void loadAligned({ nextExcludedIds: draftExcludedSeeds })
                      }}
                      className="apple-btn-primary h-7 rounded-full px-3 text-[11.5px] font-medium"
                    >
                      应用并刷新
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {activeWarnings.length > 0 && (
          <div className="mb-3 rounded-2xl border border-apple-separator bg-apple-warning-soft px-3.5 py-2 text-[12px] text-apple-primary">
            {activeWarnings.join('；')}
          </div>
        )}

        {loading ? (
          <div className="flex h-60 flex-col items-center justify-center text-[13px] text-apple-label-secondary">
            <Loader2 className="mb-2 h-5 w-5 animate-spin" />
            正在同步 Scholar Inbox...
          </div>
        ) : error ? (
          <div className="apple-grouped-card flex flex-col items-center justify-center p-8 text-center">
            <AlertTriangle className="mb-2 h-6 w-6 text-apple-danger" />
            <div className="text-[13px] text-apple-primary">{error}</div>
            <button
              type="button"
              onClick={handleRefreshCurrentTab}
              className="apple-btn-secondary mt-3 h-8 rounded-full px-4 text-[12px] font-medium"
            >
              重试
            </button>
          </div>
        ) : activeTab === 'search' && !searchHasSearched ? (
          <div className="flex h-56 flex-col items-center justify-center text-center">
            <Search className="mb-2.5 h-6 w-6 text-apple-label-tertiary" />
            <div className="text-[13.5px] font-medium text-apple-primary">
              在 Scholar Inbox 中进行关键词或语义检索
            </div>
            {alignedAnchor && alignedAnchor.topKeywords.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const q = alignedAnchor.topKeywords.slice(0, 4).join(' ')
                  setScholarInboxSession({ searchQuery: q, searchMode: 'semantic' })
                  void runSearch(q, 'semantic')
                }}
                className="apple-btn-secondary mt-3 flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px]"
              >
                <Sparkles className="h-3.5 w-3.5 text-apple-accent-text" />
                用近读方向词发起语义检索
              </button>
            )}
          </div>
        ) : activeItems.length === 0 ? (
          <div className="apple-grouped-card flex h-44 flex-col items-center justify-center p-6 text-center">
            <div className="text-[13.5px] font-semibold text-apple-primary">暂无可展示论文</div>
            <p className="mt-1 text-[12px] text-apple-label-secondary">
              {activeTab === 'digest'
                ? '该日期暂无推荐，可切换前一天或点击日期清除按钮回到最新一期。'
                : activeTab === 'aligned'
                  ? '可尝试放宽上方年份胶囊至「不限」，或点击「调整」重新选择种子文献。'
                  : '可点击右上角刷新或切换其他筛选条件。'}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {activeItems.map((item) => {
              const isExpanded = expandedKeys.has(item.key)
              const isImporting = importingKey === item.key
              const isDownloading = downloadingKey === item.key
              const canDirectPdf = Boolean(item.pdfUrl || item.arxivId)
              const { inCurrentLocationPaperId, inOtherLocationPaperId } =
                resolvePaperLibraryStatus(item, papers, currentProjectId, currentFolderId)

              const translation = discoveryTranslateEnabled
                ? discoveryTranslations[item.key]
                : undefined
              const showingZh = Boolean(translation && !showOriginalKeys.has(item.key))
              const isTranslatingItem =
                discoveryTranslateEnabled && Boolean(discoveryTranslatingKeys[item.key])
              const isQueuedItem =
                discoveryTranslateEnabled &&
                !translation &&
                !isTranslatingItem &&
                Boolean(discoveryQueuedKeys[item.key])

              const displayTitle = showingZh ? translation!.titleZh || item.title : item.title
              const displayAbstract = showingZh
                ? translation!.abstractZh || item.abstract
                : item.abstract

              const scoreBadge = formatRelevanceBadge(item, activeTab)
              const showRecentHint =
                activeTab !== 'aligned' &&
                typeof item.recentMatchScore === 'number' &&
                item.recentMatchScore >= 0.14
              const recentHintTooltip = item.recentMatchAnchorTitle
                ? `与近读「${item.recentMatchAnchorTitle}」相关${
                    item.recentMatchKeywords?.length
                      ? ` · ${item.recentMatchKeywords.join(' / ')}`
                      : ''
                  }`
                : item.recentMatchKeywords?.length
                  ? `与近读共享关键词：${item.recentMatchKeywords.join(' / ')}`
                  : '与你近期精读方向相关'

              const isDismissMenuOpen = dismissMenuKey === item.key

              return (
                <div
                  key={item.key}
                  className="group apple-grouped-card relative flex flex-col gap-2 p-4 transition hover:shadow-apple-sm"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      {/* Single compact metadata line (Decision #9) */}
                      <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        {scoreBadge && (
                          <span
                            title={showRecentHint || activeTab === 'aligned' ? recentHintTooltip : undefined}
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums ${
                              activeTab === 'trending'
                                ? 'bg-apple-warning-soft text-apple-primary'
                                : 'bg-apple-accent-soft text-apple-accent-text'
                            }`}
                          >
                            {activeTab === 'trending' && <Flame className="h-2.5 w-2.5" />}
                            {scoreBadge}
                          </span>
                        )}
                        {showRecentHint && (
                          <span
                            title={recentHintTooltip}
                            className="inline-flex items-center gap-0.5 rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] font-medium text-apple-accent-text"
                          >
                            <Sparkles className="h-2.5 w-2.5" />
                            近读相关
                          </span>
                        )}
                        {item.year && (
                          <span className="font-mono text-[11px] tabular-nums text-apple-label-secondary">
                            {item.year}
                          </span>
                        )}
                        {item.venue && (
                          <span className="max-w-[200px] truncate rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] text-apple-label-secondary">
                            {item.venue}
                          </span>
                        )}
                        {item.citationCount !== null && (
                          <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                            被引 {item.citationCount}
                          </span>
                        )}
                        {showingZh && (
                          <span className="rounded-full bg-apple-accent-soft px-2 py-0.5 text-[10px] font-medium text-apple-accent-text">
                            译文
                          </span>
                        )}
                        {isTranslatingItem && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-apple-accent-soft/70 px-2 py-0.5 text-[10px] font-medium text-apple-accent-text">
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                            翻译中
                          </span>
                        )}
                        {isQueuedItem && (
                          <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] text-apple-label-tertiary">
                            排队中
                          </span>
                        )}
                      </div>

                      <h3 className="text-[14px] font-semibold leading-snug text-apple-primary">
                        {displayTitle}
                      </h3>

                      {item.authors.length > 0 && (
                        <div className="mt-1 truncate text-[12px] text-apple-label-secondary">
                          {item.authors.slice(0, 5).join(', ')}
                          {item.authors.length > 5 ? ' et al.' : ''}
                        </div>
                      )}
                    </div>

                    {/* Right actions */}
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <div className="flex items-center gap-1">
                        {/* Hover-only Dismiss / Negative Feedback 2-option menu (Decisions N4 & N5) */}
                        <div className="relative" ref={isDismissMenuOpen ? dismissMenuRef : undefined}>
                          <button
                            type="button"
                            onClick={() =>
                              setDismissMenuKey((prev) => (prev === item.key ? null : item.key))
                            }
                            aria-label="不感兴趣"
                            title="不感兴趣"
                            className={`apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full transition ${
                              isDismissMenuOpen
                                ? 'opacity-100 text-apple-primary bg-apple-hover'
                                : 'opacity-0 group-hover:opacity-100 focus:opacity-100 text-apple-label-tertiary'
                            }`}
                          >
                            <EyeOff className="h-3.5 w-3.5" />
                          </button>

                          {isDismissMenuOpen && (
                            <div className="apple-sheet absolute right-0 top-8 z-30 w-44 rounded-xl border border-apple-separator p-1 shadow-apple-lg">
                              <button
                                type="button"
                                onClick={() => void handleDismissPaper(item, 'hide-only')}
                                className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[12px] text-apple-primary transition hover:bg-apple-hover"
                              >
                                仅隐藏此篇
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDismissPaper(item, 'hide-and-downrank')}
                                className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[12px] text-apple-primary transition hover:bg-apple-hover"
                              >
                                隐藏并减少同类推荐
                              </button>
                            </div>
                          )}
                        </div>

                        {/* Cloud Bookmark Toggle */}
                        {item.scholarInboxId && (
                          <button
                            type="button"
                            disabled={bookmarkBusyKey === item.key}
                            onClick={() => void handleToggleBookmark(item)}
                            aria-label={item.bookmarked ? '取消 Scholar Inbox 书签' : '收藏到 Scholar Inbox 书签'}
                            title={item.bookmarked ? '取消云端书签' : '收藏到 Scholar Inbox 书签'}
                            className={`apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-50 ${
                              item.bookmarked ? 'text-amber-500' : 'text-apple-label-tertiary'
                            }`}
                          >
                            <Star
                              className={`h-3.5 w-3.5 ${item.bookmarked ? 'fill-current' : ''}`}
                            />
                          </button>
                        )}

                        {discoveryTranslateEnabled && (
                          <button
                            type="button"
                            disabled={isTranslatingItem}
                            onClick={() => void handleToggleItemTranslation(item)}
                            aria-label={showingZh ? '显示英文原文' : '翻译标题与摘要'}
                            title={showingZh ? '显示英文原文' : '翻译标题与摘要'}
                            className={`apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-50 ${
                              showingZh ? 'text-apple-accent-text' : ''
                            }`}
                          >
                            {isTranslatingItem ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Languages className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}

                        {canDirectPdf && (
                          <button
                            type="button"
                            disabled={isDownloading}
                            onClick={() => void handleDownloadPdf(item)}
                            aria-label="下载 PDF 到本地"
                            title="下载 PDF 到本地目录"
                            className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-50"
                          >
                            {isDownloading ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Download className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}

                        {item.landingUrl && (
                          <button
                            type="button"
                            onClick={() => void window.api.papers.openExternal(item.landingUrl!)}
                            aria-label="打开原文页"
                            title="在浏览器打开原文页"
                            className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}

                        {/* Folder-scoped dedup button (Decisions #10 & #12) */}
                        {inCurrentLocationPaperId ? (
                          <button
                            type="button"
                            onClick={() => {
                              onCloseModal()
                              void openPaper(inCurrentLocationPaperId)
                            }}
                            className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
                          >
                            <BookOpen className="h-3 w-3 text-apple-label-secondary" />
                            打开阅读
                          </button>
                        ) : (
                          <>
                            {babeldocEnabled && canDirectPdf && (
                              <button
                                type="button"
                                onClick={() => onRequestBabelDocImport(item)}
                                title="使用 BabelDOC 后台翻译为纯中文 PDF 并入库"
                                className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
                              >
                                <Languages className="h-3 w-3 text-apple-accent-text" />
                                译并入库
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isImporting}
                              onClick={() => void handleImportItem(item)}
                              title={
                                canDirectPdf
                                  ? '下载 PDF 并导入当前位置'
                                  : '自动通过 OpenAlex/arXiv 补查开放 PDF 并导入'
                              }
                              className="apple-btn-primary flex h-7 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium disabled:opacity-50"
                            >
                              {isImporting ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Download className="h-3 w-3" />
                              )}
                              {isImporting ? '导入中' : '导入'}
                            </button>
                          </>
                        )}
                      </div>

                      {!inCurrentLocationPaperId && inOtherLocationPaperId && (
                        <button
                          type="button"
                          onClick={() => {
                            onCloseModal()
                            void openPaper(inOtherLocationPaperId)
                          }}
                          className="text-[10.5px] text-apple-label-tertiary transition hover:text-apple-accent-text hover:underline"
                        >
                          其他目录已有 · 点击打开
                        </button>
                      )}
                    </div>
                  </div>

                  {displayAbstract && (
                    <div>
                      <p
                        className={`text-[12px] leading-relaxed text-apple-label-secondary ${
                          isExpanded ? '' : 'line-clamp-2'
                        }`}
                      >
                        {displayAbstract}
                      </p>
                      {displayAbstract.length > 180 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedKeys((prev) => {
                              const next = new Set(prev)
                              if (next.has(item.key)) next.delete(item.key)
                              else next.add(item.key)
                              return next
                            })
                          }
                          className="mt-0.5 text-[11px] font-medium text-apple-accent-text hover:underline"
                        >
                          {isExpanded ? '收起摘要' : '展开摘要'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
