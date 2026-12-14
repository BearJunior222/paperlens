import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  Compass,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  Languages,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  X
} from 'lucide-react'
import type {
  DiscoveryPaperItem,
  LocalSimilarPaperItem,
  PaperRecord,
  RelatedPapersResult
} from '@shared/types'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmModal } from '../common/ConfirmModal'
import { MindMapCanvas } from './MindMapCanvas'

interface PaperDigestModalProps {
  open: boolean
  paper: PaperRecord
  initialTab?: DigestTab
  onClose: () => void
  onJumpToPage: (pageNumber: number) => void
}

type DigestTab = 'summary' | 'mindmap' | 'related'

function normalizeTitleForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim()
}

function resolveLiveExistingPaperId(
  item: DiscoveryPaperItem,
  papers: PaperRecord[]
): string | null {
  if (item.existingPaperId && papers.some((p) => p.id === item.existingPaperId)) {
    return item.existingPaperId
  }
  const cleanArxiv = item.arxivId?.trim().toLowerCase().replace(/v\d+$/i, '') ?? ''
  const cleanDoi = item.doi?.trim().toLowerCase() ?? ''
  const cleanTitle = normalizeTitleForMatch(item.title)
  for (const p of papers) {
    if (
      cleanArxiv &&
      p.sourceType === 'arxiv' &&
      p.sourceId &&
      p.sourceId.trim().toLowerCase().replace(/v\d+$/i, '') === cleanArxiv
    ) {
      return p.id
    }
    if (cleanDoi && p.sourceType === 'doi' && p.sourceId?.trim().toLowerCase() === cleanDoi) {
      return p.id
    }
    if (cleanTitle.length >= 10 && normalizeTitleForMatch(p.title) === cleanTitle) {
      return p.id
    }
  }
  return null
}

