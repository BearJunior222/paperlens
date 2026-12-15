import React, { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  Compass,
  Download,
  ExternalLink,
  Languages,
  Loader2,
  Search,
  Square,
  X
} from 'lucide-react'
import type { DiscoveryPaperItem, DiscoverySort, ProjectRecord } from '@shared/types'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmModal } from '../common/ConfirmModal'
import { ScholarInboxPanel, resolvePaperLibraryStatus } from './ScholarInboxPanel'

interface PaperDiscoveryModalProps {
  open: boolean
  activeProject: ProjectRecord | null
  activeFolderId?: string | null
  onClose: () => void
}

const SUGGESTED_QUERIES = [
  'Attention Is All You Need',
  'KV cache compression transformer',
  'Diffusion transformer video generation',
  'Test-time compute scaling LLM'
]

export const PaperDiscoveryModal: React.FC<PaperDiscoveryModalProps> = ({
  open,
  activeProject,
  activeFolderId = null,
  onClose
}) => {
  const {
    papers,
    appSettings,
    refreshPapers,
    openPaper,
    showToast,
    discoverySession,
    setDiscoverySession,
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
  const scholarInboxEnabled = Boolean(appSettings.enabledExtensions['scholar-inbox'])

  const { activeSource, query, sort, onlyOpenPdf, hasSearched, items, warnings } = discoverySession
  const effectiveSource = scholarInboxEnabled ? activeSource : 'builtin'

  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [importingKey, setImportingKey] = useState<string | null>(null)
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [showOriginalKeys, setShowOriginalKeys] = useState<Set<string>>(() => new Set())
  const [pendingBabelDocItem, setPendingBabelDocItem] = useState<DiscoveryPaperItem | null>(null)
  const [scholarSubPopoverOpen, setScholarSubPopoverOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    if (effectiveSource === 'builtin') {
      setTimeout(() => inputRef.current?.focus(), 20)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (pendingBabelDocItem || scholarSubPopoverOpen) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose, pendingBabelDocItem, scholarSubPopoverOpen, effectiveSource])

  useEffect(() => {
    if (!open || effectiveSource !== 'builtin' || !discoveryTranslateEnabled || items.length === 0) {
      return
    }
    void hydrateCachedDiscoveryTranslations(items.map((it) => it.key))
  }, [open, effectiveSource, discoveryTranslateEnabled, items, hydrateCachedDiscoveryTranslations])

  if (!open) return null

  const queueDiscoveryBatch = async (
    targetItems: DiscoveryPaperItem[],
    silentError = false
  ) => {
    if (!discoveryTranslateEnabled || targetItems.length === 0) return
    setShowOriginalKeys((prev) => {
      const next = new Set(prev)
      targetItems.forEach((it) => next.delete(it.key))
      return next
    })
    void enqueueDiscoveryTranslations(
      targetItems.map((it) => ({
        key: it.key,
        title: it.title,
        abstract: it.abstract
      })),
      { silentError, replaceQueue: true }
    )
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

  const handleConfirmBabelDocImport = async () => {
    const target = pendingBabelDocItem
    setPendingBabelDocItem(null)
    if (!target) return
    try {
      const res = await window.api.babeldoc.translateDiscovered(
        target,
        activeProject?.id ?? null,
        activeProject ? activeFolderId : null
      )
      if (res.queuedCount > 0) {
        showToast(
          `已将「${target.title.slice(0, 32)}」加入后台翻译队列，不影响当前操作`,
          'info'
        )
        // Auto-bookmark Scholar Inbox paper if configured
        if (scholarInboxEnabled && target.scholarInboxId && !target.bookmarked) {
          void window.api.scholarInbox
            ?.getConfig?.()
            .then((cfg) => {
              if (cfg?.autoBookmarkOnImport && target.scholarInboxId) {
                return window.api.scholarInbox.toggleBookmark(target.scholarInboxId, true)
              }
              return false
            })
            .catch(() => {})
        }
      } else if (res.skippedDuplicates.length > 0) {
        const existing = res.skippedDuplicates[0]
        showToast(`文献「${existing.title}」已在文献库中，无需重复翻译`, 'info')
        setDiscoverySession({
          items: items.map((it) =>
            it.key === target.key ? { ...it, existingPaperId: existing.existingPaperId } : it
          )
        })
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '启动 BabelDOC 翻译失败', 'error')
    }
  }

  const runSearch = async (
    nextQuery = query,
    nextSort = sort,
    nextOnlyOpenPdf = onlyOpenPdf
  ) => {
    const trimmed = nextQuery.trim()
    if (!trimmed) return
    cancelDiscoveryTranslations()
    setSearching(true)
    setError(null)
    setShowOriginalKeys(new Set())
    setDiscoverySession({
      query: nextQuery,
      sort: nextSort,
      onlyOpenPdf: nextOnlyOpenPdf,
      hasSearched: true,
      warnings: []
    })
    try {
      const res = await window.api.papers.discoverSearch({
        query: trimmed,
        sort: nextSort,
        onlyOpenPdf: nextOnlyOpenPdf
      })
      setDiscoverySession({
        items: res.items,
        warnings: res.warnings
      })

      if (discoveryTranslateEnabled && res.items.length > 0) {
        void hydrateCachedDiscoveryTranslations(res.items.map((it) => it.key))
        void window.api.discoveryTranslate
          ?.getConfig?.()
          .then((cfg) => {
            if (cfg?.autoTranslate) {
              void queueDiscoveryBatch(res.items, true)
            }
          })
          .catch(() => {})
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '学术检索失败')
      setDiscoverySession({ items: [] })
    } finally {
      setSearching(false)
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void runSearch()
  }

  const handleChangeSort = (nextSort: DiscoverySort) => {
    setDiscoverySession({ sort: nextSort })
    if (query.trim() && hasSearched) {
      void runSearch(query, nextSort, onlyOpenPdf)
    }
  }

  const handleToggleOpenPdf = (nextVal: boolean) => {
    setDiscoverySession({ onlyOpenPdf: nextVal })
    if (query.trim() && hasSearched) {
      void runSearch(query, sort, nextVal)
    }
  }

  const handleImportItem = async (item: DiscoveryPaperItem) => {
    setImportingKey(item.key)
    try {
      const res = await window.api.papers.importDiscovered(
        item,
        activeProject?.id ?? null,
        activeProject ? activeFolderId : null
      )
      if (res.duplicate && res.existingPaper) {
        showToast(res.message ?? `文献「${res.existingPaper.title}」已在文献库中`, 'info')
        setDiscoverySession({
          items: items.map((it) =>
            it.key === item.key ? { ...it, existingPaperId: res.existingPaper!.id } : it
          )
        })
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
        setDiscoverySession({
          items: items.map((it) =>
            it.key === item.key ? { ...it, existingPaperId: res.paper!.id } : it
          )
        })
      } else if (res.requiresLocalPdf) {
        showToast(res.message ?? '该文献暂无开放 PDF 直链，请在原文页下载后手动导入', 'info')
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

  const isQueueRunningForThisList = Boolean(
    discoveryQueueProgress &&
      items.some(
        (it) => Boolean(discoveryQueuedKeys[it.key]) || Boolean(discoveryTranslatingKeys[it.key])
      )
  )

  return (
    <>
      <div
        onClick={onClose}
        className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label="内置学术检索"
          onClick={(e) => e.stopPropagation()}
          className="apple-sheet flex h-[680px] max-h-[calc(100vh-5rem)] w-full max-w-[960px] select-text flex-col overflow-hidden rounded-[22px] text-apple-primary"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-apple-separator bg-apple-window/70 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <Compass className="h-4 w-4 shrink-0 text-apple-label-secondary" />
              <h2 className="shrink-0 text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">
                发现学术论文
              </h2>
              {scholarInboxEnabled ? (
                <div className="apple-segmented flex shrink-0 items-center text-[11.5px] font-medium">
                  <button
                    type="button"
                    onClick={() => {
                      if (effectiveSource === 'builtin') return
                      cancelDiscoveryTranslations()
                      setDiscoverySession({ activeSource: 'builtin' })
                    }}
                    className={`h-6 rounded-full px-3 transition ${
                      effectiveSource === 'builtin'
                        ? 'apple-segmented-active'
                        : 'text-apple-label-secondary hover:text-apple-primary'
                    }`}
                  >
                    OpenAlex + arXiv
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (effectiveSource === 'scholar-inbox') return
                      cancelDiscoveryTranslations()
                      setDiscoverySession({ activeSource: 'scholar-inbox' })
                    }}
                    className={`h-6 rounded-full px-3 transition ${
                      effectiveSource === 'scholar-inbox'
                        ? 'apple-segmented-active'
                        : 'text-apple-label-secondary hover:text-apple-primary'
                    }`}
                  >
                    Scholar Inbox
                  </button>
                </div>
              ) : (
                <span className="rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[11px] font-medium text-apple-label-secondary">
                  OpenAlex + arXiv · 0 Token
                </span>
              )}
              {activeProject && (
                <span className="hidden items-center gap-1.5 truncate rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[11px] text-apple-label-secondary sm:inline-flex">
                  <span
                    style={{ backgroundColor: activeProject.color }}
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                  />
                  <span className="truncate">导入归入「{activeProject.name}」</span>
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭学术检索"
              className="apple-btn-ghost flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {effectiveSource === 'scholar-inbox' ? (
            <ScholarInboxPanel
              open={open}
              activeProject={activeProject}
              activeFolderId={activeFolderId}
              onCloseModal={onClose}
              onRequestBabelDocImport={(it) => setPendingBabelDocItem(it)}
              onSubPopoverChange={setScholarSubPopoverOpen}
            />
          ) : (
            <>
              {/* Search & Filter Controls */}
          <div className="shrink-0 space-y-2.5 border-b border-apple-separator bg-apple-window px-5 py-3.5">
            <form onSubmit={handleSubmit} className="flex items-center gap-2">
              <div className="apple-search-pill flex h-10 flex-1 items-center gap-2.5 rounded-full pl-4 pr-1.5">
                <Search className="h-4 w-4 shrink-0 text-apple-label-tertiary" />
                <input
                  ref={inputRef}
                  value={query}
                  onChange={(e) => setDiscoverySession({ query: e.target.value })}
                  placeholder="输入论文标题、作者或英文研究关键词（如 KV cache compression）..."
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setDiscoverySession({ query: '' })}
                    aria-label="清空检索词"
                    className="flex h-5 w-5 items-center justify-center rounded-full bg-apple-fill-secondary text-apple-label-secondary hover:text-apple-primary"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
                <button
                  type="submit"
                  disabled={searching || !query.trim()}
                  className="apple-btn-primary flex h-7 shrink-0 items-center gap-1 rounded-full px-4 text-[12px] font-medium disabled:opacity-45"
                >
                  {searching && <Loader2 className="h-3 w-3 animate-spin" />}
                  {searching ? '检索中' : '检索'}
                </button>
              </div>
            </form>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="apple-segmented flex items-center text-[11.5px] font-medium">
                {(
                  [
                    { id: 'relevance', label: '综合相关' },
                    { id: 'recent', label: '最新发布' },
                    { id: 'citations', label: '被引最多' }
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleChangeSort(opt.id)}
                    className={`h-6 rounded-full px-3 transition ${
                      sort === opt.id
                        ? 'apple-segmented-active'
                        : 'text-apple-label-secondary hover:text-apple-primary'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-3">
                {discoveryTranslateEnabled &&
                  items.length > 0 &&
                  (() => {
                    const allTranslated = items.every((it) =>
                      Boolean(discoveryTranslations[it.key])
                    )
                    const allShowingOriginal =
                      allTranslated && items.every((it) => showOriginalKeys.has(it.key))

                    if (isQueueRunningForThisList && discoveryQueueProgress) {
                      return (
                        <button
                          type="button"
                          onClick={cancelDiscoveryTranslations}
                          title="点击停止剩余排队翻译（已译内容会保留）"
                          className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium text-apple-primary"
                        >
                          <Loader2 className="h-3 w-3 animate-spin text-apple-accent-text" />
                          <span className="font-mono tabular-nums">
                            翻译中 {discoveryQueueProgress.completed}/{discoveryQueueProgress.total}
                          </span>
                          <span className="inline-flex items-center gap-0.5 text-apple-danger">
                            <Square className="h-2.5 w-2.5 fill-current" />
                            停止
                          </span>
                        </button>
                      )
                    }

                    return (
                      <button
                        type="button"
                        onClick={() => {
                          if (allTranslated && !allShowingOriginal) {
                            setShowOriginalKeys(new Set(items.map((it) => it.key)))
                          } else if (allTranslated && allShowingOriginal) {
                            setShowOriginalKeys(new Set())
                          } else {
                            void queueDiscoveryBatch(items)
                          }
                        }}
                        className="apple-btn-secondary flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium"
                      >
                        <Languages className="h-3.5 w-3.5 text-apple-accent-text" />
                        {allTranslated && !allShowingOriginal ? '显示英文原文' : '翻译本页'}
                      </button>
                    )
                  })()}

                <label className="flex cursor-pointer items-center gap-2 text-[12px] text-apple-label-secondary">
                  <input
                    type="checkbox"
                    checked={onlyOpenPdf}
                    onChange={(e) => handleToggleOpenPdf(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                  />
                  仅显示可一键下载 PDF
                </label>
              </div>
            </div>
          </div>

          {/* Results Body */}
          <div className="min-h-0 flex-1 overflow-y-auto bg-apple-window px-5 py-4">
            {warnings.length > 0 && (
              <div className="mb-3 rounded-2xl border border-apple-separator bg-apple-warning-soft px-4 py-2 text-[12px] text-apple-primary">
                {warnings.join('；')}
              </div>
            )}

            {searching ? (
              <div className="flex h-64 flex-col items-center justify-center text-[13px] text-apple-label-secondary">
                <Loader2 className="mb-2 h-5 w-5 animate-spin text-apple-label-secondary" />
                正在并发检索 OpenAlex 与 arXiv...
              </div>
            ) : error ? (
              <div className="apple-grouped-card flex flex-col items-center justify-center p-8 text-center">
                <AlertTriangle className="mb-2 h-6 w-6 text-apple-danger" />
                <div className="text-[13px] text-apple-primary">{error}</div>
                <button
                  type="button"
                  onClick={() => void runSearch()}
                  className="apple-btn-secondary mt-3 h-8 rounded-full px-4 text-[12px] font-medium"
                >
                  重试
                </button>
              </div>
            ) : !hasSearched ? (
              <div className="flex h-full flex-col items-center justify-center py-8 text-center">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-apple-fill-tertiary text-apple-label-secondary">
                  <Compass className="h-6 w-6" />
                </div>
                <div className="text-[15px] font-semibold text-apple-primary">
                  跟随熊二大人探索全球开放学术文献
                </div>
                <p className="mt-1.5 max-w-md text-[12.5px] leading-relaxed text-apple-label-secondary">
                  直连 OpenAlex（2.5 亿+ 文献，含被引数与期刊会议）与 arXiv 最新预印本，支持一键下载 PDF 并自动去重入库。
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                  {SUGGESTED_QUERIES.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => {
                        setDiscoverySession({ query: sample })
                        void runSearch(sample, sort, onlyOpenPdf)
                      }}
                      className="apple-btn-secondary h-7 rounded-full px-3 text-[12px] text-apple-label-secondary hover:text-apple-primary"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            ) : items.length === 0 ? (
              <div className="apple-grouped-card flex h-48 flex-col items-center justify-center p-6 text-center">
                <div className="text-[14px] font-semibold text-apple-primary">未找到匹配文献</div>
                <p className="mt-1 text-[12px] text-apple-label-secondary">
                  建议尝试更简洁的英文专业术语，或取消勾选「仅显示可一键下载 PDF」。
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="px-1 text-[11px] font-medium text-apple-label-tertiary">
                  共找到 {items.length} 篇文献（已合并去重）
                </div>
                {items.map((item) => {
                  const isExpanded = expandedKeys.has(item.key)
                  const isImporting = importingKey === item.key
                  const isDownloading = downloadingKey === item.key
                  const canDirectImport = Boolean(item.pdfUrl || item.arxivId)
                  const { inCurrentLocationPaperId, inOtherLocationPaperId } =
                    resolvePaperLibraryStatus(
                      item,
                      papers,
                      activeProject?.id ?? null,
                      activeProject ? activeFolderId : null
                    )
                  const liveExistingId = inCurrentLocationPaperId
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

                  return (
                    <div
                      key={item.key}
                      className="apple-grouped-card flex flex-col gap-2 p-4 transition hover:shadow-apple-sm"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="mb-1 flex flex-wrap items-center gap-1.5">
                            {item.sources.map((src) => (
                              <span
                                key={src}
                                className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] font-medium text-apple-label-secondary"
                              >
                                {src === 'arxiv'
                                  ? 'arXiv'
                                  : src === 'crossref'
                                    ? 'Crossref'
                                    : src === 'scholar-inbox'
                                      ? 'Scholar Inbox'
                                      : 'OpenAlex'}
                              </span>
                            ))}
                            {item.year && (
                              <span className="font-mono text-[11px] tabular-nums text-apple-label-secondary">
                                {item.year}
                              </span>
                            )}
                            {item.venue && item.venue !== 'arXiv' && (
                              <span className="max-w-[240px] truncate rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px] text-apple-label-secondary">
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

                        <div className="flex shrink-0 items-center gap-1.5">
                          {discoveryTranslateEnabled && (
                            <button
                              type="button"
                              disabled={isTranslatingItem}
                              onClick={() => void handleToggleItemTranslation(item)}
                              aria-label={showingZh ? '切换显示英文原文' : '翻译标题与摘要'}
                              title={showingZh ? '切换显示英文原文' : '立即翻译此篇标题与摘要'}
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
                          {canDirectImport && (
                            <button
                              type="button"
                              disabled={isDownloading}
                              onClick={() => void handleDownloadPdf(item)}
                              aria-label={`下载 ${item.title} 的 PDF 到本地`}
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
                              aria-label="在浏览器打开原文页"
                              title="在浏览器打开原文页"
                              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                            </button>
                          )}

                          {liveExistingId ? (
                            <button
                              type="button"
                              onClick={() => {
                                onClose()
                                void openPaper(liveExistingId)
                              }}
                              className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
                            >
                              <BookOpen className="h-3 w-3 text-apple-label-secondary" />
                              打开阅读
                            </button>
                          ) : canDirectImport ? (
                            <>
                              {babeldocEnabled && (
                                <button
                                  type="button"
                                  onClick={() => setPendingBabelDocItem(item)}
                                  title="使用 BabelDOC 后台翻译为纯中文 PDF 并入库（库内不保留英文版）"
                                  className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
                                >
                                  <Languages className="h-3 w-3 text-apple-accent-text" />
                                  译并入库
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isImporting}
                                onClick={() => void handleImportItem(item)}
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
                          ) : item.landingUrl ? (
                            <button
                              type="button"
                              onClick={() => void window.api.papers.openExternal(item.landingUrl!)}
                              className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
                            >
                              原文页
                            </button>
                          ) : null}
                          {!liveExistingId && inOtherLocationPaperId && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose()
                                void openPaper(inOtherLocationPaperId)
                              }}
                              title="文献库其他目录已存在此论文，点击打开"
                              className="text-[10.5px] text-apple-label-tertiary hover:text-apple-accent-text hover:underline"
                            >
                              其他目录已有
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
            </>
          )}
        </div>
      </div>

      {/* Rendered outside backdrop div so portal events never bubble into onClose */}
      <ConfirmModal
        open={Boolean(pendingBabelDocItem)}
        title="翻译并入库英文文献"
        description="将在后台下载该英文论文并使用 BabelDOC 翻译为纯中文 PDF 入库，文献库内不保留英文版本，不影响当前操作。"
        confirmLabel="开始后台翻译"
        danger={false}
        onCancel={() => setPendingBabelDocItem(null)}
        onConfirm={() => void handleConfirmBabelDocImport()}
      />
    </>
  )
}