export const PaperDigestModal: React.FC<PaperDigestModalProps> = ({
  open,
  paper,
  initialTab = 'summary',
  onClose,
  onJumpToPage
}) => {
  const {
    papers,
    appSettings,
    refreshPapers,
    openPaper,
    showToast,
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

  const [tab, setTab] = useState<DigestTab>(initialTab)
  const [generating, setGenerating] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)

  // Related papers state (Feature C inside reader)
  const [relatedData, setRelatedData] = useState<RelatedPapersResult | null>(null)
  const [relatedPaperId, setRelatedPaperId] = useState<string | null>(null)
  const [relatedManualQuery, setRelatedManualQuery] = useState('')
  const [loadingRelated, setLoadingRelated] = useState(false)
  const [relatedError, setRelatedError] = useState<string | null>(null)
  const [importingKey, setImportingKey] = useState<string | null>(null)
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [showOriginalKeys, setShowOriginalKeys] = useState<Set<string>>(() => new Set())
  const [pendingBabelDocItem, setPendingBabelDocItem] = useState<DiscoveryPaperItem | null>(null)

  useEffect(() => {
    if (!open) return
    setTab(initialTab)
  }, [open, initialTab, paper.id])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (pendingBabelDocItem) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose, pendingBabelDocItem])

  useEffect(() => {
    if (relatedPaperId !== paper.id) {
      setRelatedData(null)
      setRelatedError(null)
      setRelatedManualQuery('')
      setRelatedPaperId(paper.id)
    }
  }, [paper.id, relatedPaperId])

  const queueRelatedTranslations = async (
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

  const handleToggleRelatedTranslation = async (item: DiscoveryPaperItem) => {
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

  const handleConfirmRelatedBabelDoc = async () => {
    const target = pendingBabelDocItem
    setPendingBabelDocItem(null)
    if (!target) return
    try {
      const res = await window.api.babeldoc.translateDiscovered(
        target,
        paper.projectId ?? null,
        paper.folderId ?? null
      )
      if (res.queuedCount > 0) {
        showToast(
          `已将「${target.title.slice(0, 32)}」加入后台翻译队列，不影响当前操作`,
          'info'
        )
      } else if (res.skippedDuplicates.length > 0) {
        const existing = res.skippedDuplicates[0]
        showToast(`文献「${existing.title}」已在文献库中，无需重复翻译`, 'info')
        setRelatedData((prev) =>
          prev
            ? {
                ...prev,
                citedBy: prev.citedBy.map((r) =>
                  r.key === target.key ? { ...r, existingPaperId: existing.existingPaperId } : r
                ),
                related: prev.related.map((r) =>
                  r.key === target.key ? { ...r, existingPaperId: existing.existingPaperId } : r
                ),
                references: prev.references.map((r) =>
                  r.key === target.key ? { ...r, existingPaperId: existing.existingPaperId } : r
                )
              }
            : prev
        )
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '启动 BabelDOC 翻译失败', 'error')
    }
  }

  const loadRelatedPapers = async (force = false, overrideQuery?: string) => {
    if (!force && !overrideQuery && relatedData && relatedPaperId === paper.id) return
    setLoadingRelated(true)
    setRelatedError(null)
    setShowOriginalKeys(new Set())
    try {
      const res = await window.api.papers.discoverRelated(paper.id, overrideQuery, force)
      setRelatedData(res)
      setRelatedPaperId(paper.id)
      const allExternal = [...res.citedBy, ...res.related, ...res.references]
      if (discoveryTranslateEnabled && allExternal.length > 0) {
        void hydrateCachedDiscoveryTranslations(allExternal.map((it) => it.key))
        void window.api.discoveryTranslate
          ?.getConfig?.()
          .then((cfg) => {
            if (cfg?.autoTranslate) {
              void queueRelatedTranslations(allExternal, true)
            }
          })
          .catch(() => {})
      }
    } catch (err) {
      setRelatedError(err instanceof Error ? err.message : '加载相关论文失败')
    } finally {
      setLoadingRelated(false)
    }
  }

  useEffect(() => {
    if (open && tab === 'related') {
      void loadRelatedPapers(false)
    }
  }, [open, tab, paper.id])

  if (!open) return null

  const digest = paper.digest

  const handleGenerateDigest = async () => {
    setGenerating(true)
    setGenError(null)
    try {
      await window.api.papers.generateDigest(paper.id)
      await refreshPapers()
      showToast('已生成全文导读与思维导图', 'success')
    } catch (err) {
      const msg = err instanceof Error ? err.message : '生成全文导读失败'
      setGenError(msg)
      showToast(msg, 'error')
    } finally {
      setGenerating(false)
    }
  }

  const handleJump = (pageNumber: number) => {
    onJumpToPage(pageNumber)
    onClose()
  }

  const handleImportRelated = async (item: DiscoveryPaperItem) => {
    setImportingKey(item.key)
    try {
      const res = await window.api.papers.importDiscovered(
        item,
        paper.projectId ?? null,
        paper.folderId ?? null
      )
      const markImported = (paperId: string) => {
        setRelatedData((prev) =>
          prev
            ? {
                ...prev,
                citedBy: prev.citedBy.map((r) =>
                  r.key === item.key ? { ...r, existingPaperId: paperId } : r
                ),
                related: prev.related.map((r) =>
                  r.key === item.key ? { ...r, existingPaperId: paperId } : r
                ),
                references: prev.references.map((r) =>
                  r.key === item.key ? { ...r, existingPaperId: paperId } : r
                )
              }
            : prev
        )
      }
      if (res.duplicate && res.existingPaper) {
        showToast(res.message ?? `文献「${res.existingPaper.title}」已在文献库中`, 'info')
        markImported(res.existingPaper.id)
        return
      }
      if (res.paper) {
        await refreshPapers()
        showToast(`已导入「${res.paper.title.slice(0, 36)}」`, 'success')
        markImported(res.paper.id)
      } else if (res.requiresLocalPdf) {
        showToast(res.message ?? '该文献暂无开放 PDF，请在原文页下载后手动导入', 'info')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导入相关论文失败', 'error')
    } finally {
      setImportingKey(null)
    }
  }

  const handleDownloadRelatedPdf = async (item: DiscoveryPaperItem) => {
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

  const renderLocalSimilarCard = (item: LocalSimilarPaperItem) => (
    <div
      key={item.paperId}
      className="apple-grouped-card flex flex-col gap-2 p-4 transition hover:shadow-apple-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h4 className="text-[14px] font-semibold leading-snug text-apple-primary">
            {item.title}
          </h4>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-apple-label-secondary">
            {item.authors.length > 0 && (
              <span className="max-w-[300px] truncate">
                {item.authors.slice(0, 4).join(', ')}
                {item.authors.length > 4 ? ' et al.' : ''}
              </span>
            )}
            {item.sourceType === 'arxiv' && item.sourceId && (
              <span className="font-mono tabular-nums text-apple-label-tertiary">
                arXiv {item.sourceId}
              </span>
            )}
            <span className="font-mono tabular-nums text-apple-label-tertiary">
              相关度 {Math.round(item.score * 100)}%
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            onClose()
            void openPaper(item.paperId)
          }}
          className="apple-btn-secondary flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
        >
          <BookOpen className="h-3 w-3 text-apple-label-secondary" />
          打开阅读
        </button>
      </div>

      {(item.reasons.length > 0 || item.sharedKeywords.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {item.reasons.map((reason) => (
            <span
              key={reason}
              className="rounded-full bg-apple-accent-soft px-2 py-0.5 text-[10.5px] font-medium text-apple-accent-text"
            >
              {reason}
            </span>
          ))}
          {item.sharedKeywords.map((kw) => (
            <span
              key={kw}
              className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 font-mono text-[10.5px] text-apple-label-secondary"
            >
              {kw}
            </span>
          ))}
        </div>
      )}
    </div>
  )

  const renderRelatedCard = (item: DiscoveryPaperItem) => {
    const isExpanded = expandedKeys.has(item.key)
    const isImporting = importingKey === item.key
    const isDownloading = downloadingKey === item.key
    const liveExistingId = resolveLiveExistingPaperId(item, papers)
    const translation = discoveryTranslateEnabled ? discoveryTranslations[item.key] : undefined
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
            <h4 className="text-[14px] font-semibold leading-snug text-apple-primary">
              {displayTitle}
            </h4>
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-apple-label-secondary">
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
              {item.authors.length > 0 && (
                <span className="truncate max-w-[320px]">
                  {item.authors.slice(0, 4).join(', ')}
                  {item.authors.length > 4 ? ' et al.' : ''}
                </span>
              )}
              {item.year && <span className="font-mono tabular-nums">{item.year}</span>}
              {item.venue && (
                <span className="rounded-full bg-apple-fill-tertiary px-2 py-0.5 text-[10px]">
                  {item.venue}
                </span>
              )}
              {item.citationCount !== null && (
                <span className="font-mono tabular-nums text-apple-label-tertiary">
                  被引 {item.citationCount}
                </span>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {discoveryTranslateEnabled && (
              <button
                type="button"
                disabled={isTranslatingItem}
                onClick={() => void handleToggleRelatedTranslation(item)}
                title={showingZh ? '切换显示英文原文' : '立即翻译此篇标题与摘要'}
                aria-label={showingZh ? '切换显示英文原文' : '翻译标题与摘要'}
                className={`apple-btn-secondary flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-50 ${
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
            {(item.pdfUrl || item.arxivId) && (
              <button
                type="button"
                disabled={isDownloading}
                onClick={() => void handleDownloadRelatedPdf(item)}
                title="下载 PDF 到本地目录"
                aria-label={`下载 ${item.title} 的 PDF 到本地`}
                className="apple-btn-secondary flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-50"
              >
                {isDownloading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-label-secondary" />
                ) : (
                  <Download className="h-3.5 w-3.5 text-apple-label-secondary" />
                )}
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
            ) : item.pdfUrl || item.arxivId ? (
              <>
                {babeldocEnabled && (
                  <button
                    type="button"
                    onClick={() => setPendingBabelDocItem(item)}
                    title="使用 BabelDOC 后台翻译为纯中文 PDF 并入库（库内不保留英文版）"
                    className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
                  >
                    <Languages className="h-3 w-3 text-apple-accent-text" />
                    译并入库
                  </button>
                )}
                <button
                  type="button"
                  disabled={isImporting}
                  onClick={() => void handleImportRelated(item)}
                  className="apple-btn-primary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-50"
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
                <ExternalLink className="h-3 w-3 text-apple-label-secondary" />
                原文页
              </button>
            ) : null}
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
            {displayAbstract.length > 160 && (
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
  }

  return (
    <>
      <div
        onClick={onClose}
        className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
      >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全文导读、思维导图与相关论文"
        onClick={(e) => e.stopPropagation()}
        className="apple-sheet flex h-[680px] max-h-[calc(100vh-5rem)] w-full max-w-[1040px] select-text flex-col overflow-hidden rounded-[22px] text-apple-primary"
      >
        {/* Header Bar */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-apple-separator bg-apple-window/65 px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">
              {paper.title}
            </div>
            {digest?.modelUsed && (
              <div className="mt-0.5 text-[11px] text-apple-label-tertiary">
                导读生成模型：{digest.modelUsed}
              </div>
            )}
          </div>

          <div className="apple-segmented flex shrink-0 items-center text-[12px] font-medium">
            <button
              type="button"
              onClick={() => setTab('summary')}
              className={`flex h-7 items-center gap-1.5 rounded-full px-3 transition ${
                tab === 'summary'
                  ? 'apple-segmented-active'
                  : 'text-apple-label-secondary hover:text-apple-primary'
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              导读与要点
            </button>
            <button
              type="button"
              onClick={() => setTab('mindmap')}
              className={`flex h-7 items-center gap-1.5 rounded-full px-3 transition ${
                tab === 'mindmap'
                  ? 'apple-segmented-active'
                  : 'text-apple-label-secondary hover:text-apple-primary'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5" />
              思维导图
            </button>
            <button
              type="button"
              onClick={() => setTab('related')}
              className={`flex h-7 items-center gap-1.5 rounded-full px-3 transition ${
                tab === 'related'
                  ? 'apple-segmented-active'
                  : 'text-apple-label-secondary hover:text-apple-primary'
              }`}
            >
              <Compass className="h-3.5 w-3.5" />
              相关论文
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {tab !== 'related' && digest && (
              <button
                type="button"
                disabled={generating}
                onClick={() => void handleGenerateDigest()}
                className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-45"
                title="使用当前默认文本模型重新生成全文导读与思维导图"
              >
                <RefreshCw className={`h-3 w-3 ${generating ? 'animate-spin' : ''}`} />
                重新生成
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭全文导读"
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-apple-window p-5">
          {/* Tab 1 & 2 Empty / Generating State */}
          {tab !== 'related' && !digest && (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-apple-fill-tertiary text-apple-label-secondary">
                {generating ? (
                  <Loader2 className="h-6 w-6 animate-spin text-apple-accent-text" />
                ) : (
                  <Sparkles className="h-6 w-6" />
                )}
              </div>
              <h3 className="text-[16px] font-semibold tracking-[-0.015em] text-apple-primary">
                {generating ? '正在通读全文并构建思维导图...' : '拜请熊二大人一键生成全文导读'}
              </h3>
              <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-apple-label-secondary">
                单次低 Token 分析全篇结构，提取核心痛点、方法脉络、要点摘抄、章节摘要与可点击跳页的交互式思维导图，结果自动缓存本地。
              </p>
              {genError && (
                <div className="mt-4 flex max-w-md items-start gap-2 rounded-2xl border border-apple-danger/30 bg-apple-danger-soft px-4 py-2.5 text-left text-[12px] text-apple-primary">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-apple-danger" />
                  <span>{genError}</span>
                </div>
              )}
              <button
                type="button"
                disabled={generating}
                onClick={() => void handleGenerateDigest()}
                className="apple-btn-primary mt-5 flex h-9 items-center gap-1.5 rounded-full px-5 text-[13px] font-medium disabled:opacity-50"
              >
                {generating ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                {generating ? '生成中...' : '立即生成导读与思维导图'}
              </button>
            </div>
          )}

          {/* Tab 1: Structured Digest & Key Takeaways */}
          {tab === 'summary' && digest && (
            <div className="space-y-4">
              {/* TL;DR Hero Card */}
              <div className="apple-grouped-card p-5">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-apple-label-tertiary">
                  一句话总览 · TL;DR
                </div>
                <p className="text-[14px] font-medium leading-relaxed text-apple-primary">
                  {digest.tldr}
                </p>
              </div>

              {/* Problem & Method 2-col */}
              {(digest.problem || digest.method) && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {digest.problem && (
                    <div className="apple-grouped-card p-4">
                      <div className="mb-1.5 text-[12px] font-semibold text-apple-primary">
                        研究背景与核心痛点
                      </div>
                      <p className="text-[13px] leading-relaxed text-apple-label-secondary">
                        {digest.problem}
                      </p>
                    </div>
                  )}
                  {digest.method && (
                    <div className="apple-grouped-card p-4">
                      <div className="mb-1.5 text-[12px] font-semibold text-apple-primary">
                        核心方法与技术路线
                      </div>
                      <p className="text-[13px] leading-relaxed text-apple-label-secondary">
                        {digest.method}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Key Contributions */}
              {digest.keyContributions.length > 0 && (
                <div className="apple-grouped-card p-4">
                  <div className="mb-2.5 text-[12px] font-semibold text-apple-primary">
                    核心要点摘抄
                  </div>
                  <ul className="space-y-2 text-[13px] leading-relaxed text-apple-primary">
                    {digest.keyContributions.map((item, idx) => (
                      <li key={idx} className="flex items-start gap-2.5">
                        <span className="mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-apple-fill-tertiary font-mono text-[10px] font-semibold tabular-nums text-apple-label-secondary">
                          {idx + 1}
                        </span>
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Experiments & Limitations */}
              {(digest.experiments.length > 0 || digest.limitations.length > 0) && (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {digest.experiments.length > 0 && (
                    <div className="apple-grouped-card p-4">
                      <div className="mb-2 text-[12px] font-semibold text-apple-primary">
                        关键实验结论
                      </div>
                      <ul className="space-y-1.5 text-[12.5px] leading-relaxed text-apple-label-secondary">
                        {digest.experiments.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[#34C759]" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {digest.limitations.length > 0 && (
                    <div className="apple-grouped-card p-4">
                      <div className="mb-2 text-[12px] font-semibold text-apple-primary">
                        隐含假设与局限边界
                      </div>
                      <ul className="space-y-1.5 text-[12.5px] leading-relaxed text-apple-label-secondary">
                        {digest.limitations.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[#FF9500]" />
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Section Summaries with Click-to-Jump */}
              {paper.sectionSummaries.length > 0 && (
                <div className="apple-grouped-card divide-y divide-apple-separator overflow-hidden">
                  <div className="px-4 py-3 text-[12px] font-semibold text-apple-primary">
                    章节精读要点（点击页码定位原文）
                  </div>
                  {paper.sectionSummaries.map((sec, idx) => (
                    <div key={`${sec.title}-${idx}`} className="px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-apple-primary">
                          {sec.title}
                        </span>
                        {sec.pageNumber && (
                          <button
                            type="button"
                            onClick={() => handleJump(sec.pageNumber!)}
                            className="shrink-0 rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-apple-label-secondary transition hover:bg-apple-hover hover:text-apple-primary"
                          >
                            p.{sec.pageNumber}
                          </button>
                        )}
                      </div>
                      {sec.summary && (
                        <p className="mt-1 text-[12.5px] leading-relaxed text-apple-label-secondary">
                          {sec.summary}
                        </p>
                      )}
                      {sec.keyPoints.length > 0 && (
                        <ul className="mt-1.5 space-y-1 text-[12px] text-apple-label-tertiary">
                          {sec.keyPoints.map((pt, j) => (
                            <li key={j}>• {pt}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Tab 2: Interactive SVG Mind Map */}
          {tab === 'mindmap' && digest && (
            <div className="h-full min-h-[480px]">
              <MindMapCanvas root={digest.mindMap} onJumpToPage={handleJump} />
            </div>
          )}

          {/* Tab 3: Related Papers & References (OpenAlex + arXiv Fallback) */}
          {tab === 'related' && (
            <div className="space-y-4">
              {/* Manual Title / arXiv / DOI Override Bar */}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  void loadRelatedPapers(true, relatedManualQuery.trim() || undefined)
                }}
                className="flex items-center gap-2"
              >
                <div className="apple-search-pill flex h-9 flex-1 items-center gap-2 rounded-full pl-3.5 pr-1">
                  <Search className="h-3.5 w-3.5 shrink-0 text-apple-label-tertiary" />
                  <input
                    value={relatedManualQuery}
                    onChange={(e) => setRelatedManualQuery(e.target.value)}
                    placeholder="自动匹配不准？输入真实论文标题、arXiv 号或 DOI 回车重新匹配..."
                    className="min-w-0 flex-1 bg-transparent text-[12.5px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
                  />
                  {relatedManualQuery && (
                    <button
                      type="button"
                      onClick={() => setRelatedManualQuery('')}
                      aria-label="清空匹配词"
                      className="flex h-4 w-4 items-center justify-center rounded-full bg-apple-fill-secondary text-apple-label-secondary hover:text-apple-primary"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={loadingRelated}
                    className="apple-btn-secondary flex h-7 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-45"
                  >
                    {loadingRelated && <Loader2 className="h-3 w-3 animate-spin" />}
                    重新匹配
                  </button>
                </div>
              </form>

              {loadingRelated ? (
                <div className="flex h-64 flex-col items-center justify-center text-[13px] text-apple-label-secondary">
                  <Loader2 className="mb-2 h-5 w-5 animate-spin text-apple-label-secondary" />
                  正在匹配文献并检索相似推荐与核心参考文献...
                </div>
              ) : relatedError ? (
                <div className="apple-grouped-card flex flex-col items-center justify-center p-8 text-center">
                  <AlertTriangle className="mb-2 h-6 w-6 text-apple-danger" />
                  <div className="text-[13px] text-apple-primary">{relatedError}</div>
                  <button
                    type="button"
                    onClick={() =>
                      void loadRelatedPapers(true, relatedManualQuery.trim() || undefined)
                    }
                    className="apple-btn-secondary mt-3 h-8 rounded-full px-4 text-[12px] font-medium"
                  >
                    重试
                  </button>
                </div>
              ) : relatedData ? (
                <>
                  {relatedData.warnings.length > 0 && (
                    <div className="rounded-2xl border border-apple-separator bg-apple-warning-soft px-4 py-2.5 text-[12px] text-apple-primary">
                      {relatedData.warnings.join('；')}
                    </div>
                  )}

                  {(relatedData.matchedWorkTitle ||
                    (discoveryTranslateEnabled &&
                      relatedData.citedBy.length +
                        relatedData.related.length +
                        relatedData.references.length >
                        0)) && (
                    <div className="flex items-center justify-between gap-2 text-[12px] text-apple-label-tertiary">
                      <span className="truncate">
                        {relatedData.matchedWorkTitle
                          ? `当前匹配文献：${relatedData.matchedWorkTitle}`
                          : ''}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {discoveryTranslateEnabled &&
                          (() => {
                            const allExternal = [
                              ...relatedData.citedBy,
                              ...relatedData.related,
                              ...relatedData.references
                            ]
                            if (allExternal.length === 0) return null
                            const allTranslated = allExternal.every((it) =>
                              Boolean(discoveryTranslations[it.key])
                            )
                            const allShowingOriginal =
                              allTranslated &&
                              allExternal.every((it) => showOriginalKeys.has(it.key))
                            const isQueueRunning = Boolean(
                              discoveryQueueProgress &&
                                allExternal.some(
                                  (it) =>
                                    Boolean(discoveryQueuedKeys[it.key]) ||
                                    Boolean(discoveryTranslatingKeys[it.key])
                                )
                            )
                            if (isQueueRunning && discoveryQueueProgress) {
                              return (
                                <button
                                  type="button"
                                  onClick={cancelDiscoveryTranslations}
                                  title="点击停止剩余排队翻译（已译内容会保留）"
                                  className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium text-apple-primary"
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
                                    setShowOriginalKeys(
                                      new Set(allExternal.map((it) => it.key))
                                    )
                                  } else if (allTranslated && allShowingOriginal) {
                                    setShowOriginalKeys(new Set())
                                  } else {
                                    void queueRelatedTranslations(allExternal)
                                  }
                                }}
                                className="apple-btn-secondary flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium"
                              >
                                <Languages className="h-3 w-3 text-apple-accent-text" />
                                {allTranslated && !allShowingOriginal
                                  ? '显示英文原文'
                                  : '翻译本页'}
                              </button>
                            )
                          })()}
                        {relatedData.matchedWorkTitle && (
                          <button
                            type="button"
                            onClick={() =>
                              void loadRelatedPapers(true, relatedManualQuery.trim() || undefined)
                            }
                            className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px]"
                          >
                            <RefreshCw className="h-3 w-3" />
                            刷新
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <section>
                    <h3 className="mb-2.5 px-1 text-[12px] font-semibold text-apple-label-secondary">
                      本地文献库相似论文 · {relatedData.localSimilar.length}
                    </h3>
                    {relatedData.localSimilar.length === 0 ? (
                      <div className="apple-grouped-card p-5 text-center text-[12px] text-apple-label-tertiary">
                        本地文献库暂未发现高度相似的其他文献（纯本地实时计算，0 额外缓存）
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {relatedData.localSimilar.map(renderLocalSimilarCard)}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2.5 px-1 text-[12px] font-semibold text-apple-label-secondary">
                      谁引用了这篇 · Cited by · {relatedData.citedBy.length}
                    </h3>
                    {relatedData.citedBy.length === 0 ? (
                      <div className="apple-grouped-card p-5 text-center text-[12px] text-apple-label-tertiary">
                        暂无施引文献数据
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {relatedData.citedBy.map(renderRelatedCard)}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2.5 px-1 text-[12px] font-semibold text-apple-label-secondary">
                      相似推荐论文 · {relatedData.related.length}
                    </h3>
                    {relatedData.related.length === 0 ? (
                      <div className="apple-grouped-card p-5 text-center text-[12px] text-apple-label-tertiary">
                        暂无相似推荐结果
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {relatedData.related.map(renderRelatedCard)}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2.5 px-1 text-[12px] font-semibold text-apple-label-secondary">
                      核心参考文献 · {relatedData.references.length}
                    </h3>
                    {relatedData.references.length === 0 ? (
                      <div className="apple-grouped-card p-5 text-center text-[12px] text-apple-label-tertiary">
                        暂无参考文献数据
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {relatedData.references.map(renderRelatedCard)}
                      </div>
                    )}
                  </section>
                </>
              ) : null}
            </div>
          )}
        </div>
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
        onConfirm={() => void handleConfirmRelatedBabelDoc()}
      />
    </>
  )
}
